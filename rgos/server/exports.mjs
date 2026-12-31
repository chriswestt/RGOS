// One owner worker, one encoder. Only local exports survive a worker restart.
// The job directory contains the render inputs until the output is verified.
// No provider, transcript, analytics or service-worker state stores this media.
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmSync,
  unlinkSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pipeline } from 'node:stream/promises'
import { byteRange } from './attachments.mjs'

const ttl = 24 * 60 * 60 * 1000
const maxBytes = 500 * 1024 ** 2
const uuid = /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const issue = (status, message) => Object.assign(Error(message), { status, expose: true })
const gone = () => issue(404, 'This export is unavailable or has expired.')
const personal = (info) => info.uid === process.getuid() && !(info.mode & 0o077)
function privateDir(path) {
  const info = lstatSync(path)
  if (!info.isDirectory() || !personal(info)) throw Error('Use a private Studio export folder.')
}
function cleanName(value) {
  if (typeof value !== 'string') throw issue(400, 'Choose a video filename.')
  const stem = value
    .normalize('NFC')
    .replace(/\.mp4$/i, '')
    .replace(/[\p{Cc}\p{Cs}\p{Bidi_Control}/\\:]/gu, '')
    .trim()
  return (Array.from(stem).slice(0, 54).join('').replace(/^\.+/, '') || 'Video') + '.mp4'
}
export function createExports({ directory, studio, storage, now = Date.now }) {
  const root = join(directory, 'studio-exports')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  privateDir(root)
  const path = join(root, 'jobs.sqlite')
  if (existsSync(path)) {
    const info = lstatSync(path)
    if (!info.isFile() || info.nlink !== 1 || !personal(info)) throw Error('Check Studio export storage.')
  }
  const db = new DatabaseSync(path)
  chmodSync(path, 0o600)
  db.exec(`PRAGMA synchronous=FULL;
 CREATE TABLE IF NOT EXISTS renders (
  id TEXT PRIMARY KEY,scope TEXT NOT NULL,folder TEXT UNIQUE NOT NULL,threadId TEXT NOT NULL,
  name TEXT NOT NULL,createdAt INTEGER NOT NULL,expiresAt INTEGER NOT NULL,
  status TEXT NOT NULL,plan TEXT,attempts INTEGER NOT NULL DEFAULT 0,size INTEGER,error TEXT
 )`)
  const get = (id) => db.prepare('SELECT * FROM renders WHERE id=?').get(id)
  const all = () => db.prepare('SELECT * FROM renders ORDER BY rowid').all()
  const write = (sql, ...args) => db.prepare(sql).run(...args)
  let encoding,
    preparing,
    closing = false,
    finished
  const sessions = new Map()
  const readers = new Map()
  const folder = (row) => {
    if (!uuid.test(row.folder)) throw gone()
    privateDir(root)
    return join(root, row.folder)
  }
  const exists = (row) =>
    row && row.expiresAt > now() && (row.scope === 'local' || sessions.get(row.scope)?.())
  function publicRow(row) {
    const { id, threadId, name, createdAt, expiresAt, status, size, error } = row
    const progress =
      status === 'ready' ? 100 : status === 'rendering' && encoding?.id === id ? encoding.progress : 0
    return {
      id,
      threadId,
      name,
      createdAt,
      expiresAt,
      status,
      progress,
      ...(size ? { size } : {}),
      ...(error ? { error } : {}),
    }
  }
  function load(id, scope) {
    if (closing || !uuid.test(id)) throw gone()
    const row = get(id)
    if (!exists(row) || row.scope !== scope || row.status === 'receiving') throw gone()
    return row
  }
  function purge(row) {
    if (encoding?.id === row.id) encoding.controller.abort()
    if (preparing?.id === row.id) preparing.controller.abort()
    for (const res of readers.get(row.id) ?? []) res.destroy()
    // Keep the deletion marker across a crash until the private files are gone.
    write("UPDATE renders SET status='removed',expiresAt=0,plan=NULL WHERE id=?", row.id)
    if (encoding?.id === row.id || preparing?.id === row.id) return
    rmSync(folder(row), { force: true, recursive: true })
    write('DELETE FROM renders WHERE id=?', row.id)
  }
  function sweep() {
    if (closing) return
    for (const row of all()) {
      if (!exists(row)) purge(row)
      else if (row.status === 'ready') {
        try {
          privateDir(folder(row))
          verifyOutput(row, row.size)
        } catch {
          fail(row, 'Video unavailable. Export the project again.')
        }
      }
    }
    const held = new Set(all().map((r) => r.scope))
    for (const key of sessions.keys()) if (!held.has(key)) sessions.delete(key)
  }
  function verifyOutput(row, size) {
    const info = lstatSync(join(folder(row), 'edit.mp4'))
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      !personal(info) ||
      info.size !== size ||
      !info.size ||
      info.size > maxBytes
    )
      throw Error('Missing output')
  }
  function inputsDone(row) {
    const dir = folder(row)
    privateDir(dir)
    for (const file of readdirSync(dir)) if (file !== 'edit.mp4') unlinkSync(join(dir, file))
  }
  function fail(row, reason) {
    write("UPDATE renders SET status='failed',size=NULL,plan=NULL,error=? WHERE id=?", reason, row.id)
    rmSync(folder(row), { force: true, recursive: true })
  }
  function reportError() {
    console.warn('Studio export storage needs attention. Check free space and permissions.')
  }
  function tick() {
    if (closing || encoding) return
    const row = all().find((r) => r.status === 'queued' && exists(r))
    if (!row) return
    const active = { id: row.id, controller: new AbortController(), progress: 0 }
    encoding = active
    active.done = Promise.resolve()
      .then(async () => {
        const { signal } = active.controller
        signal.throwIfAborted()
        const dir = folder(row)
        privateDir(dir)
        if (row.attempts >= 3)
          throw issue(409, 'Export interrupted repeatedly. Reopen the edit and try again.')
        const free = storage.status().freeBytes
        if (!Number.isFinite(free) || free < 1024 ** 3 + maxBytes)
          throw issue(507, 'Free space on the host, then export again.')
        write("UPDATE renders SET status='rendering',attempts=attempts+1 WHERE id=?", row.id)
        // A killed worker can leave partial output. Never append or serve it.
        rmSync(join(dir, 'edit.mp4'), { force: true })
        const result = await studio.encodeExport(dir, JSON.parse(row.plan), signal, (fraction) => {
          if (Number.isFinite(fraction))
            active.progress = Math.max(active.progress, Math.min(99, Math.floor(fraction * 100)))
        })
        signal.throwIfAborted()
        if (!exists(row)) return
        verifyOutput(row, result.size)
        write("UPDATE renders SET status='ready',size=?,plan=NULL WHERE id=?", result.size, row.id)
        inputsDone(row)
      })
      .catch((err) => {
        if (!active.controller.signal.aborted && exists(row))
          fail(row, err.expose ? err.message : 'Export failed. Check the source video and export again.')
      })
      .catch(() => {
        // Defer another attempt to the sweep if even the failure marker
        // couldn't be written. Never retry a full disk in a microtask loop.
        active.storageError = true
        reportError()
      })
      .finally(() => {
        encoding = undefined
        const current = get(row.id)
        if (current && !exists(current)) purge(current)
        else if (current?.status === 'cancelled') rmSync(folder(current), { force: true, recursive: true })
        if (!closing && !active.storageError) tick()
      })
      .catch(reportError)
  }
  // A receiving row was never accepted. Only complete local plans are replayed.
  for (const row of all()) {
    if (row.status === 'receiving' || !exists(row)) purge(row)
    else if (row.status === 'rendering') write("UPDATE renders SET status='queued' WHERE id=?", row.id)
    else if (row.status === 'failed' || row.status === 'cancelled')
      rmSync(folder(row), { force: true, recursive: true })
    else if (row.status === 'ready') {
      try {
        inputsDone(row)
        verifyOutput(row, row.size)
      } catch {
        fail(row, 'Video unavailable. Export the project again.')
      }
    }
  }
  tick()
  const expiry = setInterval(() => {
    try {
      sweep()
      tick()
    } catch {
      reportError()
    }
  }, 15000)
  expiry.unref()

  async function submit(req, meta, access) {
    const { scope, valid, hasThread, response } = access
    if (closing || !valid()) throw issue(401, 'Sign in again.')
    if (
      !meta ||
      typeof meta.id !== 'string' ||
      !uuid.test(meta.id) ||
      typeof meta.threadId !== 'string' ||
      !hasThread(meta.threadId)
    )
      throw issue(400, 'Choose the original chat for this export.')
    const { id, threadId } = meta
    const name = cleanName(meta.name)
    sweep()
    if (get(id)) throw issue(409, 'Check Video exports for this request before trying again.')
    if (preparing) throw issue(409, 'Another clip is uploading. Try again when it finishes.')
    const rows = all()
    if (rows.length >= 16 || rows.filter((r) => r.scope === scope).length >= 12)
      throw issue(409, 'Export storage is full. Remove a finished export or wait for it to expire.')
    if (rows.filter((r) => ['queued', 'rendering'].includes(r.status)).length >= 4)
      throw issue(409, 'Four exports are pending. Wait for a clip to finish.')
    if (scope !== 'local') sessions.set(scope, valid)
    const createdAt = now(),
      expiresAt = createdAt + ttl,
      dirId = randomUUID()
    write(
      "INSERT INTO renders(id,scope,folder,threadId,name,createdAt,expiresAt,status) VALUES(?,?,?,?,?,?,?,'receiving')",
      id,
      scope,
      dirId,
      threadId,
      name,
      createdAt,
      expiresAt,
    )
    const row = get(id)
    const controller = new AbortController()
    const signal = controller.signal
    const abort = () => controller.abort()
    req.once('aborted', abort)
    // A client can disconnect after sending the entire body while ffprobe
    // or layer staging is still running. No accepted job exists yet.
    response?.once('close', abort)
    if (response?.destroyed || req.aborted) abort()
    const active = { id, controller }
    preparing = active
    active.done = Promise.resolve()
      .then(async () => {
        signal.throwIfAborted()
        const dir = folder(row)
        mkdirSync(dir, { mode: 0o700 })
        const plan = await studio.prepareExport(req, valid, signal, dir)
        signal.throwIfAborted()
        if (!exists(row) || !valid()) throw issue(401, 'Sign in again.')
        if (!hasThread(threadId)) throw issue(400, 'This chat is unavailable.')
        write(
          "UPDATE renders SET status='queued',plan=? WHERE id=? AND status='receiving'",
          JSON.stringify(plan),
          id,
        )
        return publicRow(get(id))
      })
      .finally(() => {
        req.off('aborted', abort)
        response?.off('close', abort)
        preparing = undefined
        const current = get(id)
        if (current && (current.status === 'receiving' || !exists(current))) purge(current)
        tick()
      })
    return active.done
  }

  async function serve(req, res, id, { scope, valid }) {
    const row = load(id, scope)
    if (row.status !== 'ready') throw gone()
    const dir = folder(row)
    privateDir(dir)
    const file = await open(
      join(dir, 'edit.mp4'),
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    )
    try {
      const info = await file.stat()
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        !personal(info) ||
        info.size !== row.size ||
        !valid() ||
        load(id, scope).folder !== row.folder
      )
        throw gone()
      const range = byteRange(req.headers.range, row.size)
      if (!range) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + row.size })
        return res.end()
      }
      const { start, end } = range
      const download = new URL(req.url, 'http://localhost').searchParams.get('download') === '1'
      res.writeHead(req.headers.range ? 206 : 200, {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
        'Content-Disposition':
          (download ? 'attachment' : 'inline') +
          "; filename*=UTF-8''" +
          encodeURIComponent(row.name).replace(/['()*]/g, (ch) => '%' + ch.charCodeAt().toString(16)),
        ...(req.headers.range ? { 'Content-Range': 'bytes ' + start + '-' + end + '/' + row.size } : {}),
      })
      if (!readers.has(id)) readers.set(id, new Set())
      readers.get(id).add(res)
      await pipeline(file.createReadStream({ start, end, autoClose: false }), res)
    } finally {
      readers.get(id)?.delete(res)
      if (!readers.get(id)?.size) readers.delete(id)
      await file.close()
    }
  }
  return {
    submit,
    serve,
    list(scope) {
      sweep()
      return all()
        .filter((row) => row.scope === scope && exists(row) && row.status !== 'receiving')
        .reverse()
        .map(publicRow)
    },
    cancel(id, scope) {
      if (!closing && preparing?.id === id) {
        const upload = get(id)
        if (exists(upload) && upload.scope === scope && upload.status === 'receiving') {
          preparing.controller.abort()
          return
        }
      }
      const row = load(id, scope)
      if (!['queued', 'rendering'].includes(row.status)) throw issue(409, 'This export has already stopped.')
      write("UPDATE renders SET status='cancelled',plan=NULL WHERE id=?", id)
      if (encoding?.id === id) encoding.controller.abort()
      else rmSync(folder(row), { recursive: true, force: true })
    },
    remove(id, scope) {
      const row = load(id, scope)
      if (['queued', 'rendering'].includes(row.status))
        throw issue(409, 'Cancel this export before removing it.')
      purge(row)
    },
    revoke(scope) {
      if (closing || !scope || scope === 'local') return
      sessions.delete(scope)
      for (const row of all()) if (row.scope === scope) purge(row)
    },
    close() {
      if (!finished) {
        closing = true
        clearInterval(expiry)
        preparing?.controller.abort()
        encoding?.controller.abort()
        for (const streams of readers.values()) for (const res of streams) res.destroy()
        finished = Promise.allSettled([preparing?.done, encoding?.done]).then(() => {
          for (const row of all()) if (row.scope !== 'local') purge(row)
          db.close()
        })
      }
      return finished
    },
  }
}
