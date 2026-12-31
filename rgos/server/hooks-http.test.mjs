// Each listener and credential is local to this test. No outside sender,
// real account, app store or model is involved.
import assert from 'node:assert/strict'
import { randomBytes, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createApp } from './http.mjs'
import { createHookReceiver } from './hooks-http.mjs'
import { createRuntime } from './runtime.mjs'
import { openStorage } from './storage.mjs'

const id = randomUUID()
const other = randomUUID()
const path = '/api/hooks/' + id
const owner = '/api/routines/key'
const secret = randomBytes(32).toString('hex')
const key = 'rgwh_' + randomBytes(32).toString('base64url')
const authorization = 'Bearer ' + key
const event = { id: 'example-1', event: 'order.created', text: 'Private order data' }
const issue = { id, revision: 1, confirmed: true }
const hosted = { origin: 'https://private.invalid', secret }

async function app(t, options = {}) {
  const sent = [],
    issued = []
  const runtime = {
    snapshot: () => ({}),
    checkWebhook: (target, supplied) => [id, other].includes(target) && supplied === key,
    deliverWebhook(target, supplied, data) {
      sent.push({ target, supplied, data })
      return { status: 202, internal: secret }
    },
    issueWebhook(data) {
      issued.push(data)
      return { key, revision: 2, internal: secret }
    },
  }
  const server = createApp({ runtime, push: { hasDevices: () => false }, ...options })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const port = server.address().port
  const origin = options.origin || 'http://127.0.0.1:' + port
  function send(where = path, { body = event, headers, method = 'POST', stream = false } = {}) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          method,
          path: where,
          agent: false,
          headers: { host: new URL(origin).host, 'content-type': 'application/json', ...headers },
        },
        async (res) => {
          try {
            const chunks = []
            for await (const b of res) chunks.push(b)
            const json = JSON.parse(Buffer.concat(chunks))
            assert.equal(res.headers['cache-control'], 'no-store')
            assert.equal(res.headers['access-control-allow-origin'], undefined)
            resolve({ status: res.statusCode, json, cookie: res.headers['set-cookie']?.[0].split(';')[0] })
          } catch (e) {
            reject(e)
          }
        },
      )
      req.on('error', reject)
      if (method === 'GET' || method === 'OPTIONS') return req.end()
      const raw = typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body)
      if (stream) {
        req.write(raw.slice(0, 2))
        req.end(raw.slice(2))
      } else req.end(raw)
    })
  }
  const hook = (headers = {}, body = event, stream = false) =>
    send(path, { headers: { authorization, ...headers }, body, stream })
  async function login() {
    let cookie
    if (options.origin) {
      const where = options.pairing ? '/api/pair' : '/api/login'
      const body = options.pairing ? { action: 'poll', ticket: 'local' } : { key: secret }
      const result = await send(where, { body, headers: { origin } })
      assert.equal(result.status, 200)
      cookie = result.cookie
    }
    const headers = { origin, ...(cookie && { cookie }) }
    const { json } = await send('/api/state', { method: 'GET', headers })
    return { ...headers, 'x-csrf-token': json.csrf }
  }
  return { server, runtime: options.runtime ?? runtime, origin, send, hook, login, sent, issued }
}

test('machine deliveries use only the exact routine bearer and a minimal status receipt', async (t) => {
  for (const options of [{}, hosted]) {
    const f = await app(t, options)
    assert.deepEqual(await f.hook({ 'content-type': 'application/json; charset=utf-8' }), {
      status: 202,
      json: { ok: true },
      cookie: undefined,
    })
    assert.deepEqual(f.sent, [{ target: id, supplied: key, data: event }])
    if (!options.origin) {
      const r = await fetch(f.origin + path, {
        method: 'POST',
        headers: { authorization, 'content-type': 'application/json' },
        body: JSON.stringify(event),
      })
      assert.equal(r.status, 202)
      assert.deepEqual(await r.json(), { ok: true })
    }
    for (const status of [200, 202, 400, 401, 409, 429, 503, 999]) {
      f.runtime.deliverWebhook = async () => ({ status, key, secret, event })
      assert.deepEqual(await f.hook(), {
        status: status === 999 ? 503 : status,
        json: { ok: status === 200 || status === 202 },
        cookie: undefined,
      })
    }
    f.runtime.deliverWebhook = () => {
      throw Object.assign(Error(key), { expose: true, code: 'low_storage' })
    }
    assert.deepEqual((await f.hook()).json, { ok: false })
    assert.equal((await f.hook()).status, 503)
  }
})

test('browser, wrong-host, malformed and duplicate requests cannot use the machine route', async (t) => {
  const f = await app(t)
  for (const headers of [
    { origin: f.origin },
    { cookie: 'session=1' },
    { referer: f.origin },
    { host: 'unrelated.invalid' },
    { 'sec-fetch-mode': 'navigate' },
    { 'sec-fetch-mode': 'cors', 'sec-fetch-site': 'same-origin' },
    { 'sec-fetch-dest': 'empty' },
    { 'x-csrf-token': 'old' },
  ])
    assert.equal((await f.hook(headers)).status, 403)
  for (const where of [
    path + '?key=bad',
    path + '/',
    path + '#bad',
    path + '/../' + id,
    path.slice(0, -1) + 'A',
    '/api/hooks/other',
    owner,
    '/api/action',
    '/api/login',
  ]) {
    assert.equal((await f.send(where, { headers: { authorization } })).status, 403)
  }
  for (const method of ['GET', 'OPTIONS', 'PUT']) {
    assert.equal((await f.send(path, { method, headers: { authorization } })).status, 403)
  }
  assert.equal((await f.send()).status, 401)
  for (const value of [
    [authorization, authorization],
    key,
    'Bearer ' + secret,
    'Bearer  ' + key,
    authorization + 'x',
  ])
    assert.equal((await f.hook({ authorization: value })).status, 401)
  assert.equal((await f.send('/api/hooks/' + randomUUID(), { headers: { authorization } })).status, 401)
  assert.equal(f.sent.length, 0)
})

test('only bounded UTF-8 JSON objects reach the worker, including transfer without content length', async (t) => {
  const f = await app(t)
  for (const headers of [
    { 'content-type': 'text/plain' },
    { 'content-type': ['application/json', 'application/json'] },
    { 'content-type': 'application/json; charset=iso-8859-1' },
    { 'content-encoding': 'gzip' },
  ])
    assert.equal((await f.hook(headers)).status, 415)
  for (const body of ['bad', 'null', '[]', Buffer.from([123, 34, 255, 34, 58, 49, 125])])
    assert.equal((await f.hook({}, body)).status, 400)
  const raw = JSON.stringify(event).padEnd(32768)
  for (const stream of [true, false]) {
    assert.equal((await f.hook({}, raw + ' ', stream)).status, 413)
    assert.equal((await f.hook({ authorization: 'invalid' }, raw + ' ', stream)).status, 401)
  }
  assert.equal(f.sent.length, 0)
  assert.equal((await f.hook({}, raw, true)).status, 202)
  assert.deepEqual(f.sent[0].data, event)
})

test(
  'failed checks and in-flight limits stay scoped to the correct routine and listener',
  { timeout: 5000 },
  async (t) => {
    const f = await app(t)
    for (let i = 0; i < 24; i++) assert.equal((await f.hook({ authorization: 'invalid' })).status, 401)
    assert.equal((await f.hook()).status, 429)
    assert.equal((await f.send('/api/hooks/' + other, { headers: { authorization } })).status, 202)
    const headers = await f.login()
    assert.equal((await f.send(owner, { headers, body: issue })).status, 200)
    const fresh = await app(t)
    const started = Promise.withResolvers(),
      release = Promise.withResolvers()
    let count = 0
    fresh.runtime.deliverWebhook = async (target) => {
      if (target === id) {
        if (++count === 4) started.resolve()
        await release.promise
      }
      return { status: 202 }
    }
    const slots = Promise.all(Array.from({ length: 4 }, () => fresh.hook()))
    try {
      await started.promise
      assert.equal((await fresh.hook()).status, 429)
      assert.equal((await fresh.send('/api/hooks/' + other, { headers: { authorization } })).status, 202)
    } finally {
      release.resolve()
    }
    assert((await slots).every((r) => r.status === 202))
    assert.equal((await fresh.hook()).status, 202)
  },
)

test('incomplete delivery times out before dispatch and releases its slot', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const receive = createHookReceiver({
    checkWebhook: () => true,
    deliverWebhook: () => assert.fail('unreachable'),
  })
  const req = Object.assign(new Readable({ read() {} }), {
    socket: { remoteAddress: '127.0.0.1' },
    method: 'POST',
    url: path,
    headers: {},
    headersDistinct: { authorization: [authorization], 'content-type': ['application/json'] },
  })
  const result = receive(req)
  assert(!req.destroyed)
  t.mock.timers.tick(10001)
  assert(req.destroyed)
  assert.equal(await result, 400)
})

test('paired listeners refuse both routes even with a live session', async (t) => {
  const f = await app(t, { ...hosted, pairing: { paired: () => true, poll: () => true } })
  assert.equal((await f.hook()).status, 403)
  const headers = await f.login()
  assert.equal((await f.send(owner, { headers, body: issue })).status, 403)
  assert.deepEqual([f.sent.length, f.issued.length], [0, 0])
})

test('one-time key issuance needs an owner session, CSRF, an exact request and explicit confirmation', async (t) => {
  for (const options of [{}, hosted]) {
    const f = await app(t, options)
    const headers = await f.login()
    if (options.origin)
      assert.equal((await f.send(owner, { headers: { origin: f.origin }, body: issue })).status, 401)
    assert.equal(
      (await f.send(owner, { headers: { ...headers, 'x-csrf-token': 'invalid' }, body: issue })).status,
      403,
    )
    assert.equal((await f.send(owner + '?a=1', { headers, body: issue })).status, 403)
    assert.equal((await f.send(owner, { headers: { ...headers, authorization }, body: issue })).status, 403)
    for (const extra of [
      { confirmed: false },
      { id: [id] },
      { revision: 1.5 },
      { revision: 0 },
      { unknown: true },
    ]) {
      assert.equal((await f.send(owner, { headers, body: { ...issue, ...extra } })).status, 400)
    }
    assert.equal(f.issued.length, 0)
    const result = await f.send(owner, { headers, body: issue })
    assert.deepEqual(result, { status: 200, json: { key, revision: 2 }, cookie: undefined })
    assert.deepEqual(f.issued, [issue])
    f.runtime.issueWebhook = () => {
      throw Object.assign(Error(secret), { expose: true })
    }
    const denied = await f.send(owner, { headers, body: issue })
    assert.equal(denied.status, 400)
    assert(!JSON.stringify(denied).includes(secret))
    f.runtime.issueWebhook = () => ({ key: secret, revision: 2 })
    assert.equal((await f.send(owner, { headers, body: issue })).status, 503)
  }
})

test(
  'signing out while a key is being issued withholds the pending response',
  { timeout: 5000 },
  async (t) => {
    const f = await app(t, hosted)
    const headers = await f.login()
    const started = Promise.withResolvers(),
      release = Promise.withResolvers()
    f.runtime.issueWebhook = async () => {
      started.resolve()
      await release.promise
      return { key, revision: 2 }
    }
    const pending = f.send(owner, { headers, body: issue })
    await started.promise
    try {
      assert.equal((await f.send('/api/logout', { headers, body: {} })).status, 200)
    } finally {
      release.resolve()
    }
    const response = await pending
    assert.equal(response.status, 401)
    assert(!JSON.stringify(response).includes(key))
  },
)

test(
  'a revoked key cannot finish a pending request and low space never consumes the event',
  { timeout: 10000 },
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'rgos-hook-worker-'))
    let critical = false
    const storage = openStorage({ directory, statfs: () => ({ bsize: 1024 ** 3, bavail: critical ? 0 : 8 }) })
    const calls = []
    const runtime = createRuntime({
      path: join(directory, 'chat.sqlite'),
      memoryOptions: { env: {} },
      availability: async () => ({}),
      runWithFallback: async ([provider], prompt) => {
        calls.push(prompt)
        return { provider, text: 'Sample order received.' }
      },
    })
    t.after(() => {
      runtime.close()
      storage.close()
      rmSync(directory, { recursive: true, force: true })
    })
    const f = await app(t, { runtime: storage.protect(runtime) })
    const headers = await f.login()
    const action = async (body) => (await f.send('/api/action', { headers, body })).json
    const { threadId } = await action({ type: 'createBot', name: 'Reader', order: ['claude'] })
    const created = await action({
      type: 'saveWebhook',
      models: ['claude'],
      event: event.event,
      title: 'New order',
      prompt: 'Summarize this order.',
      threadId,
      requestId: id,
      confirmed: true,
    })
    assert.equal(created.id, id)
    const first = await f.send(owner, { headers, body: issue })
    assert.equal(first.status, 200)
    const started = once(f.server, 'request')
    const stream = request(f.origin + path, {
      method: 'POST',
      headers: { authorization: 'Bearer ' + first.json.key, 'content-type': 'application/json' },
    })
    const response = once(stream, 'response')
    const raw = JSON.stringify(event)
    stream.write(raw.slice(0, 4))
    await started
    const second = await f.send(owner, { headers, body: { ...issue, revision: first.json.revision } })
    assert.equal(second.status, 200)
    assert(first.json.key !== second.json.key)
    stream.end(raw.slice(4))
    const [expired] = await response
    expired.resume()
    assert.equal(expired.statusCode, 401)
    const deliver = async () => (await f.hook({ authorization: 'Bearer ' + second.json.key })).status
    critical = true
    assert.equal(await deliver(), 503)
    assert.equal(calls.length, 0)
    critical = false
    assert.deepEqual((await Promise.all([deliver(), deliver()])).sort(), [200, 202])
    assert.equal(calls.length, 1)
    const state = await f.send('/api/state', { method: 'GET', headers })
    assert.equal(state.json.routines[0].history.length, 1)
    for (const token of [first.json.key, second.json.key]) {
      assert(!JSON.stringify(state).includes(token))
      assert(!calls[0].includes(token))
    }
  },
)
