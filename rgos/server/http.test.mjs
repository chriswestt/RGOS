import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from './http.mjs'
import { createRuntime } from './runtime.mjs'

const remote = { origin: 'https://rgos.test', secret: 'owner-key-for-a-loopback-only-test' }
const pushPath = '/api/v1/notifications/push/'
const sensitive = 'Do-not-expose-this-value'

async function setup(t, options = {}, marker) {
  const dist = mkdtempSync(join(tmpdir(), 'rgos-http-test-'))
  writeFileSync(join(dist, 'index.html'), '<title>RGOS</title>')
  writeFileSync(join(dist, 'manifest.webmanifest'), '{"name":"RGOS"}')
  if (marker !== undefined) writeFileSync(join(dist, 'rgos-build.txt'), marker)
  writeFileSync(join(dist, 'sw.js'), '// worker')
  writeFileSync(join(dist, 'private.sqlite'), sensitive)
  const changes = new Set()
  const server = createApp({
    dist,
    push: { publicKey: null },
    runtime: { snapshot: async () => ({ bots: [] }) },
    subscribe(fn) {
      changes.add(fn)
      return () => changes.delete(fn)
    },
    ...options,
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
    rmSync(dist, { force: true, recursive: true })
  })
  const port = server.address().port
  const origin = options.origin || 'http://127.0.0.1:' + port
  const host = new URL(origin).host

  function send(path, { body, headers = {}, method = body === undefined ? 'GET' : 'POST' } = {}) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          method,
          path,
          agent: false,
          headers: {
            host,
            ...(method === 'POST' ? { origin, 'content-type': 'application/json' } : {}),
            ...headers,
          },
        },
        async (res) => {
          try {
            const chunks = []
            for await (const chunk of res) chunks.push(chunk)
            const data = Buffer.concat(chunks)
            const text = data.toString('utf8')
            const json = res.headers['content-type']?.startsWith('application/json')
              ? JSON.parse(text)
              : undefined
            resolve({ status: res.statusCode, headers: res.headers, data, text, json })
          } catch (err) {
            reject(err)
          }
        },
      )
      req.on('error', reject)
      req.end(typeof body === 'string' || Buffer.isBuffer(body) ? body : JSON.stringify(body))
    })
  }

  async function login() {
    const res = await send('/api/login', { body: { key: remote.secret } })
    assert.equal(res.status, 200)
    const cookie = res.headers['set-cookie'][0]
    assert.match(
      cookie,
      /^__Host-rgos=[a-f0-9]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=604800$/,
    )
    return { cookie: cookie.split(';')[0] }
  }
  return { send, login, changes, port, host, server, dist }
}

test('local launcher sees the worker build at startup even if the client is rebuilt later', async (t) => {
  const build = 'a4'.repeat(32)
  const { send, dist } = await setup(t, {}, build + '\n')
  writeFileSync(join(dist, 'rgos-build.txt'), 'b'.repeat(64))
  assert.equal((await send('/manifest.webmanifest')).headers['x-rgos-build'], build)
  assert.equal((await send('/')).headers['x-rgos-build'], undefined)
  assert.equal((await send('/rgos-build.txt')).status, 404)
  for (const [options, marker] of [
    [remote, build],
    [{}, undefined],
    [{}, 'bad\nheader'],
  ]) {
    const other = await setup(t, options, marker)
    const manifest = await other.send('/manifest.webmanifest')
    assert.equal(manifest.status, 200)
    assert.equal(manifest.headers['x-rgos-build'], undefined)
  }
})

test('incomplete or invalid remote settings fail closed without echoing configuration', () => {
  for (const options of [
    { secret: remote.secret },
    { origin: remote.origin },
    { ...remote, secret: ' '.repeat(32) },
    { ...remote, secret: 'short' },
    { ...remote, origin: 'http://rgos.test' },
    { ...remote, origin: 'https://' + sensitive + '@rgos.test' },
    { ...remote, origin: 'https://rgos.test/path' },
    { ...remote, origin: 'https://[' + sensitive },
  ]) {
    assert.throws(
      () => createApp(options),
      (err) => err.message.includes('HTTPS') && !String(err).includes(sensitive),
    )
  }
})

test('app shell and push deep links are public, while private files and cross-origin API access are blocked', async (t) => {
  const { send } = await setup(t)
  for (const path of ['/', '/n/chat-123', '/index.html']) {
    const res = await send(path)
    assert.equal(res.text, '<title>RGOS</title>')
    assert.match(res.headers['content-security-policy'], /frame-ancestors 'none'/)
  }
  assert.equal((await send('/sw.js')).headers['content-type'], 'text/javascript')
  for (const path of [
    '/private.sqlite',
    '/../private.sqlite',
    '/assets/%2e%2e%2fprivate.sqlite',
    '/missing.js',
  ]) {
    const res = await send(path)
    assert.equal(res.status, 404)
    assert.ok(!res.text.includes(sensitive))
  }
  for (const headers of [
    { host: 'rebound.test' },
    { origin: 'null' },
    { origin: 'https://elsewhere.test' },
    { 'sec-fetch-site': 'cross-site', 'sec-fetch-mode': 'navigate' },
    { 'sec-fetch-site': 'same-site' },
  ]) {
    assert.equal((await send('/api/state', { headers })).status, 403)
  }
  assert.equal((await send('//elsewhere.test/api/state')).status, 403)
  assert.equal((await send('/api/state', { method: 'PUT' })).status, 403)
  const { json } = await send('/api/state')
  assert.equal(json.remote, false)
  assert.equal(json.publicKey, null)
  assert.deepEqual((await send('/api/computer')).json, { configured: false, state: 'unconfigured' })
  assert.equal((await send('/api/computer/screen')).status, 503)
})

test('owner cookie and session-specific CSRF guard private routes, mutations and logout', async (t) => {
  const { send, login } = await setup(t, remote)
  assert.equal((await send('/')).status, 200)
  for (const path of [
    '/api/state',
    '/api/computer',
    '/api/computer/screen',
    '/api/events',
    '/api/v1/auth/csrf',
    pushPath + 'vapid-public-key',
  ])
    assert.equal((await send(path)).status, 401)
  for (const key of ['wrong', null, {}, remote.secret.replace('k', 'x')]) {
    const res = await send('/api/login', { body: { key } })
    assert.equal(res.status, 403)
    assert.equal(res.headers['set-cookie'], undefined)
  }
  const body = { key: remote.secret }
  for (const headers of [{ origin: '' }, { host: '127.0.0.1' }, { origin: 'https://evil.test' }])
    assert.equal((await send('/api/login', { body, headers })).status, 403)
  const headers = await login()
  const other = await login()
  const state = await send('/api/state', { headers })
  assert.equal(state.json.remote, true)
  assert.ok(!state.text.includes(remote.secret))
  assert.equal(state.headers['cache-control'], 'no-store')
  const { csrf } = state.json
  assert.equal((await send('/api/v1/auth/csrf', { headers })).json.csrf_token, csrf)
  for (const bad of [
    headers,
    { ...other, 'x-csrf-token': csrf },
    { ...headers, 'x-csrf-token': csrf, origin: '' },
  ])
    assert.equal((await send('/api/logout', { body: {}, headers: bad })).status, 403)
  const out = await send('/api/logout', { body: {}, headers: { ...headers, 'x-csrf-token': csrf } })
  assert.match(out.headers['set-cookie'][0], /Max-Age=0/)
  assert.equal((await send('/api/state', { headers })).status, 401)
  assert.equal((await send('/api/state', { headers: other })).status, 200)
})

test('a state cursor never grants access before login or after sign-out during an in-flight read', async (t) => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const runtime = {
    async snapshot(since) {
      started.resolve(since)
      await release.promise
      return { messages: [{ text: sensitive }], delta: true }
    },
  }
  const { send, login } = await setup(t, { ...remote, runtime })
  const path = '/api/state?since=opaque'
  assert.equal((await send(path)).status, 401)
  const headers = await login()
  const { csrf_token } = (await send('/api/v1/auth/csrf', { headers })).json
  const pending = send(path, { headers })
  assert.equal(await started.promise, 'opaque')
  const out = await send('/api/logout', { body: {}, headers: { ...headers, 'x-csrf-token': csrf_token } })
  release.resolve()
  assert.equal(out.status, 200)
  const response = await pending
  assert.equal(response.status, 401)
  assert.ok(!response.text.includes(sensitive))
})

test('only a local app-owned worker advertises Mac alerts, with no browser enable route', async (t) => {
  const standalone = await setup(t)
  const local = await setup(t, { macAlerts: true })
  const hosted = await setup(t, { ...remote, macAlerts: true })
  const headers = await hosted.login()
  for (const path of ['/api/state', '/api/state?since=recent']) {
    assert.equal((await standalone.send(path)).json.macAlerts, undefined)
    assert.equal((await local.send(path)).json.macAlerts, true)
    assert.equal((await hosted.send(path, { headers })).json.macAlerts, undefined)
  }
  const csrf = (await local.send('/api/state')).json.csrf
  const response = await local.send('/api/mac-alerts', {
    headers: { 'x-csrf-token': csrf },
    body: { action: 'enable' },
  })
  assert.equal(response.status, 404)
})

// Real private routes, review tokens and SQLite receipts. Substitute only
// provider boundaries so no Gmail or subscription requests can leave the test.
async function draftFixture(t, options = {}) {
  const finished = Promise.withResolvers()
  const runtime = createRuntime({
    path: ':memory:',
    availability: async () => ({}),
    memoryOptions: { env: {} },
    runWithFallback: async () => ({ provider: 'chatgpt', text: 'Fixture answer' }),
    onChange: (event) => {
      if (event.type === 'run' && event.status === 'done') finished.resolve()
    },
  })
  t.after(() => runtime.close())
  const { threadId } = await runtime.action({ type: 'createBot', name: 'Editor', order: ['chatgpt'] })
  await runtime.action({ type: 'send', threadId, requestId: 'test', text: 'Draft this' })
  await finished.promise
  const messageId = (await runtime.snapshot()).messages.at(-1).id
  const calls = []
  const integrations = {
    configured: true,
    async mailbox() {
      calls.push('mailbox')
      await options.prepare?.()
      return {
        address: 'owner@example.org',
        async save(_raw, authorize) {
          await options.verify?.()
          authorize()
          calls.push('write')
          return true
        },
      }
    },
  }
  const { send, login } = await setup(t, {
    ...remote,
    runtime,
    integrations,
    pairing: options.pairing,
    push: { publicKey: null, hasDevices: () => false },
  })
  async function session(headers) {
    const auth = headers ?? (await login())
    const csrf = (await send('/api/state', { headers: auth })).json.csrf
    return { ...auth, 'x-csrf-token': csrf }
  }
  const path = '/api/gmail-draft'
  const post = (headers, fields) => send(path, { headers, body: { messageId, ...fields } })
  const prepare = (headers) =>
    post(headers, { action: 'prepare', to: '', subject: 'Reviewed text', body: sensitive })
  const approve = (headers, token) => post(headers, { action: 'approve', approved: true, token })
  return { calls, path, send, session, post, prepare, approve }
}

test('Gmail draft creation requires the reviewing session and CSRF, and leaks no review text in state', async (t) => {
  const { send, path, calls, session, post, prepare, approve } = await draftFixture(t)
  const owner = await session()
  const other = await session()
  assert.equal((await prepare({})).status, 401)
  assert.equal((await send(path, { headers: owner })).status, 403)
  assert.equal((await prepare({ cookie: owner.cookie })).status, 403)
  assert.equal((await prepare({ ...owner, cookie: other.cookie })).status, 403)
  assert.equal((await prepare({ ...owner, origin: 'https://elsewhere.test' })).status, 403)
  assert.equal((await post(owner, { action: 'send' })).status, 400)
  assert.equal((await post(owner, { action: 'status' })).json.status, 'ready')
  assert.deepEqual(calls, [])
  const review = await prepare(owner)
  assert.equal(review.headers['cache-control'], 'no-store')
  assert.equal(review.json.status, 'review')
  assert.equal(review.json.body, sensitive)
  const { token } = review.json
  assert.equal((await approve({}, token)).status, 401)
  assert.equal((await approve({ cookie: owner.cookie }, token)).status, 403)
  assert.equal((await approve(other, token)).status, 400)
  assert.deepEqual(calls, ['mailbox'])
  assert.equal((await approve(owner, token)).json.status, 'saved')
  assert.equal((await post(other, { action: 'status' })).json.status, 'saved')
  const state = await send('/api/state', { headers: other })
  assert.equal(state.json.messages.at(-1).draftState, 'saved')
  for (const privateValue of [sensitive, 'owner@example.org', 'Reviewed text', token])
    assert.ok(!state.text.includes(privateValue))
  assert.deepEqual(calls, ['mailbox', 'write'])
})

test('Gmail mailbox diagnostics stay private and sign-out during review returns no address or content', async (t) => {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let failing = true
  const { send, session, prepare, calls } = await draftFixture(t, {
    prepare() {
      if (failing) throw Error(sensitive)
      started.resolve()
      return release.promise
    },
  })
  const headers = await session()
  const failed = await prepare(headers)
  assert.equal(failed.status, 400)
  assert.ok(!failed.text.includes(sensitive))
  failing = false
  const pending = prepare(headers)
  await started.promise
  assert.equal((await send('/api/logout', { headers, body: {} })).status, 200)
  release.resolve()
  const response = await pending
  assert.equal(response.status, 401)
  assert.ok(!response.text.includes(sensitive) && !response.text.includes('owner@example.org'))
  assert.deepEqual(calls, ['mailbox', 'mailbox'])
})

for (const phone of [false, true]) {
  const reason = phone ? 'revoking phone access' : 'signing out'
  test(reason + ' during Gmail mailbox verification blocks the pending write', async (t) => {
    const { createPairing } = await import('./phone-host.mjs')
    const abort = new AbortController()
    const pairing = phone ? createPairing({ signal: abort.signal, clearDevices() {} }) : undefined
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    const { send, session, prepare, approve, calls } = await draftFixture(t, {
      pairing,
      verify() {
        started.resolve()
        return release.promise
      },
    })
    let auth
    if (pairing) {
      const { ticket, code } = (await send('/api/pair', { body: { action: 'request' } })).json
      pairing.approve(code)
      const paired = await send('/api/pair', { body: { action: 'poll', ticket } })
      auth = { cookie: paired.headers['set-cookie'][0].split(';')[0] }
    }
    const headers = await session(auth)
    const review = await prepare(headers)
    assert.equal(review.json.status, 'review')
    const pending = approve(headers, review.json.token)
    await started.promise
    if (phone) abort.abort()
    else assert.equal((await send('/api/logout', { headers, body: {} })).status, 200)
    release.resolve()
    const response = await pending
    assert.equal(response.status, 401)
    assert.equal(!!response.json.pairing, phone)
    assert.ok(!response.text.includes(sensitive))
    assert.equal((await approve(headers, review.json.token)).status, 401)
    assert.deepEqual(calls, ['mailbox'])
  })
}

test('authenticated computer status and binary capture never expose raw Orgo records or errors', async (t) => {
  const bytes = Buffer.from('89504e470d0a1a0a', 'hex')
  const info = { configured: true, state: 'running', ramGB: 4, diskGB: 100, screens: 2 }
  let count = 0
  const computer = {
    async status() {
      return { ...info, vncPassword: sensitive }
    },
    async screenshot() {
      count++
      return bytes
    },
  }
  const { send, login } = await setup(t, { ...remote, computer })
  assert.equal((await send('/api/computer/screen')).status, 401)
  const headers = await login()
  assert.deepEqual((await send('/api/computer', { headers })).json, info)
  assert.equal(count, 0)
  const shot = await send('/api/computer/screen?time=1', { headers })
  assert.equal(shot.status, 200)
  assert.deepEqual(shot.data, bytes)
  assert.equal(shot.headers['content-type'], 'image/png')
  assert.equal(shot.headers['cache-control'], 'no-store')
  assert.equal(shot.headers['cross-origin-resource-policy'], 'same-origin')
  assert.equal(shot.headers['x-content-type-options'], 'nosniff')
  computer.screenshot = async () => Buffer.from('ffd8ff', 'hex')
  assert.equal((await send('/api/computer/screen', { headers })).headers['content-type'], 'image/jpeg')
  computer.screenshot = async () => {
    throw Error(sensitive)
  }
  const failed = await send('/api/computer/screen', { headers })
  assert.equal(failed.status, 503)
  assert.ok(!failed.text.includes(sensitive))
})

test(
  'an active event stream receives only invalidations and stops after logout',
  { timeout: 3000 },
  async (t) => {
    const { send, login, host, port, changes } = await setup(t, remote)
    const headers = await login()
    const csrf = (await send('/api/v1/auth/csrf', { headers })).json.csrf_token
    const stream = await new Promise((resolve, reject) => {
      request(
        { hostname: '127.0.0.1', port, path: '/api/events', headers: { ...headers, host }, agent: false },
        resolve,
      )
        .on('error', reject)
        .end()
    })
    const body = stream.iterator()
    assert.equal(String((await body.next()).value), 'data: ready\n\n')
    for (const change of changes) change(sensitive)
    assert.equal(String((await body.next()).value), 'data: changed\n\n')
    await send('/api/logout', { body: {}, headers: { ...headers, 'x-csrf-token': csrf } })
    for (const change of changes) change(sensitive)
    assert.equal((await body.next()).done, true)
    assert.equal(changes.size, 0)
  },
)

test('invalid JSON, oversized bodies and unmarked internal failures never escape the request', async (t) => {
  const runtime = {
    async action() {
      throw Error(sensitive)
    },
  }
  const { send } = await setup(t, { runtime })
  const csrf = (await send('/api/v1/auth/csrf')).json.csrf_token
  const headers = { 'x-csrf-token': csrf }
  for (const body of [
    '',
    '[]',
    'null',
    'false',
    '{"a":',
    '{"a":"' + 'é'.repeat(33000) + '"}',
    Buffer.from([123, 34, 255, 34, 58, 49, 125]),
    {},
  ]) {
    const res = await send('/api/action', { headers, body })
    assert.equal(res.status, 400)
    assert.ok(!res.text.includes(sensitive))
  }
  assert.equal(
    (await send('/api/action', { body: {}, headers: { ...headers, 'content-type': 'text/plain' } })).status,
    400,
  )
  assert.equal((await send('/api/v1/auth/csrf')).json.csrf_token, csrf)
})

test(
  'chat smoke test with SQLite, a fake model and injected push, including both device subscription shapes',
  { timeout: 3000 },
  async (t) => {
    const devices = []
    const push = {
      publicKey: 'public-key',
      privateKey: sensitive,
      subscribe(sub) {
        devices.push(sub)
      },
      unsubscribe(endpoint) {
        devices.splice(
          devices.findIndex((d) => d.endpoint === endpoint),
          1,
        )
      },
    }
    const finished = Promise.withResolvers()
    const runtime = createRuntime({
      path: ':memory:',
      availability: async () => ({}),
      memoryOptions: { env: {} },
      runWithFallback: async () => ({ provider: 'chatgpt', text: 'Test response', attempts: [] }),
      onChange: (event) => {
        if (event.status === 'done') finished.resolve(event)
      },
    })
    t.after(() => runtime.close())
    const { send } = await setup(t, { runtime, push })
    const { json: state, text } = await send('/api/state')
    assert.ok(!text.includes(sensitive))
    assert.equal(state.publicKey, push.publicKey)
    assert.deepEqual((await send(pushPath + 'vapid-public-key')).json, { public_key: push.publicKey })
    const post = (path, body) => send(path, { body, headers: { 'x-csrf-token': state.csrf } })
    const keys = { auth: 'auth', p256dh: 'key' }
    const stale = await send(pushPath + 'subscribe', {
      body: { endpoint: 'x', keys },
      headers: { 'x-csrf-token': 'old' },
    })
    assert.equal(stale.json.code, 'csrf_invalid')
    assert.equal(devices.length, 0)
    assert.equal(
      (await post(pushPath + 'subscribe', { endpoint: 'a', ...keys, user_agent: sensitive })).status,
      200,
    )
    assert.equal((await post(pushPath + 'subscribe', { endpoint: 'b', keys })).status, 200)
    assert.deepEqual(devices, [
      { endpoint: 'a', keys },
      { endpoint: 'b', keys },
    ])
    assert.equal((await post(pushPath + 'unsubscribe', { endpoint: 'b' })).status, 200)
    assert.equal(devices.length, 1)
    const bot = { type: 'createBot', name: 'Ada', order: ['chatgpt'] }
    const fail = await post('/api/action', { ...bot, order: [] })
    assert.equal(fail.status, 400)
    assert.match(fail.json.error, /ordered list/)
    const {
      json: { threadId },
    } = await post('/api/action', bot)
    const {
      json: { runId },
    } = await post('/api/action', { type: 'send', threadId, text: 'Hello', requestId: 'unique' })
    assert.equal((await finished.promise).runId, runId)
    const { json } = await send('/api/state')
    assert.equal(json.runs[0].status, 'done')
    assert.equal(json.messages.at(-1).text, 'Test response')
  },
)

test('owner connection changes require both login and CSRF, and responses contain only UI fields', async (t) => {
  const actions = []
  const info = { configured: true, state: 'frozen', managed: 'memory', legacy: true }
  const item = { id: 'test-machine', name: 'Shared', state: 'frozen' }
  const computer = {
    status: async () => ({ ...info, key: sensitive }),
    action: async (data) => {
      actions.push(data.action)
      if (data.action === 'list') return { computers: [{ ...item, vnc_password: sensitive }], key: sensitive }
      if (data.action === 'connect') return { ...info, key: data.key }
      if (data.action === 'disconnect') return { configured: false, state: 'unconfigured' }
      throw Error(sensitive)
    },
  }
  const provider = { id: 'chatgpt', client: 'codex', enabled: false, installed: true }
  const status = { canLaunch: false, providers: [{ ...provider, token: sensitive }], key: sensitive }
  const subscriptions = {
    status: async () => status,
    action: async (data) => {
      actions.push(data.action)
      if (data.action === 'prepare') return { ...status, message: 'Manual sign-in', command: 'test command' }
      if (data.action === 'login') throw Object.assign(Error('Manual sign-in required.'), { expose: true })
      throw Error(sensitive)
    },
  }
  const { send, login } = await setup(t, { ...remote, computer, subscriptions })
  const headers = await login()
  const csrf = (await send('/api/v1/auth/csrf', { headers })).json.csrf_token
  const auth = { ...headers, 'x-csrf-token': csrf }
  const post = (path, body) => send('/api/' + path, { headers: auth, body })
  for (const path of ['/api/subscriptions', '/api/computer']) {
    const body = { action: 'connect', key: sensitive }
    assert.equal((await send(path)).status, 401)
    assert.equal((await send(path, { body })).status, 401)
    assert.equal((await send(path, { body, headers })).status, 403)
    assert.equal(
      (await send(path, { body, headers: { ...auth, origin: 'https://foreign.test' } })).status,
      403,
    )
  }
  assert.deepEqual(actions, [])
  assert.deepEqual((await send('/api/computer', { headers })).json, info)
  assert.equal(
    (await post('computer', { action: 'allowSharedPreview', id: item.id, confirmed: true })).status,
    403,
  )
  assert.deepEqual(actions, [])
  assert.deepEqual((await post('computer', { action: 'list', key: sensitive })).json, { computers: [item] })
  assert.deepEqual((await post('computer', { action: 'connect', id: item.id, key: sensitive })).json, info)
  assert.deepEqual((await post('computer', { action: 'disconnect' })).json, {
    configured: false,
    state: 'unconfigured',
  })
  const expected = { canLaunch: false, providers: [provider] }
  assert.deepEqual((await send('/api/subscriptions', { headers })).json, expected)
  assert.deepEqual((await post('subscriptions', { action: 'prepare', provider: 'chatgpt' })).json, {
    ...expected,
    message: 'Manual sign-in',
    command: 'test command',
  })
  assert.equal((await post('subscriptions', { action: 'login' })).json.error, 'Manual sign-in required.')
  assert.deepEqual(actions, ['list', 'connect', 'disconnect', 'prepare', 'login'])
  for (const path of ['computer', 'subscriptions']) {
    const failed = await post(path, { action: 'unknown' })
    assert.equal(failed.status, 400)
    assert.ok(!failed.text.includes(sensitive))
  }
})

test('only a CSRF-checked local page can start sharing or approve a phone', async (t) => {
  const calls = []
  const phone = {
    action: (data) => {
      calls.push(data.action)
      return { state: 'login' }
    },
    active: () => false,
  }
  assert.throws(() => createApp({ ...remote, phone }))
  assert.throws(() => createApp({ pairing: {} }))
  const { send } = await setup(t, { phone })
  const { csrf, canPair, sharing } = (await send('/api/state')).json
  assert.ok(canPair)
  assert.equal(sharing, false)
  const body = { action: 'approve', code: '123456' }
  const headers = { 'x-csrf-token': csrf }
  assert.equal((await send('/api/phone', { body })).status, 403)
  assert.equal(
    (await send('/api/phone', { body, headers: { ...headers, origin: 'https://example.invalid' } })).status,
    403,
  )
  assert.equal((await send('/api/pair', { body, headers })).status, 404)
  assert.deepEqual(calls, [])
  assert.deepEqual((await send('/api/phone', { body, headers })).json, { state: 'login' })
  assert.deepEqual(calls, ['approve'])
})

test('approved phone has a one-use ticket and no owner login or Mac credential controls', async (t) => {
  const { createPairing } = await import('./phone-host.mjs')
  let changes = 0,
    credentials = 0,
    alert = false
  const abort = new AbortController()
  const push = {
    publicKey: 'test',
    hasDevices: () => alert,
    subscribe: () => {
      alert = true
    },
    unsubscribe: () => {
      alert = false
    },
    test: () => ({ sent: alert ? 1 : 0 }),
  }
  const pairing = createPairing({
    signal: abort.signal,
    clearDevices: () => {
      alert = false
    },
  })
  const { send } = await setup(t, {
    ...remote,
    pairing,
    push,
    macAlerts: true,
    changed: () => changes++,
    subscriptions: {
      status: () => ({ canLaunch: true, command: sensitive, providers: [{ id: 'grok', managed: false }] }),
      action: () => credentials++,
    },
    computer: {
      status: () => ({ configured: false, managed: 'memory', legacy: true }),
      action: () => credentials++,
    },
  })
  const pair = (body) => send('/api/pair', { body })
  assert.equal((await send('/api/state')).json.pairing, true)
  assert.equal((await send('/api/login', { body: { key: remote.secret } })).status, 401)
  assert.equal(
    (await send('/api/pair', { body: { action: 'request' }, headers: { origin: 'https://example.invalid' } }))
      .status,
    403,
  )
  const { ticket, code } = (await pair({ action: 'request' })).json
  const body = { action: 'poll', ticket }
  assert.equal((await pair({ action: 'approve', code })).status, 403)
  assert.deepEqual((await pair(body)).json, { ok: false })
  pairing.approve(code)
  assert.equal((await pair({ ...body, ticket: code })).status, 400)
  const ok = await pair(body)
  const cookie = ok.headers['set-cookie'][0]
  assert.match(cookie, /Secure; HttpOnly; SameSite=Strict; Max-Age=604800/)
  assert.equal((await pair(body)).status, 400)
  const state = (await send('/api/state', { headers: { cookie } })).json
  assert.equal(state.remote, true)
  assert.equal(state.phoneAlerts, false)
  assert.equal(state.macAlerts, undefined)
  assert.equal(state.canPair, undefined)
  const headers = { cookie, 'x-csrf-token': state.csrf }
  assert.equal((await send('/api/phone', { body: { action: 'stop' }, headers })).status, 404)
  const providers = await send('/api/subscriptions', { headers })
  assert.equal(providers.json.canLaunch, false)
  assert.equal(providers.json.providers[0].managed, true)
  assert(!providers.text.includes(sensitive))
  assert.deepEqual((await send('/api/computer', { headers })).json, { configured: false, managed: 'env' })
  assert.equal((await send('/api/computer', { body: { action: 'removeLegacy' }, headers })).status, 403)
  assert.equal((await send('/api/computer', { body: { action: 'allowSharedPreview' }, headers })).status, 403)
  for (const path of ['/api/subscriptions', '/api/computer'])
    assert.equal((await send(path, { body: { action: 'connect' }, headers })).status, 403)
  assert.equal(credentials, 0)
  const post = (path, body = {}) => send(path, { body, headers })
  assert.equal((await post(pushPath + 'test')).status, 503)
  assert.equal((await post(pushPath + 'subscribe')).status, 200)
  assert.equal((await post(pushPath + 'test')).status, 200)
  assert.equal((await send('/api/state', { headers })).json.phoneAlerts, true)
  assert.equal((await post(pushPath + 'unsubscribe')).status, 200)
  assert.equal(changes, 2)
  await post(pushPath + 'subscribe')
  assert.equal((await post('/api/logout')).status, 200)
  assert.equal(alert, false)
  assert.equal((await send('/api/state', { headers })).status, 401)
  assert.equal((await post(pushPath + 'subscribe')).status, 401)
  assert.equal(alert, false)
})

test('offline image reader accepts only authenticated, explicit bounded byte uploads and strips diagnostics', async (t) => {
  let reads = 0
  const ocr = {
    available: true,
    read: async (bytes, signal) => {
      reads++
      if (bytes.toString() === 'fail') throw Error(sensitive)
      assert(!signal.aborted)
      return { text: 'Recognized', note: 'Review', path: sensitive }
    },
  }
  const { send, login } = await setup(t, { ...remote, ocr })
  const body = 'image bytes'
  const raw = { 'content-type': 'application/octet-stream', 'content-length': String(body.length) }
  assert.equal((await send('/api/ocr', { body, headers: raw })).status, 401)
  const auth = await login()
  const csrf = (await send('/api/state', { headers: auth })).json.csrf
  const headers = { ...raw, ...auth, 'x-csrf-token': csrf }
  assert.equal((await send('/api/ocr', { headers: auth })).json.available, true)
  assert.equal((await send('/api/ocr', { body, headers: { ...raw, ...auth } })).status, 403)
  assert.equal(
    (await send('/api/ocr', { body, headers: { ...headers, 'content-encoding': 'gzip' } })).status,
    400,
  )
  assert.equal(
    (await send('/api/ocr', { body, headers: { ...headers, 'content-type': 'application/json' } })).status,
    400,
  )
  assert.equal(reads, 0)
  assert.deepEqual((await send('/api/ocr', { body, headers })).json, { text: 'Recognized', note: 'Review' })
  const failed = await send('/api/ocr', { body: 'fail', headers: { ...headers, 'content-length': '4' } })
  assert.equal(failed.status, 400)
  assert(!failed.text.includes(sensitive))
  assert.equal(reads, 2)
})

test('task details and avatar images require the owner session, and pause detection requires CSRF', async (t) => {
  let requests = 0
  const { send, login } = await setup(t, {
    ...remote,
    runtime: {
      taskDetails: (id) => (id === 'abc' ? { id, status: 'done' } : undefined),
      avatarPhoto: (id) => (id === 'abc' ? Buffer.from('fixture') : undefined),
    },
    studio: {
      pauses(req, res, signedIn) {
        requests++
        assert.ok(signedIn())
        res.end('detected')
      },
    },
  })
  const headers = await login()
  for (const path of ['/api/appearance/', '/api/activity/']) {
    assert.equal((await send(path + 'abc')).status, 401)
    assert.equal((await send(path + 'missing', { headers })).status, 404)
    const res = await send(path + 'abc', { headers })
    assert.equal(res.status, 200)
    assert.match(res.headers['cache-control'], /no-store/)
    if (path.includes('appearance')) assert.equal(res.headers['content-type'], 'image/png')
    else assert.equal(res.json.status, 'done')
  }
  const path = '/api/studio/pauses'
  assert.equal((await send(path, { body: 'test', headers })).status, 403)
  assert.equal(requests, 0)
  const csrf = (await send('/api/v1/auth/csrf', { headers })).json.csrf_token
  assert.equal(
    (
      await send(path, {
        body: 'test',
        headers: { ...headers, 'x-csrf-token': csrf, 'content-type': 'video/mp4' },
      })
    ).text,
    'detected',
  )
  assert.equal(requests, 1)
})

test('browser draft key stays scoped to a private workspace across restarts, never a chat field', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-draft-scope-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const open = async (name) => {
    const app = createRuntime({
      path: join(directory, name),
      availability: async () => ({}),
      memoryOptions: { env: {} },
      runWithFallback: async () => ({ provider: 'claude', text: 'Hello' }),
    })
    t.after(() => app.close())
    const { send } = await setup(t, { runtime: app })
    const state = await send('/api/state')
    const post = async (body) =>
      send('/api/draft-recovery', { body, headers: { 'x-csrf-token': state.json.csrf } })
    const result = await post({ action: 'unlock' })
    assert.equal(result.headers['cache-control'], 'no-store')
    assert.equal(result.status, 200)
    assert.match(result.json.key, /^[a-f0-9]{64}$/)
    assert.deepEqual((await post({ action: 'unlock' })).json, result.json)
    assert.equal((await post({ action: 'unlock', extra: 1 })).status, 403)
    assert.equal((await send('/api/draft-recovery')).status, 403)
    assert.equal((await send('/api/draft-recovery', { body: { action: 'unlock' } })).status, 403)
    return { app, credential: result.json, post, send }
  }
  const a = await open('one.sqlite')
  const { threadId } = await a.app.action({ type: 'createBot', order: ['claude'], name: 'Lark' })
  const second = await a.app.action({ type: 'createBot', order: ['claude'], name: 'Nova' })
  const requestId = 'opaque-owner-request'
  const check = { action: 'check', threadId, requestId }
  assert.deepEqual((await a.post(check)).json, { accepted: false })
  await a.app.action({ type: 'send', threadId, text: 'Private note', requestId })
  assert.deepEqual((await a.post(check)).json, { accepted: true })
  assert.deepEqual((await a.post({ ...check, threadId: second.threadId })).json, { accepted: false })
  assert.equal((await a.post({ ...check, requestId: {} })).status, 403)
  const state = await a.send('/api/state')
  assert.ok(!state.text.includes(a.credential.key) && !state.text.includes(a.credential.scope))
  a.app.close()
  const b = await open('one.sqlite')
  assert.deepEqual(a.credential, b.credential)
  assert.deepEqual((await b.post(check)).json, { accepted: true })
  const other = await open('two.sqlite')
  assert.notEqual(a.credential.key, other.credential.key)
  assert.notEqual(a.credential.scope, other.credential.scope)
})

test('external browser draft keys require authenticated CSRF and die with the login', async (t) => {
  const { send, login } = await setup(t, {
    ...remote,
    runtime: {
      snapshot: async () => ({ bots: [] }),
      localDraftKey: () => assert.fail('no Mac key for phones'),
    },
  })
  const unlock = (headers) => send('/api/draft-recovery', { headers, body: { action: 'unlock' } })
  assert.equal((await unlock()).status, 401)
  async function open() {
    const cookie = await login()
    assert.equal((await unlock(cookie)).status, 403)
    const headers = { ...cookie, 'x-csrf-token': (await send('/api/state', { headers: cookie })).json.csrf }
    const result = await unlock(headers)
    assert.equal(result.status, 200)
    assert.equal(result.headers['cache-control'], 'no-store')
    assert.deepEqual((await unlock(headers)).json, result.json)
    return { headers, ...result.json }
  }
  const one = await open(),
    two = await open()
  assert.notEqual(one.key, two.key)
  assert.notEqual(one.scope, two.scope)
  assert.equal((await unlock({ ...one.headers, 'x-csrf-token': two.headers['x-csrf-token'] })).status, 403)
  assert.equal((await send('/api/logout', { headers: one.headers, body: {} })).status, 200)
  assert.equal((await unlock(one.headers)).status, 401)
  assert.equal((await unlock(two.headers)).json.key, two.key)
})

test('bot computer status, approvals and screenshots require scoped, authenticated, current access', async (t) => {
  const { createComputerConnection } = await import('./computer.mjs')
  const { randomUUID } = await import('node:crypto')
  const directory = mkdtempSync(join(tmpdir(), 'rgos-bot-screen-'))
  const botId = randomUUID(),
    id = randomUUID(),
    key = 'sk_fake-host-screen'
  const png = Buffer.from('89504e470d0a1a0a00', 'hex')
  const calls = []
  const computer = createComputerConnection({
    directory,
    key,
    id,
    hasBot: (bot) => bot === botId,
    fetchImpl: async (url, options) => {
      calls.push(options.method)
      if (url.endsWith('/screens')) return Response.json({ screens: [{ id: 'default' }] })
      if (url.endsWith('/bash'))
        return Response.json({ success: true, action: 'bash', exit_code: 0, output: sensitive })
      if (url.includes('/screenshot?')) return new Response(png, { headers: { 'Content-Type': 'image/png' } })
      return Response.json({
        id,
        status: 'running',
        os: 'linux',
        name: key,
        vnc_password: sensitive,
        desktop_api_token: sensitive,
      })
    },
  })
  t.after(() => {
    computer.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const app = await setup(t, { ...remote, computer, ownerComputer: true })
  const path = '/api/computer/bot',
    status = path + '?botId=' + botId
  assert.equal((await app.send(status)).status, 401)
  const owner = await app.login()
  const get = (url) => app.send(url, { headers: owner })
  const empty = (await get(status)).json
  const assign = { action: 'assign', botId, id, confirmed: true, revision: empty.revision }
  assert.equal((await app.send(path, { headers: owner, body: assign })).status, 403)
  assert.equal((await get(status + '&botId=' + botId)).status, 403)
  assert.equal((await get('/api/computer/screen?botId=' + botId)).status, 403)
  assert.equal(calls.length, 0)
  const headers = { ...owner, 'x-csrf-token': (await get('/api/state')).json.csrf }
  const post = (body) => app.send(path, { headers, body })
  const response = await post(assign)
  assert.equal(response.status, 200)
  assert(!response.text.includes(key) && !response.text.includes(sensitive))
  assert.equal(response.json.canVisit, true)
  assert.equal((await get('/api/computer')).json.assigned, true)
  const { revision } = response.json
  const shot = path + '/screen?botId=' + botId + '&revision=' + revision
  assert.equal((await get(shot + '&revision=' + revision)).status, 403)
  assert.equal((await get(shot + '&screen=default&screen=default')).status, 400)
  const capture = await get(shot + '&screen=default')
  assert.deepEqual(capture.data, png)
  assert.equal(capture.headers['cache-control'], 'no-store')
  const approved = { botId, revision, confirmed: true, action: 'visit', url: 'https://www.youtube.com/' }
  const paired = await setup(t, {
    ...remote,
    computer,
    pairing: { poll: () => true, paired: () => true },
    push: { hasDevices: () => false },
  })
  const login = await paired.send('/api/pair', { body: { action: 'poll', ticket: 'fixture' } })
  const cookie = login.headers['set-cookie'][0].split(';')[0]
  const state = (await paired.send('/api/state', { headers: { cookie } })).json
  const phoneHeaders = { cookie, 'x-csrf-token': state.csrf }
  assert.equal((await paired.send(status, { headers: phoneHeaders })).status, 200)
  assert.equal((await paired.send(path, { headers: phoneHeaders, body: approved })).status, 403)
  const launch = await post(approved)
  assert.equal(launch.status, 200)
  assert(!launch.text.includes(key) && !launch.text.includes(sensitive))
  assert.equal((await post(approved)).status, 409)
  assert.equal((await get(shot)).status, 409)
  assert.equal(calls.filter((x) => x === 'POST').length, 1)
})

test('Mac connection controls need a local CSRF request and never launch on a remote session', async (t) => {
  let requests = 0
  const options = {
    openComposio: () => requests++,
    subscriptions: {
      status: () => ({
        canLaunch: true,
        signIn: { ticket: sensitive, provider: 'claude', phase: 'browser' },
        providers: [],
      }),
      action: () => requests++,
    },
  }
  const local = await setup(t, options)
  const body = { action: 'openSetup' }
  const path = '/api/integrations'
  const token = (await local.send('/api/state')).json.csrf
  const csrf = { 'x-csrf-token': token }
  assert.equal((await local.send(path)).json.nativeSetup, true)
  assert.equal((await local.send(path)).json.csrf, token)
  assert.equal((await local.send(path, { body })).status, 403)
  assert.equal((await local.send(path, { body: { ...body, key: sensitive }, headers: csrf })).status, 403)
  assert.equal((await local.send(path, { body, headers: csrf })).json.requested, true)
  assert.equal(requests, 1)
  const { send, login } = await setup(t, { ...options, ...remote })
  const headers = await login()
  headers['x-csrf-token'] = (await send('/api/state', { headers })).json.csrf
  assert.equal((await send(path, { headers })).json.nativeSetup, undefined)
  assert.equal((await send(path, { headers })).json.csrf, undefined)
  assert.equal((await send(path, { body, headers })).status, 403)
  const info = await send('/api/subscriptions', { headers })
  assert.equal(info.json.canLaunch, false)
  assert.equal(info.json.signIn, undefined)
  for (const data of [
    { action: 'connect', provider: 'claude', confirmed: true },
    { action: 'cancelSignIn', provider: 'claude', ticket: sensitive },
  ])
    assert.equal((await send('/api/subscriptions', { body: data, headers })).status, 403)
  assert.equal(requests, 1)
})

test('retired cross-installation endpoints stay closed even with an authenticated owner request', async (t) => {
  const { send } = await setup(t, { work: { status: () => ({ mode: 'local' }) } })
  const state = (await send('/api/state')).json
  assert(!Object.hasOwn(state, 'teamSharing'))
  const headers = { 'x-csrf-token': state.csrf }
  for (const path of ['/api/team-knowledge', '/api/team-sync']) {
    assert.equal((await send(path)).status, 403)
    assert.equal((await send(path, { headers, body: { action: 'list' } })).status, 404)
  }
  assert.deepEqual((await send('/api/team-tasks')).json, { mode: 'local' })
  assert.equal((await send('/api/team-tasks', { headers, body: { action: 'openSetup' } })).status, 403)
})

test('default screen control stays local and requires CSRF', async (t) => {
  const opened = []
  const config = {
    computer: {
      botControl: (input, valid) => {
        assert(valid())
        opened.push('control')
        if (input.action === 'capture')
          return { type: 'image/png', frame: 'test-frame', bytes: Buffer.from('image') }
        throw Error(sensitive)
      },
    },
  }
  const local = await setup(t, config)
  const remoteApp = await setup(t, { ...config, ...remote })
  const remoteHeaders = await remoteApp.login()
  remoteHeaders['x-csrf-token'] = (await remoteApp.send('/api/state', { headers: remoteHeaders })).json.csrf
  const headers = { 'x-csrf-token': (await local.send('/api/state')).json.csrf }
  assert.equal(
    (await remoteApp.send('/api/computer/bot', { body: { action: 'visit' }, headers: remoteHeaders })).status,
    403,
  )
  const path = '/api/computer/bot/control'
  const body = { action: 'capture' }
  assert.equal((await local.send(path, { body })).status, 403)
  assert.equal((await local.send(path + '?extra=1', { body, headers })).status, 403)
  assert.equal((await remoteApp.send(path, { body, headers: remoteHeaders })).status, 403)
  const result = await local.send(path, { body, headers })
  assert.equal(result.status, 200)
  assert.equal(result.headers['x-rgos-frame'], 'test-frame')
  assert.equal(result.headers['cache-control'], 'no-store')
  assert.equal(result.text, 'image')
  const failed = await local.send(path, { body: {}, headers })
  assert.equal(failed.status, 400)
  assert(!failed.text.includes(sensitive))
  assert.deepEqual(opened, ['control', 'control'])
})

test('hosted computer control requires opt-in, owner authentication and CSRF, and revokes reviews on sign-out', async (t) => {
  let scope
  const revoked = []
  const computer = {
    botControl(data, valid, runtime, key) {
      assert.ok(valid())
      assert.ok(key && key !== 'local')
      scope = key
      return { ok: true }
    },
    revokeReview: (key) => revoked.push(key),
  }
  const path = '/api/computer/bot/control'
  const { send, login } = await setup(t, { ...remote, ownerComputer: true, computer })
  const body = { action: 'frame' }
  assert.equal((await send(path, { body })).status, 401)
  const headers = await login()
  const state = (await send('/api/state', { headers })).json
  assert.equal(state.ownerComputer, true)
  assert.equal((await send(path, { headers, body })).status, 403)
  headers['x-csrf-token'] = state.csrf
  assert.equal((await send(path, { headers, body })).status, 200)
  assert.ok(scope)
  assert.equal((await send('/api/logout', { headers, body: {} })).status, 200)
  assert.deepEqual(revoked, [scope])
  assert.equal((await send(path, { headers, body })).status, 401)
})

test('plan usage is a private owner read with CSRF, explicit inputs and a minimal no-store response', async (t) => {
  const path = '/api/subscriptions/usage',
    body = { provider: 'claude', refresh: false }
  const calls = [],
    checkedAt = Date.now(),
    row = { label: 'Weekly', usedPercent: 23 }
  const { send, login } = await setup(t, {
    ...remote,
    subscriptions: {
      usage: async (id, refresh) => {
        calls.push({ id, refresh })
        if (refresh) throw Error(sensitive)
        return {
          checkedAt,
          profile: sensitive,
          windows: [
            { ...row, raw: sensitive },
            { label: sensitive, usedPercent: 78 },
          ],
        }
      },
    },
  })
  assert.equal((await send(path, { body })).status, 401)
  const auth = await login()
  const state = (await send('/api/state', { headers: auth })).json
  assert.equal(state.planUsage, true)
  const headers = { ...auth, 'x-csrf-token': state.csrf }
  assert.equal((await send(path, { headers: auth, body })).status, 403)
  assert.equal((await send(path, { headers })).status, 403)
  assert.equal((await send(path + '?provider=grok', { headers, body })).status, 403)
  for (const invalid of [
    { ...body, id: sensitive },
    { ...body, refresh: 'no' },
    { ...body, provider: 'unknown' },
    {},
  ])
    assert.equal((await send(path, { body: invalid, headers })).status, 403)
  assert.deepEqual(calls, [])
  const result = await send(path, { headers, body })
  assert.equal(result.status, 200)
  assert.equal(result.headers['cache-control'], 'no-store')
  assert.ok(result.json.serverNow >= checkedAt)
  assert.deepEqual(result.json, { checkedAt, serverNow: result.json.serverNow, windows: [row] })
  const failed = await send(path, { headers, body: { ...body, refresh: true } })
  assert.equal(failed.status, 200)
  assert.deepEqual(failed.json.windows, [])
  assert.ok(!failed.text.includes(sensitive))
  assert.deepEqual(calls, [
    { id: 'claude', refresh: false },
    { id: 'claude', refresh: true },
  ])
})

test('logging out during a usage check suppresses the late response', async (t) => {
  const started = Promise.withResolvers(),
    result = Promise.withResolvers()
  const { send, login } = await setup(t, {
    ...remote,
    subscriptions: {
      usage() {
        started.resolve()
        return result.promise
      },
    },
  })
  const auth = await login()
  const state = (await send('/api/state', { headers: auth })).json
  const headers = { ...auth, 'x-csrf-token': state.csrf }
  const request = send('/api/subscriptions/usage', { headers, body: { provider: 'chatgpt', refresh: true } })
  await started.promise
  assert.equal((await send('/api/logout', { headers, body: {} })).status, 200)
  result.resolve({ checkedAt: Date.now(), windows: [{ label: 'Weekly', usedPercent: 34 }] })
  const response = await request
  assert.equal(response.status, 401)
  assert.ok(!response.text.includes('usedPercent'))
})

test(
  'private writing frames require a signed-in, opted-in reader and stop on logout',
  { timeout: 4000 },
  async (t) => {
    const writers = new Set()
    const { send, login, port, host, changes } = await setup(t, {
      ...remote,
      runtime: {
        watchWriting(fn) {
          writers.add(fn)
          return () => writers.delete(fn)
        },
      },
    })
    const path = '/api/events?writing=1'
    const accept = 'text/event-stream'
    assert.equal((await send(path, { headers: { accept } })).status, 401)
    assert.equal(writers.size, 0)
    const headers = await login()
    const csrf = (await send('/api/v1/auth/csrf', { headers })).json.csrf_token
    assert.equal(
      (await send(path, { headers: { ...headers, accept, origin: 'https://another.test' } })).status,
      403,
    )
    const open = async (path, accept) => {
      const stream = await new Promise((resolve, reject) => {
        request(
          { hostname: '127.0.0.1', port, path, headers: { ...headers, host, accept }, agent: false },
          resolve,
        )
          .on('error', reject)
          .end()
      })
      assert.equal(stream.headers['cache-control'], 'no-store')
      const body = stream.iterator()
      assert.equal(String((await body.next()).value), 'data: ready\n\n')
      return body
    }
    const legacy = await open('/api/events', accept)
    const plain = await open(path, 'text/html')
    assert.equal(writers.size, 0)
    const reader = await open(path, accept)
    assert.equal(writers.size, 1)
    const frame = { id: 'one', text: 'Here is the answer\n\ndata: forged' }
    for (const send of writers) send(frame)
    assert.equal(
      String((await reader.next()).value),
      'event: writing\ndata: ' + JSON.stringify(frame) + '\n\n',
    )
    await send('/api/logout', { body: {}, headers: { ...headers, 'x-csrf-token': csrf } })
    for (const send of writers) send({ id: 'one', text: sensitive })
    for (const change of changes) change()
    for (const body of [reader, legacy, plain]) assert.equal((await body.next()).done, true)
    assert.equal(writers.size, 0)
  },
)

test(
  'a completed stream write can unblock the newest frame even without a drain event',
  { timeout: 5000 },
  async (t) => {
    let write, response
    const { port, server, changes } = await setup(t, {
      runtime: {
        watchWriting(fn) {
          write = fn
          return () => {}
        },
      },
    })
    server.once('request', (_, res) => {
      response = res
    })
    const req = request({
      hostname: '127.0.0.1',
      port,
      path: '/api/events?writing=1',
      headers: { accept: 'text/event-stream' },
      agent: false,
    })
    const opened = once(req, 'response')
    req.end()
    const [reader] = await opened
    t.after(() => reader.destroy())
    // Reproduce a stream that reports backpressure but never emits drain.
    // Deliver each write callback explicitly, including one from a prior frame.
    const writes = []
    Object.defineProperty(response, 'writableNeedDrain', { get: () => writes.length > 0 })
    response.write = (text, done) => {
      writes.push({ text, done })
      return writes.length === 1
    }
    write({ id: 'turn', text: 'first' })
    write({ id: 'turn', text: 'second' })
    write({ id: 'turn', text: sensitive })
    for (const tick of changes) tick()
    write({ id: 'turn', text: '' })
    assert.equal(writes.length, 2)
    writes[0].done()
    assert.equal(writes.length, 2)
    writes[1].done()
    assert.equal(writes.length, 3)
    assert.equal(writes[2].text, 'data: changed\n\n')
    writes[2].done()
    assert.equal(writes.length, 4)
    assert.equal(writes[3].text, 'event: writing\ndata: {"id":"turn","text":""}\n\n')
    writes[3].done()
    assert(!writes.some(({ text }) => text.includes(sensitive)))
  },
)

test(
  'a slow reader receives a withdrawn preview and one pending update on drain',
  { timeout: 5000 },
  async (t) => {
    let write, response
    const { port, server, changes } = await setup(t, {
      runtime: {
        watchWriting(fn) {
          write = fn
          return () => {
            write = null
          }
        },
      },
    })
    server.once('request', (_, res) => {
      response = res
    })
    const req = request({
      hostname: '127.0.0.1',
      port,
      path: '/api/events?writing=1',
      headers: { accept: 'text/event-stream' },
      agent: false,
    })
    const opened = once(req, 'response')
    req.end()
    const [reader] = await opened
    t.after(() => reader.destroy())
    // Stall the socket deterministically, without depending on network timing.
    response.cork()
    const first = { id: 'turn', text: '話'.repeat(28000) }
    for (let i = 0; i < 20 && !response.writableNeedDrain; i++) write(first)
    assert.ok(response.writableNeedDrain)
    write({ id: first.id, text: sensitive })
    for (const tick of changes) {
      tick()
      tick()
    }
    write({ id: first.id, text: '' })
    response.uncork()
    reader.setEncoding('utf8')
    let body = ''
    const end = 'event: writing\ndata: {"id":"turn","text":""}\n\n'
    for await (const chunk of reader) {
      body += chunk
      if (body.includes(end) && body.includes('data: changed\n\n')) break
    }
    assert.ok(body.includes(first.text))
    assert.ok(body.includes(end))
    assert.ok(!body.includes(sensitive))
    assert.equal(body.split('data: changed\n\n').length, 2)
  },
)
