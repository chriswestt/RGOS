import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  truncateSync,
  writeFileSync,
} from 'node:fs'
import { Agent, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { createAttachments, DELETED_TYPE } from './attachments.mjs'
import { ALL_MAX, FILE_MAX, FREE_MIN, GIB, MESSAGE_MAX, MIB, PART, SMALL_FILE } from './attachment-size.mjs'
import { createApp } from './http.mjs'
import { createPostiz } from './postiz.mjs'
import { createRuntime } from './runtime.mjs'

const origin = 'https://files.example'
const secret = 'a-test-owner-key-that-is-only-used-in-memory'
const sha = (bytes) => createHash('sha256').update(bytes).digest('hex')
// Bytes that differ from part to part, so a part in the wrong place shows.
function bytes(length) {
  const out = Buffer.alloc(length)
  for (let i = 0; i + 4 <= length; i += 4096) out.writeUInt32LE((i / 4096) * 2654435761 >>> 0, i)
  return out
}
const full = 'The server is nearly full. Delete some big files first.'

async function fixture(t, { idle } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-uploads-'))
  const root = join(directory, 'attachments')
  const partials = join(directory, 'uploads')
  let clock = Date.now(),
    freeBytes = 100 * GIB,
    attachments,
    app,
    server,
    agent,
    port
  const removed = []
  let breaks = false
  const storage = { status: () => ({ freeBytes }) }
  async function boot() {
    attachments = createAttachments({ directory, storage, now: () => clock, idle })
    app = createRuntime({
      path: join(directory, 'chat.sqlite'),
      memoryOptions: { env: {} },
      attachments,
      availability: async () => ({}),
      runWithFallback: async ([provider]) => ({ provider, text: 'Done.' }),
    })
    const runtime = {
      action: (payload) => app.action(payload),
      snapshot: (since) => app.snapshot(since),
      fileRemoved: (...args) => {
        removed.push(args)
        if (breaks) throw Error('computer away')
      },
    }
    server = createApp({ runtime, attachments, origin, secret, push: {} })
    // Kept alive like a browser, so an early refusal can be read while a part is still going up.
    agent = new Agent({ keepAlive: true })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    port = server.address().port
  }
  function stop() {
    server.close()
    server.closeAllConnections()
    agent.destroy()
    attachments.close()
    app.close()
  }
  await boot()
  t.after(() => {
    stop()
    rmSync(directory, { force: true, recursive: true })
  })
  let credentials = {}
  function start(method, path, headers = {}) {
    return request({
      hostname: '127.0.0.1',
      port,
      method,
      path,
      agent,
      headers: { host: new URL(origin).host, origin, ...credentials, ...headers },
    })
  }
  function answer(req) {
    return new Promise((resolve, reject) => {
      req.on('error', reject)
      req.on('response', async (res) => {
        const body = []
        for await (const chunk of res) body.push(chunk)
        const data = Buffer.concat(body)
        resolve({
          status: res.statusCode,
          headers: res.headers,
          data,
          json: res.headers['content-type']?.includes('application/json') ? JSON.parse(data) : null,
        })
      })
    })
  }
  function send(method, path, payload, headers) {
    const raw = Buffer.isBuffer(payload)
    const req = start(method, path, {
      ...(payload !== undefined && { 'content-type': raw ? 'application/octet-stream' : 'application/json' }),
      ...(raw && { 'content-length': payload.length }),
      ...headers,
    })
    const result = answer(req)
    req.end(payload === undefined || raw ? payload : JSON.stringify(payload))
    return result
  }
  async function login() {
    credentials = {}
    const res = await send('POST', '/api/login', { key: secret })
    credentials = { cookie: res.headers['set-cookie'][0].split(';')[0] }
    credentials['x-csrf-token'] = (await send('GET', '/api/state')).json.csrf
  }
  await login()
  const f = {
    directory,
    root,
    partials,
    removed,
    send,
    start,
    answer,
    login,
    get attachments() {
      return attachments
    },
    space: (value) => (freeBytes = value),
    later: (hours) => (clock += hours * 3600 * 1000),
    breakHook: () => (breaks = true),
    async restart() {
      stop()
      await boot()
      await login()
    },
    sql(query, ...args) {
      const db = new DatabaseSync(join(directory, 'chat.sqlite'))
      try {
        return db.prepare(query).all(...args)
      } finally {
        db.close()
      }
    },
    create: (size, extra) => send('POST', '/api/uploads', { name: 'launch video.mp4', size, ...extra }),
    put: (id, at, part, hash = sha(part), headers) =>
      send('PUT', `/api/uploads/${id}?at=${at}`, part, { 'x-rgos-part-sha256': hash, ...headers }),
    // Send a whole file, part by part.
    async upload(data, extra) {
      const { id } = (await f.create(data.length, extra)).json
      let res
      for (let at = 0; at < data.length; at += PART) {
        res = await f.put(id, at, data.subarray(at, at + PART))
        assert.equal(res.status, 200, res.data.toString())
      }
      return res.json.attachment
    },
    // A message from him, so a file can be sent or a reply can carry one.
    async message(attachmentIds = [], text = 'here, fuckin take it') {
      const bot = await f.send('POST', '/api/action', { type: 'createBot', name: 'Vid' + ++bots, order: ['claude'] })
      const { threadId } = bot.json
      const res = await f.send('POST', '/api/action', {
        type: 'send',
        threadId,
        requestId: 'r' + bots,
        text,
        attachmentIds,
      })
      assert.equal(res.status, 200, res.data.toString())
      const [{ id }] = f.sql('SELECT id FROM messages WHERE threadId=? AND botId IS NULL', threadId)
      return { threadId, messageId: id }
    },
  }
  let bots = 0
  return f
}

const head = Buffer.from('....ftypisom', 'latin1')
function video(length) {
  const data = bytes(length)
  head.copy(data)
  return data
}
async function text(stream) {
  const chunks = []
  for await (const chunk of stream) chunks.push(chunk)
  return Buffer.concat(chunks)
}

test('a file in three parts becomes an ordinary attachment with the right row, bytes and hash', async (t) => {
  const f = await fixture(t)
  const data = video(2 * PART + 1234)
  const created = await f.create(data.length, { type: 'video/mp4' })
  assert.equal(created.status, 200)
  const { id } = created.json
  assert.deepEqual(created.json, { id, have: 0, part: 8388608 })
  assert.deepEqual((await f.put(id, 0, data.subarray(0, PART))).json, { have: PART })
  assert.deepEqual((await f.send('GET', '/api/uploads/' + id)).json, { id, size: data.length, have: PART })
  assert.deepEqual((await f.put(id, PART, data.subarray(PART, 2 * PART))).json, { have: 2 * PART })
  const last = await f.put(id, 2 * PART, data.subarray(2 * PART))
  const attachment = { id, name: 'launch video.mp4', type: 'video/mp4', size: data.length }
  assert.deepEqual(last.json, { have: data.length, attachment })
  assert.equal(sha(readFileSync(join(f.root, id))), sha(data))
  assert.equal(statSync(join(f.root, id)).mode & 0o777, 0o600)
  assert.equal(statSync(join(f.root, id)).nlink, 1)
  assert.deepEqual(readdirSync(f.partials), [])
  assert.equal(f.sql('SELECT sha256 FROM uploads WHERE id=?', id)[0].sha256, sha(data))
  const [row] = f.sql('SELECT name,type,size,messageId FROM attachments WHERE id=?', id)
  assert.deepEqual({ ...row }, { name: attachment.name, type: 'video/mp4', size: data.length, messageId: null })
  // The last answer can get lost. Asking again gives it again.
  assert.deepEqual((await f.send('GET', '/api/uploads/' + id)).json.attachment, attachment)
  assert.deepEqual((await f.put(id, data.length, Buffer.alloc(0))).json, { have: data.length, attachment })
  // It is sent like any other file and downloads with ranges.
  await f.message([id])
  const slice = await f.send('GET', '/api/attachments/' + id, undefined, { range: `bytes=${PART - 2}-${PART + 1}` })
  assert.equal(slice.status, 206)
  assert.deepEqual(slice.data, data.subarray(PART - 2, PART + 2))
})

test('a damaged part, a wrong place and a wrong length do not count', async (t) => {
  const f = await fixture(t)
  const data = video(PART + 100)
  const { id } = (await f.create(data.length)).json
  const first = data.subarray(0, PART)
  const damaged = await f.put(id, 0, first, sha(Buffer.from('something else')))
  assert.equal(damaged.status, 422)
  assert.equal(damaged.json.message, 'That part arrived damaged. Send it again.')
  assert.equal(statSync(join(f.partials, id)).size, 0)
  for (const [at, part, hash, status] of [
    [0, first.subarray(0, 10), undefined, 400],
    [0, Buffer.concat([first, first.subarray(0, 1)]), undefined, 413],
    [0, first, 'nope', 400],
    ['x', first, undefined, 409],
  ])
    assert.equal((await f.put(id, at, part, hash)).status, status)
  assert.deepEqual((await f.put(id, 0, first)).json, { have: PART })
  const behind = await f.put(id, 0, first)
  assert.equal(behind.status, 409)
  assert.equal(behind.json.have, PART)
  assert.ok(behind.json.message)
  assert.equal((await f.put(id, PART, data.subarray(PART))).json.attachment.size, data.length)
  assert.equal(sha(readFileSync(join(f.root, id))), sha(data))
})

// A part that stops halfway, as on a bad link.
async function halfPart(f, id, at, part) {
  const req = f.start('PUT', `/api/uploads/${id}?at=${at}`, {
    'x-rgos-part-sha256': sha(part),
    'content-length': part.length,
  })
  req.on('error', () => {})
  req.write(part.subarray(0, part.length / 2))
  for (let i = 0; i < 200; i++) {
    if (existsSync(join(f.partials, id)) && statSync(join(f.partials, id)).size > at) return req
    await wait(10)
  }
  assert.fail('The half part never reached the disk.')
}

test('an upload goes on after the connection drops', async (t) => {
  const f = await fixture(t)
  const data = video(2 * PART)
  const { id } = (await f.create(data.length)).json
  await f.put(id, 0, data.subarray(0, PART))
  const req = await halfPart(f, id, PART, data.subarray(PART))
  req.destroy()
  for (let i = 0; i < 200 && statSync(join(f.partials, id)).size > PART; i++) await wait(10)
  assert.deepEqual((await f.send('GET', '/api/uploads/' + id)).json, { id, size: data.length, have: PART })
  assert.equal(statSync(join(f.partials, id)).size, PART)
  assert.equal((await f.put(id, PART, data.subarray(PART))).json.attachment.size, data.length)
  assert.equal(sha(readFileSync(join(f.root, id))), sha(data))
})

test('a new try takes over from a connection that hangs, and a silent one is dropped', async (t) => {
  const f = await fixture(t, { idle: 5000 })
  const data = video(PART + 5)
  const { id } = (await f.create(data.length)).json
  const hung = await halfPart(f, id, 0, data.subarray(0, PART))
  assert.deepEqual((await f.put(id, 0, data.subarray(0, PART))).json, { have: PART })
  hung.destroy()

  const quiet = await fixture(t, { idle: 100 })
  const other = (await quiet.create(data.length)).json.id
  const silent = await halfPart(quiet, other, 0, data.subarray(0, PART))
  await Promise.race([
    new Promise((resolve) => silent.once('close', resolve)),
    wait(3000, undefined, { ref: false }).then(() => assert.fail('Still open.')),
  ])
  for (let i = 0; i < 200 && statSync(join(quiet.partials, other)).size; i++) await wait(10)
  assert.equal(statSync(join(quiet.partials, other)).size, 0)
})

test('an upload survives a restart, half a part does not, and an idle one goes after a day', async (t) => {
  const f = await fixture(t)
  const data = video(PART + 99)
  const { id } = (await f.create(data.length)).json
  await f.put(id, 0, data.subarray(0, PART))
  const idle = (await f.create(data.length)).json.id
  // Half a part was on disk when the server went down.
  writeFileSync(join(f.partials, id), Buffer.concat([data.subarray(0, PART), Buffer.alloc(50)]))
  f.later(23)
  await f.restart()
  assert.equal(statSync(join(f.partials, id)).size, PART)
  assert.deepEqual((await f.send('GET', '/api/uploads/' + id)).json, { id, size: data.length, have: PART })
  assert.equal((await f.put(id, PART, data.subarray(PART))).json.attachment.size, data.length)
  assert.equal(sha(readFileSync(join(f.root, id))), sha(data))
  assert.equal(f.sql('SELECT sha256 FROM uploads WHERE id=?', id)[0].sha256, sha(data))

  // Bytes the disk lost are asked for again.
  const lost = (await f.create(data.length)).json.id
  await f.put(lost, 0, data.subarray(0, PART))
  truncateSync(join(f.partials, lost), 1000)
  await f.restart()
  assert.equal((await f.send('GET', '/api/uploads/' + lost)).json.have, 1000)
  assert.equal((await f.put(lost, 1000, data.subarray(1000))).json.attachment.size, data.length)
  assert.equal(sha(readFileSync(join(f.root, lost))), sha(data))

  f.later(25)
  await f.restart()
  assert.equal((await f.send('GET', '/api/uploads/' + idle)).status, 404)
  assert.deepEqual(readdirSync(f.partials), [])
  // Finished but never sent, so it goes too.
  assert.deepEqual(readdirSync(f.root), [])
  assert.deepEqual(f.sql('SELECT id FROM uploads'), [])
})

test('cancel removes the partial, or the finished file he never sent, but not a sent one', async (t) => {
  const f = await fixture(t)
  const data = video(PART + 1)
  const { id } = (await f.create(data.length)).json
  await f.put(id, 0, data.subarray(0, PART))
  assert.deepEqual((await f.send('DELETE', '/api/uploads/' + id)).json, {})
  assert.deepEqual(readdirSync(f.partials), [])
  assert.equal((await f.send('GET', '/api/uploads/' + id)).status, 404)
  assert.equal((await f.put(id, PART, data.subarray(PART))).status, 404)
  assert.deepEqual((await f.send('DELETE', '/api/uploads/' + id)).json, {})
  const unsent = await f.upload(data)
  await f.send('DELETE', '/api/uploads/' + unsent.id)
  assert.deepEqual(readdirSync(f.root), [])
  const sent = await f.upload(data)
  await f.message([sent.id])
  await f.send('DELETE', '/api/uploads/' + sent.id)
  assert.deepEqual(readdirSync(f.root), [sent.id])
})

test('no session, no token and another site are refused on every upload route', async (t) => {
  const f = await fixture(t)
  const data = video(100)
  const { id } = (await f.create(data.length)).json
  const routes = [
    ['POST', '/api/uploads', { name: 'a', size: 5 }],
    ['GET', '/api/uploads/' + id],
    ['PUT', `/api/uploads/${id}?at=0`, data],
    ['DELETE', '/api/uploads/' + id],
    ['DELETE', '/api/attachments/' + id],
  ]
  for (const [method, path, body] of routes) {
    const headers = { 'x-rgos-part-sha256': sha(data) }
    assert.equal((await f.send(method, path, body, { ...headers, cookie: '' })).status, 401, method)
    assert.equal((await f.send(method, path, body, { ...headers, origin: 'https://wrong.example' })).status, 403)
    if (method !== 'GET')
      assert.equal((await f.send(method, path, body, { ...headers, 'x-csrf-token': 'wrong' })).status, 403)
  }
  // The other verbs open nothing else.
  assert.equal((await f.send('DELETE', '/api/uploads/../state')).status, 404)
  assert.equal((await f.send('PUT', '/api/state', data)).status, 403)
  await f.send('POST', '/api/logout', {})
  assert.equal((await f.put(id, 0, data)).status, 401)
  await f.login()
  assert.equal((await f.send('GET', '/api/uploads/' + id)).json.have, 0)
})

test('signing out during a part keeps that part from counting', async (t) => {
  const f = await fixture(t)
  const data = video(PART)
  const { id } = (await f.create(data.length)).json
  const req = await halfPart(f, id, 0, data)
  const result = f.answer(req).catch(() => null)
  await f.send('POST', '/api/logout', {})
  req.end(data.subarray(data.length / 2))
  const res = await result
  if (res) assert.equal(res.status, 401)
  await f.login()
  assert.equal((await f.send('GET', '/api/uploads/' + id)).json.have, 0)
  assert.deepEqual(readdirSync(f.root), [])
})

test('names, sizes and every limit are checked when an upload starts', async (t) => {
  const f = await fixture(t)
  for (const [size, extra, status] of [
    [0, {}, 400],
    [1.5, {}, 400],
    ['100', {}, 400],
    [100, { name: '../x' }, 400],
    [100, { name: 7 }, 400],
    [100, { type: 'x'.repeat(256) }, 400],
    [100, { purpose: 'other' }, 400],
    [FILE_MAX + 1, {}, 413],
  ])
    assert.equal((await f.create(size, extra)).status, status, JSON.stringify([size, extra]))
  f.space(FREE_MIN + FILE_MAX - 1)
  const tight = await f.create(FILE_MAX)
  assert.equal(tight.status, 507)
  assert.equal(tight.json.message, full)
  f.space(null)
  assert.equal((await f.create(100)).status, 507)
  // All together, counting what is still on its way.
  f.space(100 * GIB)
  for (let i = 0; i < ALL_MAX / FILE_MAX; i++) assert.equal((await f.create(FILE_MAX)).status, 200)
  const held = 'Unfinished uploads are holding the space. Cancel them or try again in half an hour.'
  assert.equal((await f.create(1)).json.message, held)
  // And the free space counts them too.
  for (const { id } of f.sql('SELECT id FROM uploads')) await f.send('DELETE', '/api/uploads/' + id)
  f.space(FREE_MIN + FILE_MAX + 10)
  assert.equal((await f.create(FILE_MAX)).status, 200)
  assert.equal((await f.create(11)).json.message, held)
})

const ids = (f) => f.sql('SELECT id FROM uploads ORDER BY rowid').map((row) => row.id)

test('sending the same file again drops the try he gave up on, before space is counted', async (t) => {
  const f = await fixture(t)
  f.space(FREE_MIN + FILE_MAX + 10)
  const first = (await f.create(FILE_MAX)).json.id
  // Seconds old, it may be a twin still going up.
  assert.equal((await f.create(FILE_MAX)).status, 507)
  f.later(1 / 60)
  assert.equal((await f.create(FILE_MAX, { name: 'other.mp4' })).status, 507)
  const second = await f.create(FILE_MAX)
  assert.equal(second.status, 200)
  assert.deepEqual(ids(f), [second.json.id])
  assert.equal((await f.send('GET', '/api/uploads/' + first)).status, 404)
  // Another login's upload of the same file is not touched.
  await f.login()
  f.later(1 / 60)
  assert.equal((await f.create(FILE_MAX)).status, 507)
  assert.deepEqual(ids(f), [second.json.id])
})

test('uploads quiet for half an hour stop holding space, one still receiving does not', async (t) => {
  const f = await fixture(t, { idle: 60000 })
  const data = video(PART + 10)
  f.space(28 * GIB)
  const a = (await f.create(FILE_MAX, { name: 'a.mp4' })).json.id
  const b = (await f.create(FILE_MAX, { name: 'b.mp4' })).json.id
  const live = (await f.create(data.length)).json.id
  const req = await halfPart(f, live, 0, data.subarray(0, PART))
  const result = f.answer(req)
  const refused = await f.create(FILE_MAX, { name: 'c.mp4' })
  assert.equal(refused.status, 507)
  assert.match(refused.json.message, /^Unfinished uploads are holding the space/)
  f.later(0.6)
  // Room to spare, so nothing is dropped and he can still go on with them.
  assert.equal((await f.create(5)).status, 200)
  assert.equal(ids(f).length, 4)
  const c = await f.create(FILE_MAX, { name: 'c.mp4' })
  assert.equal(c.status, 200)
  assert.ok(!ids(f).includes(a) && !ids(f).includes(b))
  assert.ok(ids(f).includes(live))
  req.end(data.subarray(PART / 2, PART))
  assert.deepEqual((await result).json, { have: PART })
  assert.equal((await f.put(live, PART, data.subarray(PART))).status, 200)
})

test('the disk filling up during an upload stops the part and keeps what arrived', async (t) => {
  const f = await fixture(t)
  const data = video(2 * PART)
  const { id } = (await f.create(data.length)).json
  await f.put(id, 0, data.subarray(0, PART))
  f.space(FREE_MIN + PART - 1)
  const res = await f.put(id, PART, data.subarray(PART))
  assert.equal(res.status, 507)
  assert.equal(res.json.message, full)
  f.space(100 * GIB)
  assert.equal((await f.send('GET', '/api/uploads/' + id)).json.have, PART)
  assert.equal((await f.put(id, PART, data.subarray(PART))).status, 200)
})

test('one message holds up to the message limit, and the small route is as before', async (t) => {
  const f = await fixture(t)
  const ids = []
  for (let i = 0; i < 3; i++) {
    const res = await f.send('POST', '/api/attachments', Buffer.from('x'), { 'x-rgos-name': 'a' + i })
    assert.equal(res.status, 201)
    ids.push(res.json.id)
  }
  // Pretend sizes, so no gigabytes have to be written.
  const db = new DatabaseSync(join(f.directory, 'chat.sqlite'))
  for (const id of ids) db.prepare('UPDATE attachments SET size=? WHERE id=?').run(MESSAGE_MAX / 3 + 1, id)
  db.close()
  const bot = await f.send('POST', '/api/action', { type: 'createBot', name: 'Big', order: ['claude'] })
  const res = await f.send('POST', '/api/action', {
    type: 'send',
    threadId: bot.json.threadId,
    requestId: 'big',
    text: 'all of em',
    attachmentIds: ids,
  })
  assert.equal(res.status, 400)
  assert.match(res.json.error, /up to 8 GB/)
  const over = await f.send('POST', '/api/attachments', Buffer.alloc(SMALL_FILE + 1), { 'x-rgos-name': 'b' })
  assert.equal(over.status, 413)
})

test('server code reads a sent file as a stream, whole or a range', async (t) => {
  const f = await fixture(t)
  const data = video(PART + 500)
  const file = await f.upload(data)
  assert.throws(() => f.attachments.open(file.id), { status: 404 })
  await f.message([file.id])
  const opened = f.attachments.open(file.id)
  assert.deepEqual(
    { id: opened.id, name: opened.name, type: opened.type, size: opened.size },
    file,
  )
  assert.equal(sha(await text(opened.stream())), sha(data))
  assert.deepEqual(await text(opened.stream({ start: PART - 3, end: PART + 3 })), data.subarray(PART - 3, PART + 4))
  assert.deepEqual(await text(opened.stream({ start: data.length - 2 })), data.subarray(-2))
  assert.throws(() => opened.stream({ start: 5, end: data.length }), RangeError)
  assert.throws(() => f.attachments.open('../chat.sqlite'), { status: 404 })
})

test('a big generated file is saved and read back without ever being held', async (t) => {
  const f = await fixture(t)
  const { messageId } = await f.message()
  const block = bytes(MIB)
  const size = 300 * MIB
  let peak = 0
  const base = process.memoryUsage().arrayBuffers
  const sample = () => (peak = Math.max(peak, process.memoryUsage().arrayBuffers - base))
  async function* source() {
    for (let i = 0; i < size / MIB; i++) {
      sample()
      yield block
    }
  }
  const file = await f.attachments.addStream({ messageId, name: 'render.bin', size, source: source() })
  assert.deepEqual(file, { id: file.id, name: 'render.bin', type: 'application/octet-stream', size })
  const hash = createHash('sha256')
  let largest = 0
  for await (const chunk of f.attachments.open(file.id).stream()) {
    largest = Math.max(largest, chunk.length)
    hash.update(chunk)
    sample()
  }
  const expected = createHash('sha256')
  for (let i = 0; i < size / MIB; i++) expected.update(block)
  assert.equal(hash.digest('hex'), expected.digest('hex'))
  assert.ok(largest <= MIB, String(largest))
  assert.ok(peak < size / 2, String(peak))
  await assert.rejects(f.attachments.read(file.id), { status: 413, message: /too big to open whole/ })
})

test('a streamed file obeys the limits and leaves nothing behind when it fails', async (t) => {
  const f = await fixture(t)
  const { messageId } = await f.message()
  const add = (size, source, name = 'a.bin') => f.attachments.addStream({ messageId, name, size, source })
  async function* of(...chunks) {
    yield* chunks
  }
  await assert.rejects(add(0, of()), { status: 400 })
  await assert.rejects(add(FILE_MAX + 1, of()), { status: 413 })
  await assert.rejects(add(10, of(), '../a'), { status: 400 })
  await assert.rejects(add(4, of(Buffer.alloc(3))), { status: 400 })
  await assert.rejects(add(4, of(Buffer.alloc(5))), { status: 400 })
  const stopped = Object.assign(Error('stopped'), { name: 'AbortError' })
  await assert.rejects(
    add(10, (async function* () {
      yield Buffer.alloc(2)
      throw stopped
    })()),
    (error) => error === stopped,
  )
  f.space(FREE_MIN + SMALL_FILE)
  await assert.rejects(add(SMALL_FILE + 1, of()), { status: 507, message: full })
  f.space(100 * GIB)
  // The disk fills while it arrives.
  await assert.rejects(
    add(SMALL_FILE + 1, (async function* () {
      yield Buffer.alloc(PART)
      f.space(FREE_MIN)
      yield Buffer.alloc(PART)
    })()),
    { status: 507, message: full },
  )
  f.space(100 * GIB)
  assert.deepEqual(readdirSync(f.root), [])
  assert.deepEqual(f.sql('SELECT id FROM attachments'), [])
  const first = await add(3, of(Buffer.from('abc')))
  const db = new DatabaseSync(join(f.directory, 'chat.sqlite'))
  db.prepare('UPDATE attachments SET size=? WHERE id=?').run(MESSAGE_MAX - 2, first.id)
  db.close()
  await assert.rejects(add(3, of(Buffer.from('abc'))), { status: 413, message: /One message carries up to 8 GB/ })
})

test('deleting a sent file frees its bytes and leaves a stub nothing trips over', async (t) => {
  const f = await fixture(t)
  const data = video(2000)
  const file = await f.upload(data)
  const { messageId } = await f.message([file.id])
  assert.equal((await f.send('DELETE', '/api/attachments/' + file.id, undefined, { cookie: '' })).status, 401)
  const res = await f.send('DELETE', '/api/attachments/' + file.id)
  assert.equal(res.status, 200)
  assert.deepEqual(res.json, {})
  assert.deepEqual(f.removed, [[messageId, file.id]])
  assert.deepEqual(readdirSync(f.root), [])
  const stub = { ...file, type: DELETED_TYPE, deleted: true }
  assert.deepEqual(f.attachments.list(messageId), [stub])
  assert.deepEqual((await f.send('GET', '/api/state')).json.messages[0].attachments, [stub])
  const download = await f.send('GET', '/api/attachments/' + file.id)
  assert.equal(download.status, 410)
  assert.equal(download.json.error, 'That file was deleted.')
  for (const use of [() => f.attachments.open(file.id), () => f.attachments.source(file.id)])
    assert.throws(use, { status: 410, message: 'That file was deleted.' })
  await assert.rejects(f.attachments.read(file.id), { status: 410 })
  const [{ threadId }] = f.sql('SELECT threadId FROM messages WHERE id=?', messageId)
  assert.deepEqual(f.attachments.listFor(threadId), [])
  // A hook that fails does not change the answer, and gets the id again.
  f.breakHook()
  const again = await f.send('DELETE', '/api/attachments/' + file.id)
  assert.deepEqual([again.status, again.json], [200, {}])
  assert.deepEqual(f.removed.at(-1), [messageId, file.id])
  assert.equal((await f.send('DELETE', '/api/attachments/nope')).status, 404)
  // It no longer counts against what all files may take, and a restart keeps the stub.
  await f.restart()
  assert.deepEqual(f.attachments.list(messageId), [stub])
})

test('the sweep takes files no row knows, once they are a day old', async (t) => {
  const f = await fixture(t)
  const kept = (await f.send('POST', '/api/attachments', video(100), { 'x-rgos-name': 'kept.mp4' })).json
  await f.message([kept.id])
  const stray = '11111111-1111-1111-1111-111111111111'
  writeFileSync(join(f.root, stray), 'x')
  // No big upload yet, so no folder of partials.
  assert.equal(existsSync(f.partials), false)
  mkdirSync(f.partials)
  writeFileSync(join(f.partials, stray), 'x')
  await f.restart()
  assert.deepEqual(readdirSync(f.partials), [])
  assert.deepEqual(readdirSync(f.root).sort(), [stray, kept.id].sort())
  f.later(25)
  await f.restart()
  assert.deepEqual(readdirSync(f.root), [kept.id])
})

test('Postiz is sent a file from disk, and a huge one is refused in plain words', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-postiz-'))
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  const path = join(directory, 'reel')
  writeFileSync(path, 'moving pictures')
  let got
  const postiz = createPostiz({
    vault: { secret: (name) => (name === 'POSTIZ_API_KEY' ? { id: 'k', revision: 1, value: 'key' } : undefined) },
    fetcher: async (address, init) => {
      if (address.endsWith('/upload')) {
        got = await init.body.get('file').text()
        return Response.json({ id: 'm', path: 'https://files.example/m.mp4' })
      }
      return Response.json([{ postId: 'p' }])
    },
  })
  const item = { action: 'now', channel: 'x1', service: 'x', text: 'go', files: [{ id: 'f' }], mediaUrls: [], settings: {} }
  const open = () => ({ path, name: 'reel.mp4', type: 'video/mp4' })
  assert.equal((await postiz.run(item, open)).state, 'done')
  assert.equal(got, 'moving pictures')
  truncateSync(path, GIB + 1)
  got = undefined
  assert.deepEqual(await postiz.run(item, open), {
    state: 'failed',
    note: 'reel.mp4 is over 1 GB, too big for Postiz. Send a smaller copy or a public link.',
  })
  assert.equal(got, undefined)
})
