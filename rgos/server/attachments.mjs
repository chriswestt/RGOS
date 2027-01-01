import { createHash, randomUUID } from 'node:crypto'
import {
  constants,
  lstatSync,
  mkdirSync,
  unlinkSync,
  openSync,
  fstatSync,
  readSync,
  closeSync,
  createReadStream,
  statSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { validateVisionPng } from './vision.mjs'
import { ALL_MAX, BIG_FILE, FILE_MAX, FREE_MIN, GIB, MESSAGE_MAX, MIB, PART, SMALL_FILE } from './attachment-size.mjs'
import { createUploads } from './uploads.mjs'

// What a row says once its file has been deleted. The name and size stay.
export const DELETED_TYPE = 'application/x-rgos-deleted'
const lifetime = 24 * 60 * 60 * 1000
const identifier = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const issue = (status, message) => Object.assign(Error(message), { expose: true, status })
const missing = () => issue(404, 'File unavailable. Choose the file again.')
const deleted = () => issue(410, 'That file was deleted.')
const full = () => issue(507, 'The server is nearly full. Delete some big files first.')
const held = () =>
  issue(507, 'Unfinished uploads are holding the space. Cancel them or try again in half an hour.')
const shown = (file) => (file.type === DELETED_TYPE ? { ...file, deleted: true } : file)

function fileName(req) {
  const raw = req.headers['x-rgos-name']
  let name
  if (raw && raw.length <= 765 && req.headersDistinct['x-rgos-name']?.length === 1) {
    try {
      name = decodeURIComponent(raw)
    } catch {}
  }
  return plainName(name)
}

function plainName(value) {
  const name = value?.trim().normalize('NFC')
  if (
    !name ||
    Buffer.byteLength(name) > 255 ||
    name === '.' ||
    name === '..' ||
    /[\/\\\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/u.test(name)
  )
    throw issue(400, 'Choose a plain file name of up to 255 bytes.')
  return name
}

// Only known media signatures can be previewed. The sender's MIME type is
// just a hint to distinguish audio and video within a shared container.
function contentType(head, hint) {
  const at = (offset, value) => head.toString('latin1', offset, offset + value.length) === value
  if (at(0, '\x89PNG\r\n\x1a\n') && at(12, 'IHDR')) return 'image/png'
  if (at(0, '\xff\xd8\xff')) return 'image/jpeg'
  if (at(0, 'GIF87a') || at(0, 'GIF89a')) return 'image/gif'
  if (at(0, 'RIFF') && at(8, 'WEBPVP8')) return 'image/webp'
  if (at(0, 'RIFF') && at(8, 'WAVE')) return 'audio/wav'
  if (at(0, 'fLaC')) return 'audio/flac'
  if (at(0, 'OggS') && (at(28, 'OpusHead') || at(29, 'vorbis'))) return 'audio/ogg'
  if (at(0, 'ID3') || (head[0] === 255 && (head[1] & 0xe6) === 0xe2)) return 'audio/mpeg'
  if (at(0, '\x1a\x45\xdf\xa3') && head.subarray(0, 128).includes('webm'))
    return hint === 'audio/webm' || (head.includes('A_OPUS') && !head.includes('V_VP'))
      ? 'audio/webm'
      : 'video/webm'
  if (at(4, 'ftyp')) {
    if (at(8, 'qt  ')) return 'video/quicktime'
    if (at(8, 'M4A ')) return 'audio/mp4'
    if (['isom', 'iso2', 'iso5', 'iso6', 'mp41', 'mp42', 'avc1', 'M4V '].some((v) => at(8, v)))
      return hint === 'audio/mp4' ? 'audio/mp4' : 'video/mp4'
  }
  return 'application/octet-stream'
}

// Safari and other media players request small portions before playback.
export function byteRange(range, size) {
  if (!range) return { start: 0, end: size - 1 }
  const match = /^bytes=(\d*)-(\d*)$/.exec(range)
  if (!match || (!match[1] && !match[2])) return
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]))
  const end = match[1] && match[2] ? Math.min(size - 1, Number(match[2])) : size - 1
  if (start <= end) return { start, end }
}

export function createAttachments({ directory, storage, now = Date.now, idle }) {
  const root = join(directory, 'attachments')
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const info = lstatSync(root)
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw Error('RGOS requires a private attachments directory owned by this user.')
  let db,
    timer,
      reserved = 0
  const uploads = createUploads({
    directory,
    files: root,
    now,
    lifetime,
    idle,
    issue,
    plainName,
    contentType,
    room,
    stillRoom,
    discard,
  })

  const stored = () =>
    db
      .prepare('SELECT COALESCE(SUM(size),0) AS bytes FROM attachments WHERE type IS NOT ?')
      .get(DELETED_TYPE).bytes
  // A big file must leave the disk its free space and stay within what all
  // attachments may take. What is already on its way counts as taken.
  function room(size, all) {
    const { state, freeBytes } = storage.status()
    if (state === 'critical' || freeBytes == null) throw full()
    const kept = stored()
    const fits = (declared, left, freed) =>
      freeBytes + freed - reserved - left - size >= FREE_MIN && kept + declared + reserved + size <= ALL_MAX
    const waiting = uploads.waiting(all)
    // Say so when it is the unfinished ones in the way, since no file of theirs shows.
    if (!fits(waiting.declared, waiting.left, 0)) throw fits(0, 0, waiting.have) ? held() : full()
  }
  // Asked again as the bytes arrive, since other things fill the disk too.
  function stillRoom(next, size) {
    const { state, freeBytes } = storage.status()
    if (state === 'critical' || freeBytes == null || freeBytes - next < FREE_MIN || stored() + size > ALL_MAX)
      throw full()
  }

  // A pending row exists before the first byte goes to disk. The message
  // transaction claims completed uploads atomically, including on retries.
  function discard(id) {
    if (!identifier.test(id)) return
    try {
      unlinkSync(join(root, id))
    } catch (error) {
      if (error.code !== 'ENOENT') return // Keep the row and retry later.
    }
    if (db.isOpen) db.prepare('DELETE FROM attachments WHERE id=? AND messageId IS NULL').run(id)
  }
  function sweep(startup = false) {
    if (!db.isOpen) return clearInterval(timer)
    const stale = db
      .prepare(
        `SELECT id FROM attachments WHERE messageId IS NULL
      AND (createdAt<=? OR (? AND size IS NULL))`,
      )
      .all(now() - lifetime, Number(startup))
    for (const { id } of stale) discard(id)
    uploads.sweep(startup)
  }
  function init(database) {
    db = database
    db.exec(`CREATE TABLE IF NOT EXISTS attachments (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT, size INTEGER, createdAt INTEGER NOT NULL,
      messageId TEXT REFERENCES messages, position INTEGER, UNIQUE(messageId,position));
      CREATE INDEX IF NOT EXISTS pending_files ON attachments(createdAt) WHERE messageId IS NULL;
      CREATE TABLE IF NOT EXISTS studio_overlays (
        id TEXT PRIMARY KEY REFERENCES attachments(id) ON DELETE CASCADE);`)
    uploads.init(database)
    sweep(true)
    clearInterval(timer)
    timer = setInterval(
      () => {
        try {
          sweep()
        } catch {
          console.warn('Could not clean up unfinished uploads. Check RGOS storage.')
        }
      },
      60 * 60 * 1000,
    ).unref()
  }

  async function upload(req, signedIn) {
    const name = fileName(req)
    const purpose = req.headers['x-rgos-purpose']
    if (purpose !== undefined && purpose !== 'studio') throw issue(400, 'Unknown upload purpose.')
    const header = req.headers['content-type'] || ''
    if (
      header.length > 255 ||
      req.headersDistinct['content-type']?.length > 1 ||
      req.headers['content-encoding']
    )
      throw issue(400, 'Send the file as raw bytes.')
    const hint = header.split(';')[0].trim().toLowerCase()
    const expected = Number(req.headers['content-length'] ?? SMALL_FILE)
    if (expected > SMALL_FILE) throw issue(413, 'Choose a file up to 25 MiB.')
    const { state, freeBytes } = storage.status()
    if (state === 'critical' || freeBytes == null || freeBytes - reserved - expected < 1024 ** 3)
      throw issue(507, 'RGOS needs at least 1 GiB of free space after uploading.')

    const id = randomUUID()
    const head = Buffer.alloc(4096)
    let size = 0,
      file
    db.prepare('INSERT INTO attachments(id,name,createdAt) VALUES (?,?,?)').run(id, name, now())
    reserved += expected
    try {
      file = await open(join(root, id), 'wx', 0o600)
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        if (size + chunk.length > SMALL_FILE) throw issue(413, 'Choose a file up to 25 MiB.')
        if (size < head.length) chunk.copy(head, size)
        size += chunk.length
        await file.writeFile(chunk)
      }
      if (!size || !req.complete) throw issue(400, 'The file is empty or incomplete.')
      await file.sync()
      await file.close()
      if (!signedIn()) throw issue(401, 'Sign in again.')
      const type = contentType(head.subarray(0, size), hint)
      if (purpose === 'studio') {
        if (type !== 'image/png') throw issue(400, 'Choose a PNG overlay.')
        db.prepare('INSERT INTO studio_overlays VALUES(?)').run(id)
      }
      db.prepare('UPDATE attachments SET type=?,size=? WHERE id=?').run(type, size, id)
      return { id, name, type, size }
    } catch (error) {
      await file?.close().catch(() => {})
      if (file) discard(id)
      if (error.expose) throw error
      throw issue(507, 'Could not save the file. Check RGOS storage.')
    } finally {
      reserved -= expected
    }
  }

  function bind(ids, messageId) {
    const claim = db.prepare(`UPDATE attachments SET messageId=?,position=? WHERE id=?
      AND messageId IS NULL AND size IS NOT NULL AND createdAt>?
      AND id NOT IN (SELECT id FROM studio_overlays)`)
    ids.forEach((id, i) => {
      if (!claim.run(messageId, i, id, now() - lifetime).changes) throw missing()
    })
    if (list(messageId).reduce((sum, file) => sum + file.size, 0) > MESSAGE_MAX)
      throw issue(400, `Choose files totaling up to ${MESSAGE_MAX / GIB} GB.`)
  }
  // Render jobs can consume only explicitly staged PNGs, never a chat file
  // or an unsubmitted draft. Open the descriptor before passing it to FFmpeg.
  function staged(id) {
    return (
      db.isOpen &&
      identifier.test(id) &&
      db
        .prepare(
          `SELECT size FROM attachments JOIN studio_overlays USING(id)
      WHERE id=? AND type='image/png' AND messageId IS NULL AND createdAt>?`,
        )
        .get(id, now() - lifetime)
    )
  }
  async function overlay(id) {
    const row = staged(id)
    if (!row) throw issue(400, 'Upload a fresh Studio overlay.')
    const file = await open(join(root, id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      const head = Buffer.alloc(26)
      if (
        !stat.isFile() ||
        stat.nlink !== 1 ||
        stat.uid !== process.getuid() ||
        stat.mode & 0o077 ||
        stat.size !== row.size ||
        (await file.read(head, 0, head.length, 0)).bytesRead !== head.length ||
        contentType(head) !== 'image/png' ||
        Math.max(head.readUInt32BE(16), head.readUInt32BE(20)) > 1920
      )
        throw issue(400, 'Use PNG overlays up to 1920 pixels per side.')
      return file
    } catch (error) {
      await file.close()
      throw error
    }
  }
  function releaseOverlay(id) {
    if (staged(id)) discard(id)
  }
  // Called inside the claim transaction and again immediately before the
  // provider attempt. Only the approved, bounded copy bound to this request
  // can be read. Neither paths nor original file names reach the provider.
  function approvedImage(id, messageId, digest, position = 0) {
    const invalid = () =>
      Object.assign(issue(400, 'Image copy unavailable or changed. Review the photo again.'), {
        code: 'image_invalid',
        statusCode: 400,
      })
    const info =
      identifier.test(id) &&
      db
        .prepare(
          "SELECT size FROM attachments WHERE id=? AND messageId=? AND type='image/png' AND position=?",
        )
        .get(id, messageId, position)
    if (!info || info.size < 1 || info.size > 10 * 1024 ** 2) throw invalid()
    let fd
    try {
      fd = openSync(join(root, id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      const file = fstatSync(fd)
      if (
        !file.isFile() ||
        file.nlink !== 1 ||
        file.mode & 0o077 ||
        file.uid !== process.getuid() ||
        file.size !== info.size
      )
        throw invalid()
      const bytes = Buffer.alloc(file.size)
      if (
        readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length ||
        createHash('sha256').update(bytes).digest('hex') !== digest ||
        !validateVisionPng(bytes)
      )
        throw invalid()
      return bytes
    } catch {
      throw invalid()
    } finally {
      if (fd !== undefined) closeSync(fd)
    }
  }

  // A file a bot sends back with its reply.
  async function add(messageId, label, data) {
    const name = plainName(label)
    if (!data.length) throw issue(400, 'That file is empty.')
    if (data.length > SMALL_FILE) throw issue(413, 'Choose a file up to 25 MiB.')
    const { state, freeBytes } = storage.status()
    if (state === 'critical' || freeBytes == null || freeBytes - reserved - data.length < 1024 ** 3)
      throw issue(507, 'RGOS needs at least 1 GiB of free space after saving a file.')
    const id = randomUUID()
    const type = contentType(data.subarray(0, 4096), '')
    db.prepare('INSERT INTO attachments(id,name,createdAt) VALUES (?,?,?)').run(id, name, now())
    reserved += data.length
    let file
    try {
      file = await open(join(root, id), 'wx', 0o600)
      await file.writeFile(data)
      await file.sync()
      await file.close()
      db.prepare(
        `UPDATE attachments SET type=?,size=?,messageId=?,
        position=(SELECT COALESCE(MAX(position)+1,0) FROM attachments WHERE messageId=?) WHERE id=?`,
      ).run(type, data.length, messageId, messageId, id)
      return { id, name, type, size: data.length }
    } catch {
      await file?.close().catch(() => {})
      discard(id)
      throw issue(507, 'Could not save the file. Check RGOS storage.')
    } finally {
      reserved -= data.length
    }
  }
  // A file of any size from elsewhere on the server, written as it arrives.
  async function addStream({ messageId, label, name = label, size, source }) {
    name = plainName(name)
    if (!Number.isSafeInteger(size) || size < 1) throw issue(400, 'That file is empty.')
    if (size > FILE_MAX) throw issue(413, `Choose a file up to ${FILE_MAX / GIB} GB.`)
    const taken = list(messageId).reduce((sum, file) => sum + (file.deleted ? 0 : file.size), 0)
    if (taken + size > MESSAGE_MAX)
      throw issue(413, `One message carries up to ${MESSAGE_MAX / GIB} GB. Send the rest in another reply.`)
    const big = size > SMALL_FILE
    if (big) room(size)
    else {
      const { state, freeBytes } = storage.status()
      if (state === 'critical' || freeBytes == null || freeBytes - reserved - size < GIB) throw full()
    }
    const id = randomUUID()
    const head = Buffer.alloc(4096)
    let written = 0,
      checked = 0,
      file,
      saving = false
    db.prepare('INSERT INTO attachments(id,name,createdAt) VALUES (?,?,?)').run(id, name, now())
    reserved += size
    try {
      file = await open(join(root, id), 'wx', 0o600)
      for await (const chunk of source) {
        if (written + chunk.length > size) throw issue(400, 'The file grew while it was being saved. Try again.')
        if (big && written >= checked) {
          stillRoom(Math.min(PART, size - written), size)
          checked += PART
        }
        if (written < head.length) head.set(chunk.subarray(0, head.length - written), written)
        saving = true
        await file.writeFile(chunk)
        saving = false
        written += chunk.length
      }
      if (written !== size) throw issue(400, 'The file is incomplete. Try again.')
      saving = true
      await file.sync()
      await file.close()
      const type = contentType(head.subarray(0, size), '')
      db.prepare(
        `UPDATE attachments SET type=?,size=?,messageId=?,
        position=(SELECT COALESCE(MAX(position)+1,0) FROM attachments WHERE messageId=?) WHERE id=?`,
      ).run(type, size, messageId, messageId, id)
      return { id, name, type, size }
    } catch (error) {
      await file?.close().catch(() => {})
      discard(id)
      // The caller's own failure, a stop included, goes back to it unchanged.
      if (error.expose || (file && !saving)) throw error
      throw issue(507, 'Could not save the file. Check RGOS storage.')
    } finally {
      reserved -= size
    }
  }

  // A sent file, by id, for server code. Its bytes only ever come as a stream.
  function sent(id) {
    const row =
      identifier.test(id) &&
      db
        .prepare(
          'SELECT name,type,size FROM attachments WHERE id=? AND size IS NOT NULL AND messageId IS NOT NULL',
        )
        .get(id)
    if (!row) throw missing()
    if (row.type === DELETED_TYPE) throw deleted()
    return row
  }
  function openFile(id) {
    const { name, type, size } = sent(id)
    const path = join(root, id)
    function check(stat) {
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size !== size)
        throw missing()
    }
    try {
      check(statSync(path))
    } catch {
      throw missing()
    }
    return {
      id,
      name,
      type,
      size,
      stream({ start = 0, end = size - 1 } = {}) {
        if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end >= size)
          throw RangeError('Choose a range inside the file.')
        const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
        try {
          check(fstatSync(fd))
        } catch (error) {
          closeSync(fd)
          throw error
        }
        return createReadStream(path, { fd, start, end })
      },
    }
  }

  // Delete a sent file's bytes. The row stays, so the chat still shows what was there.
  function remove(id) {
    const row =
      identifier.test(id) &&
      db.prepare('SELECT id,name,type,size,messageId FROM attachments WHERE id=?').get(id)
    if (!row || row.size === null) throw missing()
    if (row.messageId === null) {
      discard(id)
      return {}
    }
    try {
      unlinkSync(join(root, id))
    } catch (error) {
      if (error.code !== 'ENOENT') throw issue(507, 'Could not delete the file. Check RGOS storage.')
    }
    db.prepare('UPDATE attachments SET type=? WHERE id=?').run(DELETED_TYPE, id)
    return { ...row, type: DELETED_TYPE, deleted: true }
  }

  // A new try at a reply starts without the files of the last one.
  function drop(messageId) {
    for (const { id } of list(messageId)) {
      db.prepare('UPDATE attachments SET messageId=NULL,position=NULL WHERE id=?').run(id)
      discard(id)
    }
  }
  // The files the owner attached in one chat, newest message first.
  function listFor(threadId, { limit: most = 100 } = {}) {
    return db
      .prepare(
        `SELECT a.id,a.name,a.type,a.size,a.messageId FROM attachments a JOIN messages m ON m.id=a.messageId
        WHERE m.threadId=? AND m.botId IS NULL AND a.size IS NOT NULL AND a.type IS NOT ?
        ORDER BY m.rowid DESC,a.position LIMIT ?`,
      )
      .all(threadId, DELETED_TYPE, most)
  }
  // The bytes of a sent file, for the copy on the bots' computer.
  async function read(id) {
    if (sent(id).size > BIG_FILE)
      throw issue(
        413,
        `That file is over ${BIG_FILE / MIB} MB, too big to open whole. Ask for a shorter or smaller copy.`,
      )
    const file = await open(source(id).path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      return await file.readFile()
    } finally {
      await file.close()
    }
  }

  function list(messageId) {
    return db
      .prepare('SELECT id,name,type,size FROM attachments WHERE messageId=? ORDER BY position')
      .all(messageId)
      .map(shown)
  }
  // For a connector the owner approved. The path never leaves the worker.
  function source(id) {
    const row =
      identifier.test(id) &&
      db.prepare('SELECT name,type FROM attachments WHERE id=? AND size IS NOT NULL AND messageId IS NOT NULL').get(id)
    if (!row) throw missing()
    if (row.type === DELETED_TYPE) throw deleted()
    return { ...row, path: join(root, id) }
  }
  function byMessage(messageIds) {
    const result = new Map()
    const files = db.prepare(`SELECT id,name,type,size,messageId FROM attachments
      WHERE ${messageIds ? 'messageId IN (SELECT value FROM json_each(?))' : 'messageId IS NOT NULL'}
      ORDER BY messageId,position`)
    for (const { messageId, ...file } of files.iterate(...(messageIds ? [JSON.stringify(messageIds)] : []))) {
      if (!result.has(messageId)) result.set(messageId, [])
      result.get(messageId).push(shown(file))
    }
    return result
  }

  async function serve(id, req, res, signedIn) {
    if (!identifier.test(id)) throw missing()
    const row = db
      .prepare(
        `SELECT name,type,size FROM attachments WHERE id=? AND size IS NOT NULL
      AND (messageId IS NOT NULL OR createdAt>?)`,
      )
      .get(id, now() - lifetime)
    if (!row) throw missing()
    if (row.type === DELETED_TYPE) throw deleted()
    const { name, type, size } = row
    const file = await open(join(root, id), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    try {
      const stat = await file.stat()
      if (!stat.isFile() || stat.uid !== process.getuid() || stat.mode & 0o077 || stat.size !== size)
        throw missing()
      if (!signedIn()) throw issue(401, 'Sign in again.')
      const range = byteRange(req.headers.range, size)
      if (!range) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + size })
        return res.end()
      }
      const { start, end } = range
      const download =
        type === 'application/octet-stream' ||
        new URL(req.url, 'http://localhost').searchParams.get('download') === '1'
      const encoded = encodeURIComponent(name).replace(/['()*]/g, (c) => '%' + c.charCodeAt(0).toString(16))
      res.writeHead(req.headers.range ? 206 : 200, {
        'Content-Type': type,
        'Content-Length': end - start + 1,
        'Content-Disposition': (download ? 'attachment' : 'inline') + "; filename*=UTF-8''" + encoded,
        'Content-Security-Policy': "default-src 'none'; sandbox; base-uri 'none'; frame-ancestors 'none'",
        'Accept-Ranges': 'bytes',
        ...(req.headers.range && { 'Content-Range': `bytes ${start}-${end}/${size}` }),
      })
      await pipeline(file.createReadStream({ start, end }), res)
    } finally {
      await file.close()
    }
  }
  return {
    init,
    bind,
    add,
    addStream,
    open: openFile,
    remove,
    uploads,
    drop,
    list,
    listFor,
    read,
    source,
    byMessage,
    upload,
    serve,
    overlay,
    approvedImage,
    releaseOverlay,
    close: () => clearInterval(timer),
  }
}
