// Synthetic loopback deliveries. No provider, tunnel, private key file,
// service manager or running RGOS instance is involved.
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { request } from 'node:http'
import test from 'node:test'
import { createSignedReceiver } from './composio-signed.mjs'

const now = Date.UTC(2026, 0, 15, 10, 30)
const stamp = String(now / 1000)
const id = 'msg_' + randomUUID()
const secret = 'fixture-' + randomUUID()
const envelope = {
  id: 'msg_' + randomUUID(),
  timestamp: new Date(now).toISOString(),
  type: 'composio.trigger.message',
  metadata: {
    trigger_id: 'ti_test',
    trigger_slug: 'GITHUB_COMMIT_EVENT',
    user_id: 'user-test',
    connected_account_id: 'ca_test',
    auth_config_id: 'ac_test',
    log_id: 'log_test',
  },
  data: { message: 'Private café 📦', author: 'Example' },
}
const raw = Buffer.from(JSON.stringify(envelope, null, 2) + '\n')
function sign(body = raw, timestamp = stamp, credential = secret) {
  return (
    'v1,' +
    createHmac('sha256', credential)
      .update(id + '.' + timestamp + '.')
      .update(body)
      .digest('base64')
  )
}

async function setup(t, extra = {}) {
  const calls = []
  const server = createSignedReceiver({
    secret,
    now: () => now,
    deliver: async (payload) => {
      calls.push(payload)
      return 202
    },
    ...extra,
  })
  assert.equal(server.listening, false)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const url = 'http://127.0.0.1:' + server.address().port
  function send({
    body = raw,
    timestamp = stamp,
    signature = sign(body, timestamp),
    path = '/composio/events',
    method = 'POST',
    headers = {},
    chunked = false,
  } = {}) {
    return new Promise((resolve, reject) => {
      const req = request(
        url + path,
        {
          method,
          agent: false,
          headers: {
            'content-type': 'application/json',
            'webhook-id': id,
            'webhook-signature': signature,
            'webhook-timestamp': timestamp,
            ...headers,
          },
        },
        async (res) => {
          try {
            assert.equal(res.headers['cache-control'], 'no-store')
            assert.equal(res.headers['access-control-allow-origin'], undefined)
            assert.equal(res.headers['set-cookie'], undefined)
            const parts = []
            for await (const b of res) parts.push(b)
            assert.deepEqual(JSON.parse(Buffer.concat(parts)), { ok: [200, 202].includes(res.statusCode) })
            resolve(res.statusCode)
          } catch (error) {
            reject(error)
          }
        },
      )
      req.on('error', reject)
      if (method !== 'POST') return req.end()
      if (chunked) {
        req.write(body.slice(0, 2))
        req.end(body.slice(2))
      } else req.end(body)
    })
  }
  return { send, calls }
}

test('signed raw UTF-8 reaches the router unchanged with one or more v1 candidates', async (t) => {
  const { send, calls } = await setup(t)
  assert.equal(await send({ headers: { 'content-type': 'application/json; charset=UTF-8' } }), 202)
  assert.equal(
    await send({ signature: sign(raw, stamp, 'older-credential') + ' ' + sign(), chunked: true }),
    202,
  )
  assert.deepEqual(calls, [envelope, envelope])
  assert.equal(await send({ body: JSON.stringify(envelope), signature: sign() }), 401)
  assert.equal(await send({ headers: { 'webhook-id': 'another-id' } }), 401)
  for (const signature of ['', sign(raw, stamp, 'known-wrong'), 'v2,' + sign().slice(3), sign() + ',extra']) {
    assert.equal(await send({ signature }), 401)
  }
  assert.equal(calls.length, 2)
})

test('duplicate signature headers, browser credentials, queries and alternate methods are refused', async (t) => {
  const { send, calls } = await setup(t)
  for (const [name, value] of [
    ['webhook-signature', sign()],
    ['webhook-id', id],
    ['webhook-timestamp', stamp],
  ]) {
    for (const header of ['', [value, value]]) assert.equal(await send({ headers: { [name]: header } }), 401)
  }
  for (const headers of [
    { origin: 'https://sample.invalid' },
    { cookie: 'browser' },
    { authorization: 'Bearer token' },
    { 'sec-fetch-site': 'cross-site' },
    { 'sec-fetch-mode': 'navigate' },
    { referer: 'https://sample.invalid' },
  ])
    assert.equal(await send({ headers }), 403)
  for (const path of ['/', '/api/action', '/composio/events?extra=1', '/composio/events/']) {
    assert.equal(await send({ path }), 404)
  }
  for (const method of ['GET', 'OPTIONS', 'PUT']) assert.equal(await send({ method }), 405)
  for (const headers of [
    { 'content-type': 'text/plain' },
    { 'content-type': ['application/json', 'application/json'] },
    { 'content-encoding': 'gzip' },
  ])
    assert.equal(await send({ headers }), 415)
  assert.equal(calls.length, 0)
})

test('timestamps are decimal Unix seconds within five minutes in either direction', async (t) => {
  const { send, calls } = await setup(t)
  for (const delta of [-300, 300]) assert.equal(await send({ timestamp: String(Number(stamp) + delta) }), 202)
  for (const timestamp of [
    String(Number(stamp) - 301),
    String(Number(stamp) + 301),
    String(now),
    stamp + 's',
    '0' + stamp,
    stamp + '.0',
  ])
    assert.equal(await send({ timestamp }), 401)
  assert.equal(calls.length, 2)
})

test('authentication precedes JSON parsing and only v3 trigger objects reach the router', async (t) => {
  const { send, calls } = await setup(t)
  for (const body of ['{broken', 'null', '[]', Buffer.from([123, 34, 255, 34, 58, 49, 125])]) {
    assert.equal(await send({ body, signature: sign() }), 401)
    assert.equal(await send({ body }), 400)
  }
  for (const change of [
    { id: null },
    { metadata: [] },
    { data: null },
    { timestamp: 'no time' },
    { type: null },
  ]) {
    assert.equal(await send({ body: JSON.stringify({ ...envelope, ...change }) }), 400)
  }
  assert.equal(
    await send({ body: JSON.stringify({ ...envelope, type: 'composio.connected_account.expired' }) }),
    200,
  )
  assert.equal(calls.length, 0)
})

test('the 512 KiB ceiling includes original UTF-8 bytes for fixed and streamed bodies', async (t) => {
  const { send, calls } = await setup(t)
  const body = Buffer.concat([raw, Buffer.alloc(512 * 1024 - raw.length, 32)])
  for (const chunked of [false, true]) {
    assert.equal(await send({ body, chunked }), 202)
    assert.equal(await send({ body: Buffer.concat([body, Buffer.from(' ')]), chunked }), 413)
  }
  assert.deepEqual(calls, [envelope, envelope])
})

test('only approved numeric statuses are returned and no exceptions or metadata are exposed', async (t) => {
  let result
  const { send } = await setup(t, {
    deliver: async () => {
      if (result === null) throw Error(secret)
      return result
    },
  })
  for (const status of [200, 202, 400, 409, 429, 503, 201, -1, null, { status: 202, secret }]) {
    result = status
    assert.equal(await send(), [200, 202, 400, 409, 429, 503].includes(status) ? status : 503)
  }
  for (const invalid of [undefined, '', '  ', {}])
    assert.throws(() => createSignedReceiver({ secret: invalid, deliver: () => 202 }), /credential/)
})

test(
  'delivery concurrency is bounded and a late callback cannot change a timeout response',
  { timeout: 10000 },
  async (t) => {
    t.mock.timers.enable({ apis: ['setTimeout'] })
    const start = Promise.withResolvers()
    const finish = Promise.withResolvers()
    let count = 0
    const { send } = await setup(t, {
      deliver: async () => {
        if (++count === 8) start.resolve()
        await finish.promise
        return 202
      },
    })
    const first = Promise.all(Array.from({ length: 8 }, () => send()))
    try {
      await start.promise
      assert.equal(await send(), 429)
      t.mock.timers.tick(2801)
      assert.deepEqual(await first, Array(8).fill(503))
      assert.equal(await send(), 429)
    } finally {
      finish.resolve()
    }
    assert.equal(await send(), 202)
    assert.equal(count, 9)
  },
)
