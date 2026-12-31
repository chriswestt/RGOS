import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { request } from 'node:http'
import test from 'node:test'
import { createApp } from './http.mjs'
import { createPush } from './push.mjs'
import { createRuntime } from './runtime.mjs'

test('an authenticated owner can test only a registered device and a real direct thread', async (t) => {
  const notices = []
  const push = createPush({
    path: ':memory:',
    contact: 'mailto:alerts@example.invalid',
    send: async ({ endpoint }, data) => notices.push({ endpoint, ...JSON.parse(data) }),
  })
  let probes = 0
  const runtime = createRuntime({
    path: ':memory:',
    memoryOptions: { env: {} },
    availability: async () => {
      probes++
      return {}
    },
    runWithFallback: async () => assert.fail('A device check cannot start a model'),
  })
  const origin = 'https://rgos.test'
  const secret = randomBytes(32).toString('hex')
  const server = createApp({ runtime, push, origin, secret })
  t.after(() => {
    server.close()
    server.closeAllConnections()
    runtime.close()
    push.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const path = '/api/v1/notifications/push/check'
  const send = (body, headers = {}, url = path) =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port: server.address().port,
          method: body ? 'POST' : 'GET',
          path: url,
          agent: false,
          headers: { host: 'rgos.test', origin, 'content-type': 'application/json', ...headers },
        },
        async (res) => {
          try {
            const chunks = []
            for await (const chunk of res) chunks.push(chunk)
            resolve({
              status: res.statusCode,
              data: JSON.parse(Buffer.concat(chunks).toString('utf8')),
              headers: res.headers,
            })
          } catch (error) {
            reject(error)
          }
        },
      )
      req.on('error', reject)
      req.end(body ? JSON.stringify(body) : undefined)
    })
  const owner = async () => {
    const res = await send({ key: secret }, {}, '/api/login')
    assert.equal(res.status, 200)
    const cookie = res.headers['set-cookie'][0].split(';')[0]
    const csrf = await send(undefined, { cookie }, '/api/v1/auth/csrf')
    return { cookie, 'x-csrf-token': csrf.data.csrf_token }
  }
  const headers = await owner()
  const other = await owner()
  const a = await runtime.action({ type: 'createBot', name: 'Editor', order: ['claude'] })
  const b = await runtime.action({ type: 'createBot', name: 'Writer', order: ['claude'] })
  const group = await runtime.action({
    type: 'createGroup',
    title: 'Private group',
    botIds: [a.botId, b.botId],
  })
  const endpoint = 'https://web.push.apple.com/fixture-web'
  const auth = randomBytes(16).toString('base64url')
  const registered = await send(
    {
      endpoint,
      auth,
      p256dh: Buffer.concat([Buffer.from([4]), randomBytes(64)]).toString('base64url'),
    },
    headers,
    '/api/v1/notifications/push/subscribe',
  )
  assert.equal(registered.status, 200)
  const { revision } = push.configure(endpoint, { ...push.preferences(endpoint), names: true })
  const body = { endpoint, revision, auth, threadId: a.threadId }
  assert.equal((await send(body)).status, 401)
  assert.equal((await send(body, { cookie: headers.cookie })).status, 403)
  assert.equal((await send(body, { ...headers, origin: 'https://other.test' })).status, 403)
  assert.equal((await send(body, { ...headers, cookie: other.cookie })).status, 403)
  assert.equal((await send(body, headers, path + '?probe=true')).status, 403)
  for (const patch of [
    { threadId: group.threadId },
    { threadId: 'missing' },
    { threadId: a.botId },
    { auth: undefined },
    { revision: null },
    { label: 'Spoofed' },
    { title: 'Injected' },
    { messageId: 'not-a-message' },
  ])
    assert.equal((await send({ ...body, ...patch }, headers)).status, 403)
  const wrong = await send({ ...body, auth: randomBytes(16).toString('base64url') }, headers)
  assert.deepEqual(wrong.data, { status: 'changed' })
  assert.equal(notices.length, 0)
  const result = await send(body, headers)
  assert.equal(result.status, 200)
  assert.deepEqual(result.data, { status: 'accepted' })
  assert.equal(notices.length, 1)
  assert.equal(notices[0].endpoint, endpoint)
  assert.equal(notices[0].title, 'RGOS · Editor')
  assert.deepEqual(notices[0].data, { notification_id: a.threadId })
  assert.equal((await send({}, headers, '/api/logout')).status, 200)
  assert.equal((await send(body, headers)).status, 401)
  assert.equal(notices.length, 1)
  assert.equal(probes, 0)
})
