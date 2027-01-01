import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { createAttachments } from './attachments.mjs'
import { createApp } from './http.mjs'
import { createRuntime } from './runtime.mjs'

const route = '/api/attachments'
const origin = 'https://files.example'
const secret = 'a-test-owner-key-that-is-only-used-in-memory'
const png = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
)

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-files-'))
  const root = join(directory, 'attachments')
  let clock = Date.now(),
    freeBytes = 10 * 1024 ** 3
  const prompts = []
  const storage = { status: () => ({ freeBytes }) }
  const attachments = createAttachments({ directory, storage, now: () => clock })
  function open() {
    return createRuntime({
      path: join(directory, 'chat.sqlite'),
      memoryOptions: { env: {} },
      attachments,
      availability: async () => ({}),
      runWithFallback: async ([provider], prompt) => {
        prompts.push(prompt)
        return { provider, text: 'Done.' }
      },
    })
  }
  let app = open()
  const runtime = { action: (payload) => app.action(payload), snapshot: () => app.snapshot() }
  const server = createApp({ runtime, attachments, origin, secret, push: {} })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
    attachments.close()
    app.close()
    rmSync(directory, { force: true, recursive: true })
  })
  const credentials = {}
  function send(path, payload, overrides) {
    const method = payload === undefined ? 'GET' : 'POST'
    const raw = Buffer.isBuffer(payload)
    const headers = {
      host: new URL(origin).host,
      origin,
      'content-type': raw ? 'application/octet-stream' : 'application/json',
      ...credentials,
      ...overrides,
    }
    return new Promise((resolve, reject) => {
      const req = request(
        { hostname: '127.0.0.1', port: server.address().port, method, path, headers, agent: false },
        async (res) => {
          try {
            const body = []
            for await (const chunk of res) body.push(chunk)
            const data = Buffer.concat(body)
            resolve({
              status: res.statusCode,
              headers: res.headers,
              data,
              json: res.headers['content-type']?.includes('application/json') ? JSON.parse(data) : null,
            })
          } catch (err) {
            reject(err)
          }
        },
      )
      req.on('error', reject)
      req.end(raw ? payload : JSON.stringify(payload))
    })
  }
  const login = await send('/api/login', { key: secret })
  credentials.cookie = login.headers['set-cookie'][0].split(';')[0]
  credentials['x-csrf-token'] = (await send('/api/state')).json.csrf
  return {
    root,
    prompts,
    send,
    attachments,
    upload: (name, body, headers) =>
      send(route, body, { 'x-rgos-name': encodeURIComponent(name), ...headers }),
    action: (payload) => send('/api/action', payload),
    space: (bytes) => (freeBytes = bytes),
    restart() {
      app.close()
      clock += 25 * 3600 * 1000
      app = open()
    },
  }
}

test('private uploads require the owner and CSRF, reject unsafe metadata and reserve disk space', async (t) => {
  const f = await fixture(t)
  for (const [headers, status] of [
    [{ cookie: '' }, 401],
    [{ 'x-csrf-token': 'wrong' }, 403],
    [{ origin: 'https://wrong.example' }, 403],
    [{ 'content-encoding': 'gzip' }, 400],
    [{ 'content-type': 'x'.repeat(256) }, 400],
    [{ 'x-rgos-name': '%zz' }, 400],
    [{ 'x-rgos-name': ['a', 'b'] }, 400],
  ])
    assert.equal((await f.upload('ok', png, headers)).status, status)
  for (const name of ['..', '../report', 'x\\y', 'header\r\nvalue', 'ç'.repeat(128), 'ab\u202eexe'])
    assert.equal((await f.upload(name, png)).status, 400)
  assert.equal((await f.upload('empty', Buffer.alloc(0))).status, 400)
  f.space(1024 ** 3 + 1)
  assert.equal((await f.upload('no-space', png)).status, 507)
  assert.deepEqual(readdirSync(f.root), [])
})

test('chunked uploads enforce the byte limit, reject expired sessions and clean up partial files', async (t) => {
  const f = await fixture(t)
  function requestBody(chunks, headers = {}) {
    const body = Readable.from(chunks)
    body.headers = { 'x-rgos-name': 'clip.bin', ...headers }
    body.headersDistinct = { 'x-rgos-name': ['clip.bin'] }
    body.complete = true
    return body
  }
  const chunk = Buffer.alloc(1024 * 1024)
  const upload = (body, signedIn = true) => f.attachments.upload(body, () => signedIn)
  await assert.rejects(upload(requestBody([], { 'content-length': String(25 * chunk.length + 1) })), {
    status: 413,
  })
  await assert.rejects(upload(requestBody(Array(26).fill(chunk))), { status: 413 })
  await assert.rejects(upload(requestBody([png]), false), { status: 401 })
  assert.deepEqual(readdirSync(f.root), [])
  const result = await upload(requestBody(Array(25).fill(chunk)))
  assert.equal(statSync(join(f.root, result.id)).size, 25 * chunk.length)
  assert.equal(result.size, 25 * chunk.length)
})

test('server-sniffed media supports range playback, while untrusted bytes only download', async (t) => {
  const f = await fixture(t)
  const name = 'Café #1.png'
  const uploaded = await f.upload(name, png)
  assert.equal(uploaded.status, 201)
  const id = uploaded.json.id
  assert.deepEqual(uploaded.json, { id, name, type: 'image/png', size: png.length })
  const path = route + '/' + id
  assert.equal((await f.send(path, undefined, { cookie: '' })).status, 401)
  const preview = await f.send(path)
  assert.deepEqual(preview.data, png)
  assert.equal(preview.headers['cache-control'], 'no-store')
  assert.equal(preview.headers['x-content-type-options'], 'nosniff')
  assert.match(preview.headers['content-disposition'], /^inline; filename\*=UTF-8''Caf%C3%A9%20%231.png/)
  assert.match(preview.headers['content-security-policy'], /default-src 'none'; sandbox/)
  assert.match((await f.send(path + '?download=1')).headers['content-disposition'], /^attachment;/)
  for (const [range, start, end] of [
    ['bytes=0-3', 0, 3],
    ['bytes=4-', 4, png.length - 1],
    ['bytes=-3', png.length - 3, png.length - 1],
  ]) {
    const partial = await f.send(path, undefined, { range })
    assert.equal(partial.status, 206)
    assert.equal(partial.headers['content-range'], `bytes ${start}-${end}/${png.length}`)
    assert.deepEqual(partial.data, png.subarray(start, end + 1))
  }
  assert.equal((await f.send(path, undefined, { range: 'bytes=500-' })).status, 416)
  const unsafe = await f.upload('image.png', Buffer.from('<svg onload="demo"/>'), {
    'content-type': 'image/png',
  })
  const download = await f.send(route + '/' + unsafe.json.id)
  assert.equal(download.headers['content-type'], 'application/octet-stream')
  assert.match(download.headers['content-disposition'], /^attachment;/)
  for (const [bytes, type] of [
    ['\x1a\x45\xdf\xa3...webm....A_OPUS', 'audio/webm'],
    ['\x1a\x45\xdf\xa3...webm....V_VP8', 'video/webm'],
    ['....ftypM4A ', 'audio/mp4'],
    ['....ftypisom', 'video/mp4'],
  ])
    assert.equal((await f.upload('media', Buffer.from(bytes, 'latin1'))).json.type, type)
  assert.equal(statSync(f.root).mode & 0o777, 0o700)
  const stored = join(f.root, id)
  assert.equal(statSync(stored).mode & 0o777, 0o600)
  const other = join(f.root, 'another-file')
  writeFileSync(other, png, { mode: 0o600 })
  rmSync(stored)
  symlinkSync(other, stored)
  assert.equal((await f.send(path)).status, 404)
})

test('file binding is transactional, ordered, retry-safe and private across restart', async (t) => {
  const f = await fixture(t)
  const { threadId } = (await f.action({ type: 'createBot', name: 'Test', order: ['claude'] })).json
  const files = []
  for (const name of ['logo.png', 'picture.png', 'private-title.pdf', 'unused'])
    files.push((await f.upload(name, name.endsWith('.png') ? png : Buffer.from('private-file-bytes'))).json)
  const [a, b, c, d] = files
  const send = { type: 'send', threadId, requestId: 'one', text: '', attachmentIds: [b.id, a.id] }
  for (const attachmentIds of [
    [a.id, 'unknown'],
    [a.id, a.id],
    ['1', '2', '3', '4', '5'],
  ])
    assert.equal((await f.action({ ...send, attachmentIds })).status, 400)
  assert.equal((await f.action(send)).json.status, 'done')
  assert.equal(f.prompts.length, 0)
  assert.equal((await f.action(send)).json.type, 'duplicate')
  assert.equal((await f.action({ ...send, attachmentIds: [a.id, b.id] })).status, 400)
  assert.equal((await f.action({ ...send, requestId: 'two' })).status, 400)
  const withText = { ...send, requestId: 'two', text: 'Check my typed text.', attachmentIds: [c.id] }
  assert.equal((await f.action(withText)).status, 200)
  assert.equal(f.prompts.length, 1)
  assert.match(f.prompts[0], /Check my typed text/)
  assert.doesNotMatch(f.prompts[0], /private-file-bytes|private-title|logo.png|picture.png/)
  f.restart()
  const { messages } = (await f.send('/api/state')).json
  assert.equal(messages.length, 3)
  assert.deepEqual(messages[0].attachments, [b, a])
  assert.deepEqual(messages[1].attachments, [c])
  assert.equal((await f.action(withText)).json.type, 'duplicate')
  assert.deepEqual((await f.send(route + '/' + a.id)).data, png)
  assert.equal((await f.send(route + '/' + d.id)).status, 404)
  assert.deepEqual(readdirSync(f.root).sort(), [a.id, b.id, c.id].sort())
})

test('a reply can carry a file, and the owner’s files of a chat are listed newest first', async (t) => {
  const f = await fixture(t)
  const { threadId } = (await f.action({ type: 'createBot', name: 'Test', order: ['claude'] })).json
  const first = (await f.upload('first.png', png)).json
  const second = (await f.upload('second.png', png)).json
  await f.action({ type: 'send', threadId, requestId: 'a', text: '', attachmentIds: [first.id] })
  await f.action({ type: 'send', threadId, requestId: 'b', text: 'More.', attachmentIds: [second.id] })
  const { messages } = (await f.send('/api/state')).json
  const reply = messages.find((m) => m.botId)
  const made = await f.attachments.add(reply.id, 'made.png', png)
  assert.deepEqual(made, { id: made.id, name: 'made.png', type: 'image/png', size: png.length })
  await assert.rejects(f.attachments.add(reply.id, '../x', png), { status: 400 })
  await assert.rejects(f.attachments.add(reply.id, 'big', Buffer.alloc(25 * 1024 ** 2 + 1)), { status: 413 })
  f.space(1024 ** 3)
  await assert.rejects(f.attachments.add(reply.id, 'no-space', png), { status: 507 })
  assert.deepEqual(f.attachments.list(reply.id).map((file) => ({ ...file })), [made])
  assert.deepEqual((await f.send(route + '/' + made.id)).data, png)
  // Only the owner's files, not the ones a bot sent back.
  assert.deepEqual(
    f.attachments.listFor(threadId).map((file) => [file.name, file.messageId]),
    [['second.png', messages.filter((m) => !m.botId)[1].id], ['first.png', messages[0].id]],
  )
  assert.equal(f.attachments.listFor(threadId, { limit: 1 }).length, 1)
  f.attachments.drop(reply.id)
  assert.deepEqual(f.attachments.list(reply.id), [])
  assert.equal((await f.send(route + '/' + made.id)).status, 404)
})
