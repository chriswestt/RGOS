// A big file goes up in parts, so a dropped connection or a restart costs one
// part and not the whole file. A part counts only once its hash matches, and
// nothing is ever held whole in memory. The finished file is an ordinary
// attachment.
import { createHash, randomUUID } from 'node:crypto'
import {
  constants,
  createReadStream,
  existsSync,
  linkSync,
  mkdirSync,
  readdirSync,
  statSync,
  truncateSync,
  unlinkSync,
} from 'node:fs'
import { open } from 'node:fs/promises'
import { join } from 'node:path'
import { FILE_MAX, GIB, PART } from './attachment-size.mjs'

const identifier = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const digest = /^[0-9a-f]{64}$/
// An unfinished upload that has heard nothing for this long stops holding room.
const quiet = 30 * 60000
// Shorter than that, it still gives way to him sending the same file again. The
// pause between two parts is less than this, so a twin still going is left alone.
const settled = 10000

export function createUploads({
  directory,
  // Where finished attachments live, on the same disk.
  files,
  now,
  lifetime,
  // How long a part may send nothing before its connection is given up.
  idle = 60000,
  issue,
  plainName,
  contentType,
  // Throws when the disk or the attachment allowance cannot take these bytes.
  room,
  stillRoom,
  discard,
}) {
  const root = join(directory, 'uploads')
  let db
  // Whole-file hashes of the parts that counted. Rebuilt from disk after a restart.
  const hashes = new Map()
  const active = new Map()
  const gone = () => issue(404, 'That upload is gone. Send the file again.')

  // The table and folder are made with the first big upload, so an installation without one stays as it was.
  const made = () => !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='uploads'").get()
  function make() {
    mkdirSync(root, { recursive: true, mode: 0o700 })
    db.exec(`CREATE TABLE IF NOT EXISTS uploads (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, type TEXT, purpose TEXT, size INTEGER NOT NULL,
      have INTEGER NOT NULL, sha256 TEXT, createdAt INTEGER NOT NULL, touchedAt INTEGER NOT NULL, session TEXT)`)
  }
  const find = (id) => (identifier.test(id) && made() ? db.prepare('SELECT * FROM uploads WHERE id=?').get(id) : undefined)
  const finished = (id) => db.prepare('SELECT id,name,type,size FROM attachments WHERE id=? AND size IS NOT NULL').get(id)

  function unlink(path) {
    try {
      unlinkSync(path)
    } catch (error) {
      if (error.code !== 'ENOENT') return false
    }
    return true
  }
  function forget(id) {
    hashes.delete(id)
    if (unlink(join(root, id))) db.prepare('DELETE FROM uploads WHERE id=?').run(id)
  }

  const unfinished = () => (made() ? db.prepare('SELECT * FROM uploads WHERE have<size').all() : [])
  const stale = (row) => !active.has(row.id) && row.touchedAt <= now() - quiet

  // What unfinished uploads have claimed, how much of it is still to arrive and
  // how much is on the disk. Quiet ones count only when asked for.
  function waiting(all = false) {
    const total = { declared: 0, left: 0, have: 0 }
    for (const row of unfinished()) {
      if (!all && stale(row)) continue
      total.declared += row.size
      total.left += row.size - row.have
      total.have += row.have
    }
    return total
  }

  // Before a new upload is counted: his last try at the same file goes, and the
  // quiet ones go if the space is needed.
  function reclaim(name, size, session) {
    for (const row of unfinished())
      if (
        row.session === session &&
        row.name === name &&
        row.size === size &&
        !active.has(row.id) &&
        row.touchedAt <= now() - settled
      )
        forget(row.id)
    try {
      room(size, true)
    } catch {
      for (const row of unfinished()) if (stale(row)) forget(row.id)
    }
  }

  function age(path) {
    try {
      return statSync(path).mtimeMs
    } catch {
      return null
    }
  }

  function sweep(startup = false) {
    for (const row of made() ? db.prepare('SELECT * FROM uploads').all() : []) {
      if (active.has(row.id)) continue
      if (row.touchedAt <= now() - lifetime || (row.have === row.size && !finished(row.id))) forget(row.id)
      else if (startup && row.have === row.size) unlink(join(root, row.id))
      else if (startup) {
        // Only bytes that were confirmed stay. A restart may leave half a part.
        let length = 0
        try {
          length = statSync(join(root, row.id)).size
          if (length > row.have) truncateSync(join(root, row.id), row.have)
        } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
        if (length < row.have) db.prepare('UPDATE uploads SET have=? WHERE id=?').run(length, row.id)
      }
    }
    // Files that no row knows. A partial is junk at once. A stored file waits a
    // day, in case someone is putting an older database back by hand.
    for (const name of existsSync(root) ? readdirSync(root) : [])
      if (identifier.test(name) && !find(name)) unlink(join(root, name))
    const known = db.prepare('SELECT 1 FROM attachments WHERE id=?')
    for (const name of readdirSync(files)) {
      if (!identifier.test(name) || known.get(name)) continue
      const changed = age(join(files, name))
      if (changed !== null && changed <= now() - lifetime) unlink(join(files, name))
    }
  }

  function create(data, session = null) {
    const { size, purpose } = data
    if (typeof data.name !== 'string') throw issue(400, 'Choose a plain file name of up to 255 bytes.')
    const name = plainName(data.name)
    if (purpose !== undefined && purpose !== 'studio') throw issue(400, 'Unknown upload purpose.')
    const type = data.type ?? ''
    if (typeof type !== 'string' || type.length > 255) throw issue(400, 'Send the file type as text.')
    if (!Number.isSafeInteger(size) || size < 1) throw issue(400, 'That file is empty.')
    if (size > FILE_MAX) throw issue(413, `Choose a file up to ${FILE_MAX / GIB} GB.`)
    reclaim(name, size, session)
    room(size)
    make()
    const id = randomUUID()
    db.prepare('INSERT INTO uploads VALUES (?,?,?,?,?,0,NULL,?,?,?)').run(
      id,
      name,
      type.split(';')[0].trim().toLowerCase(),
      purpose ?? null,
      size,
      now(),
      now(),
      session,
    )
    return { id, have: 0, part: PART }
  }

  function status(id) {
    const row = find(id)
    if (!row) throw gone()
    const { size, have } = row
    if (have < size) return { id, size, have }
    // The answer to the last part can be lost on the way.
    const attachment = finished(id)
    if (!attachment) throw gone()
    return { id, size, have, attachment }
  }

  // One request at a time per upload. A newer one means the older connection is
  // no use any more, even if this end has not noticed yet.
  async function alone(id, req, work) {
    while (active.has(id)) {
      const other = active.get(id)
      other.req?.destroy()
      await other.done
    }
    let release
    active.set(id, { req, done: new Promise((resolve) => (release = resolve)) })
    try {
      return await work()
    } finally {
      active.delete(id)
      release()
    }
  }

  async function runningHash(id, have) {
    if (!hashes.has(id)) {
      const hash = createHash('sha256')
      if (have)
        for await (const chunk of createReadStream(join(root, id), { start: 0, end: have - 1 })) hash.update(chunk)
      hashes.set(id, hash)
    }
    return hashes.get(id).copy()
  }

  async function receive(id, at, req, signedIn) {
    const row = find(id)
    if (!row) throw gone()
    const { size, have } = row
    if (!/^\d{1,16}$/.test(at ?? '') || Number(at) !== have)
      throw Object.assign(issue(409, 'The upload is further along or behind. Go on from where the server is.'), {
        have,
      })
    if (have === size) {
      const attachment = finished(id)
      if (!attachment) throw gone()
      return { have, attachment }
    }
    const expected = req.headers['x-rgos-part-sha256']
    if (!digest.test(expected ?? '') || req.headers['content-encoding'])
      throw issue(400, 'Send the part as raw bytes with its SHA-256.')
    const length = Math.min(PART, size - have)
    if (Number(req.headers['content-length'] ?? length) > length) throw issue(413, 'That part is too big.')
    stillRoom(length, size)
    db.prepare('UPDATE uploads SET touchedAt=? WHERE id=?').run(now(), id)
    const path = join(root, id)
    const whole = await runningHash(id, have)
    const piece = createHash('sha256')
    let file, timer
    try {
      file = await open(path, have ? 'r+' : 'w', 0o600)
      const alive = () => {
        clearTimeout(timer)
        timer = setTimeout(() => req.destroy(), idle)
      }
      alive()
      let written = 0
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        alive()
        if (written + chunk.length > length) throw issue(413, 'That part is too big.')
        piece.update(chunk)
        whole.update(chunk)
        for (let done = 0; done < chunk.length; ) {
          const { bytesWritten } = await file.write(chunk, done, chunk.length - done, have + written + done)
          done += bytesWritten
        }
        written += chunk.length
      }
      clearTimeout(timer)
      if (!req.complete || written !== length) throw issue(400, 'That part arrived incomplete. Send it again.')
      if (piece.digest('hex') !== expected) throw issue(422, 'That part arrived damaged. Send it again.')
      await file.sync()
      await file.close()
      file = undefined
      if (!signedIn()) throw issue(401, 'Sign in again.')
      const total = have + length
      if (total < size) {
        db.prepare('UPDATE uploads SET have=?,touchedAt=? WHERE id=?').run(total, now(), id)
        hashes.set(id, whole)
        return { have: total }
      }
      const attachment = await finish(row, whole.digest('hex'))
      hashes.delete(id)
      return { have: total, attachment }
    } catch (error) {
      // Whatever did not count comes off the disk again.
      try {
        truncateSync(path, have)
      } catch {}
      if (error.expose) throw error
      if (req.destroyed && !req.complete) throw issue(400, 'That part arrived incomplete. Send it again.')
      throw issue(507, 'Could not save the file. Check RGOS storage.')
    } finally {
      clearTimeout(timer)
      await file?.close().catch(() => {})
    }
  }

  async function finish({ id, name, type: hint, purpose, size }, sha256) {
    const path = join(root, id)
    const head = Buffer.alloc(Math.min(4096, size))
    const file = await open(path, constants.O_RDONLY)
    try {
      await file.read(head, 0, head.length, 0)
    } finally {
      await file.close()
    }
    const type = contentType(head, hint)
    if (purpose === 'studio' && type !== 'image/png') throw issue(400, 'Choose a PNG overlay.')
    // Linked rather than moved: until the row is written the partial is still
    // there to go on from.
    const stored = join(files, id)
    unlink(stored)
    linkSync(path, stored)
    db.exec('BEGIN IMMEDIATE')
    try {
      db.prepare('INSERT INTO attachments(id,name,type,size,createdAt) VALUES (?,?,?,?,?)').run(
        id,
        name,
        type,
        size,
        now(),
      )
      if (purpose === 'studio') db.prepare('INSERT INTO studio_overlays VALUES(?)').run(id)
      db.prepare('UPDATE uploads SET have=size,sha256=?,touchedAt=? WHERE id=?').run(sha256, now(), id)
      db.exec('COMMIT')
    } catch (error) {
      db.exec('ROLLBACK')
      unlink(stored)
      throw error
    }
    unlink(path)
    return { id, name, type, size }
  }

  return {
    init(database) {
      db = database
      hashes.clear()
    },
    sweep,
    waiting,
    create,
    status,
    part: (id, at, req, signedIn) => alone(id, req, () => receive(id, at, req, signedIn)),
    cancel: (id) =>
      alone(id, undefined, () => {
        const row = find(id)
        if (!row) return {}
        // A finished file he has not sent goes too. A sent one stays.
        if (db.prepare('SELECT 1 FROM attachments WHERE id=? AND messageId IS NULL').get(id)) discard(id)
        forget(id)
        return {}
      }),
  }
}
