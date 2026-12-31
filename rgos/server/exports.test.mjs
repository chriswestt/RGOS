import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
  unlinkSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { createExports } from './exports.mjs'

const local = { scope: 'local', valid: () => true, hasThread: (id) => id === 'chat' }
const meta = () => ({ id: randomUUID(), threadId: 'chat', name: 'Example.MP4' })
const hold = async (signal) => {
  signal.throwIfAborted()
  return new Promise((_, reject) =>
    signal.addEventListener('abort', () => reject(signal.reason), { once: true }),
  )
}
const wait = async (fn) => {
  for (let i = 0; i < 500; i++) {
    if (fn()) return
    await delay(4)
  }
  assert.fail('Export state did not settle')
}
const output = (dir) => {
  writeFileSync(join(dir, 'edit.mp4'), 'movie', { mode: 0o600 })
  return { size: 5 }
}
function fixture(t, methods = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-export-'))
  const root = join(directory, 'studio-exports')
  const path = join(root, 'jobs.sqlite')
  let time = Date.now(),
    queue
  const prepared = []
  const studio = {
    async prepareExport(req, valid, signal, dir) {
      prepared.push(dir)
      writeFileSync(join(dir, 'video'), 'private', { mode: 0o600 })
      return { key: prepared.length }
    },
    async encodeExport(dir) {
      return output(dir)
    },
    ...methods,
  }
  const storage = { status: () => ({ freeBytes: 12 * 1024 ** 3 }) }
  const start = () => (queue = createExports({ directory, studio, storage, now: () => time }))
  start()
  t.after(async () => {
    await queue.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    prepared,
    storage,
    root,
    path,
    studio,
    start,
    advance(ms) {
      time += ms
    },
    get worker() {
      return queue
    },
    send(info = meta(), access = local) {
      return queue.submit(Readable.from([]), info, access)
    },
    rows() {
      return queue.list('local')
    },
  }
}

test('one encoder, bounded queue, monotonic progress and cancellation with no partial downloads', async (t) => {
  const order = []
  const f = fixture(t, {
    async encodeExport(dir, plan, signal, notify) {
      order.push(plan.key)
      if (plan.key === 1) {
        notify(0.718)
        notify(NaN)
        notify(0.22)
        output(dir)
        await hold(signal)
      }
      return output(dir)
    },
  })
  const one = await f.send()
  assert.equal(one.status, 'queued')
  await wait(() => f.rows()[0].progress === 71)
  assert.equal(statSync(f.root).mode & 0o777, 0o700)
  assert.equal(statSync(f.path).mode & 0o777, 0o600)
  assert.equal(statSync(f.prepared[0]).mode & 0o777, 0o700)
  await assert.rejects(f.send(one), { status: 409 })
  await assert.rejects(f.worker.serve({}, {}, one.id, local), { status: 404 })
  assert.throws(() => f.worker.remove(one.id, 'local'), { status: 409 })
  const two = await f.send(),
    three = await f.send(),
    four = await f.send()
  await assert.rejects(f.send(), { status: 409 })
  assert.deepEqual(order, [1])
  f.worker.cancel(two.id, 'local')
  assert.equal(existsSync(f.prepared[1]), false)
  f.worker.cancel(one.id, 'local')
  f.worker.remove(one.id, 'local')
  await wait(() => f.rows().filter((e) => e.status === 'ready').length === 2)
  assert.deepEqual(order, [1, 3, 4])
  assert.equal(existsSync(f.prepared[0]), false)
  assert.deepEqual(
    f.rows().map((e) => e.id),
    [four.id, three.id, two.id],
  )
  assert.deepEqual(readdirSync(f.prepared[2]), ['edit.mp4'])
  assert.throws(() => f.worker.cancel(three.id, 'local'), { status: 409 })
})

test('interrupted receiving and a deleted originating chat can never leave a job', async (t) => {
  let next = Promise.withResolvers()
  const f = fixture(t, {
    async prepareExport(req, valid, signal) {
      await next.promise
      signal.throwIfAborted()
      return {}
    },
  })
  let present = true
  const pending = f.send(meta(), { ...local, hasThread: () => present })
  assert.deepEqual(f.rows(), [])
  await assert.rejects(f.send(), { status: 409 })
  present = false
  next.resolve()
  await assert.rejects(pending, { status: 400 })
  assert.deepEqual(f.rows(), [])
  next = Promise.withResolvers()
  const req = Readable.from([])
  const end = f.worker.submit(req, meta(), local)
  req.emit('aborted')
  next.resolve()
  await assert.rejects(end, { name: 'AbortError' })
  assert.deepEqual(readdirSync(f.root), ['jobs.sqlite'])
})

test('only the submitting session can explicitly stop an in-flight preparation', async (t) => {
  const uploading = Promise.withResolvers()
  const f = fixture(t, {
    async prepareExport(req, valid, signal) {
      uploading.resolve(signal)
      await hold(signal)
    },
  })
  const entry = meta()
  const pending = f.send(entry, { ...local, scope: 'phone' })
  const signal = await uploading.promise
  assert.throws(() => f.worker.cancel(entry.id, 'local'), { status: 404 })
  assert.equal(signal.aborted, false)
  f.worker.cancel(entry.id, 'phone')
  await assert.rejects(pending, { name: 'AbortError' })
  assert.deepEqual(f.worker.list('phone'), [])
  assert.deepEqual(readdirSync(f.root), ['jobs.sqlite'])
})

test('expired local and revoked phone renders are aborted and private files reclaimed', async (t) => {
  const f = fixture(t, {
    async encodeExport(dir, plan, signal) {
      await hold(signal)
    },
  })
  const phone = { ...local, scope: 'phone' }
  await f.send(meta(), phone)
  await f.send()
  f.worker.revoke('phone')
  await wait(() => !existsSync(f.prepared[0]))
  assert.deepEqual(f.worker.list('phone'), [])
  await wait(() => f.rows()[0].status === 'rendering')
  f.advance(86400000)
  assert.deepEqual(f.rows(), [])
  await wait(() => !existsSync(f.prepared[1]))
  assert.deepEqual(readdirSync(f.root), ['jobs.sqlite'])
})

test('private names, error sanitization, free space and broken output checks', async (t) => {
  const f = fixture(t, {
    async encodeExport() {
      throw Error('/private/profile/source.txt')
    },
  })
  const first = await f.send({ ...meta(), name: '..bad/\\name:\u202e\n.MP4' })
  assert.equal(first.name, 'badname.mp4')
  await wait(() => f.rows()[0].status === 'failed')
  assert.doesNotMatch(JSON.stringify(f.rows()), /profile|folder|plan|scope/)
  assert.equal(existsSync(f.prepared[0]), false)
  f.storage.status = () => ({ freeBytes: 1024 ** 3 })
  await f.send()
  await wait(() => f.rows()[0].status === 'failed')
  assert.match(f.rows()[0].error, /space/)
  f.storage.status = () => ({ freeBytes: 3 * 1024 ** 3 })
  f.studio.encodeExport = async (dir) => {
    output(dir)
    return { size: 17 }
  }
  await f.send()
  await wait(() => f.rows()[0].status === 'failed')
  assert.equal(existsSync(f.prepared[2]), false)
})

test('unsafe replacement files are not advertised or followed across a restart', async (t) => {
  const f = fixture(t)
  await f.send()
  await wait(() => f.rows()[0].status === 'ready')
  await f.worker.close()
  const outputFile = join(f.prepared[0], 'edit.mp4')
  unlinkSync(outputFile)
  symlinkSync(f.path, outputFile)
  f.start()
  assert.equal(f.rows()[0].status, 'failed')
  assert.equal(existsSync(outputFile), false)
  await f.send()
  await wait(() => f.rows()[0].status === 'ready')
  chmodSync(join(f.prepared[1], 'edit.mp4'), 0o644)
  assert.equal(f.rows()[0].status, 'failed')
  assert.ok(!f.rows()[0].size)
})

test('boot reclaims incomplete input and remote jobs and caps interrupted local retries', async (t) => {
  const f = fixture(t, {
    async encodeExport(dir, plan, signal) {
      await hold(signal)
    },
  })
  await f.send()
  const abandoned = await f.send()
  const phone = await f.send()
  await f.worker.close()
  const db = new DatabaseSync(f.path)
  try {
    db.exec('UPDATE renders SET attempts=3')
    db.prepare("UPDATE renders SET status='receiving' WHERE id=?").run(abandoned.id)
    db.prepare("UPDATE renders SET scope='expired' WHERE id=?").run(phone.id)
  } finally {
    db.close()
  }
  f.start()
  await wait(() => f.rows()[0].status === 'failed')
  assert.equal(f.rows().length, 1)
  assert.match(f.rows()[0].error, /repeatedly/)
  assert.deepEqual(readdirSync(f.root), ['jobs.sqlite'])
})

test('limits per scope and overall account for completed outputs as well', async (t) => {
  const f = fixture(t)
  for (let i = 0; i < 16; i++) {
    const scope = i < 12 ? 'local' : 'phone'
    await f.send(meta(), { ...local, scope })
    await wait(() => f.worker.list(scope)[0].status === 'ready')
    if (i === 11) await assert.rejects(f.send(), { status: 409 })
  }
  await assert.rejects(f.send(meta(), { ...local, scope: 'tablet' }), { status: 409 })
  f.worker.remove(f.rows()[0].id, 'local')
  await f.send()
  await wait(() => f.rows()[0].status === 'ready')
  f.advance(86400001)
  assert.deepEqual(f.rows(), [])
  await wait(() => readdirSync(f.root).length === 1)
  assert.deepEqual(readdirSync(f.root), ['jobs.sqlite'])
})
