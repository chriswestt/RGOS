import { once } from 'node:events'
import { request } from 'node:http'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import test from 'node:test'
import assert from 'node:assert/strict'
import { createApp } from './http.mjs'
import { createPush } from './push.mjs'
import { createSessions, loginThrottle } from './sessions.mjs'

const origin = 'https://owner.invalid'
const secret = randomBytes(32).toString('hex')
const managed = { origin, secret }
const route = '/api/sessions'
const revoke = route + '/revoke'
const base = '/api/v1/notifications/push/'
const userAgent = 'Private label Safari/605.1.15 (iPhone)'
const age = 7 * 86400000
const confirm = (...ids) => ({ ids, confirmed: true })

async function fixture(t, options = {}, access = managed) {
  const events = new Set()
  const server = createApp({
    push: {},
    runtime: { snapshot: () => ({}) },
    subscribe(fn) {
      events.add(fn)
      return () => events.delete(fn)
    },
    ...options,
    ...access,
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const port = server.address().port
  const site = access.origin || 'http://127.0.0.1:' + port
  const address = { hostname: '127.0.0.1', port, agent: false }
  function send(path, headers = {}, data) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          ...address,
          path,
          method: data ? 'POST' : 'GET',
          headers: { 'content-type': 'application/json', host: new URL(site).host, origin: site, ...headers },
        },
        async (res) => {
          try {
            const chunks = []
            for await (const chunk of res) chunks.push(chunk)
            resolve({
              status: res.statusCode,
              json: JSON.parse(Buffer.concat(chunks).toString()),
              headers: res.headers,
            })
          } catch (e) {
            reject(e)
          }
        },
      )
      req.on('error', reject)
      req.end(data && JSON.stringify(data))
    })
  }
  async function login(agent = userAgent, previous = {}) {
    const r = await send('/api/login', { 'user-agent': agent, ...previous }, { key: secret })
    assert.equal(r.status, 200)
    const cookie = r.headers['set-cookie'][0].split(';')[0]
    const csrf = (await send('/api/v1/auth/csrf', { cookie })).json.csrf_token
    return { cookie, 'x-csrf-token': csrf }
  }
  async function current(headers) {
    const { json } = await send(route, headers)
    return json.sessions.find((s) => s.current)
  }
  async function stream(headers) {
    const req = request({
      ...address,
      path: '/api/events',
      headers: { ...headers, host: new URL(site).host },
    })
    const opened = once(req, 'response')
    req.end()
    const [reader] = await opened
    t.after(() => reader.destroy())
    const body = reader.iterator()
    assert.equal(String((await body.next()).value), 'data: ready\n\n')
    return body
  }
  return { events, send, login, current, stream }
}

test('only the hosted owner sees a narrow device list with independent public handles', async (t) => {
  const f = await fixture(t)
  assert.equal((await f.send(route)).status, 401)
  const a = await f.login(),
    b = await f.login('Firefox/120.0 (Windows)')
  const state = await f.send('/api/state', a)
  assert.equal(state.json.sessionControls, true)
  assert.equal(state.json.sessions, undefined)
  const response = await f.send(route, a)
  assert.equal(response.headers['cache-control'], 'no-store')
  const [one, two] = response.json.sessions
  assert.equal(one.current, true)
  assert.equal(two.current, false)
  assert.equal(one.label, 'Safari on iPhone')
  assert.equal(two.label, 'Firefox on Windows')
  assert.equal((await f.current(b)).id, two.id)
  assert.notEqual(one.id, two.id)
  const visible = JSON.stringify(response.json)
  for (const hidden of [
    a.cookie.split('=')[1],
    b.cookie.split('=')[1],
    a['x-csrf-token'],
    b['x-csrf-token'],
    secret,
    'Private label',
    '605.1.15',
  ])
    assert.ok(!visible.includes(hidden))
  for (const row of [one, two]) {
    assert.deepEqual(Object.keys(row).sort(), [
      'createdAt',
      'current',
      'expiresAt',
      'id',
      'label',
      'lastSeenAt',
    ])
    assert.equal(row.expiresAt - row.createdAt, age)
    assert.ok(row.lastSeenAt >= row.createdAt)
  }
  const local = await fixture(t, {}, {})
  const paired = await fixture(t, {
    pairing: { poll: () => true, paired: () => true },
    push: { hasDevices: () => false },
  })
  const approved = await paired.send('/api/pair', {}, { action: 'poll', ticket: 'fixture' })
  for (const [owner, headers] of [
    [local, {}],
    [paired, { cookie: approved.headers['set-cookie'][0].split(';')[0] }],
  ]) {
    const { json } = await owner.send('/api/state', headers)
    assert.equal(json.sessionControls, undefined)
    assert.equal((await owner.send(route, headers)).status, 403)
    assert.equal(
      (await owner.send(revoke, { ...headers, 'x-csrf-token': json.csrf }, confirm(two.id))).status,
      403,
    )
  }
})

test('revoke only a complete, confirmed selection with the current login and matching CSRF', async (t) => {
  const f = await fixture(t)
  const a = await f.login(),
    b = await f.login(),
    c = await f.login()
  const me = await f.current(a),
    first = await f.current(b),
    second = await f.current(c)
  const consent = confirm(first.id, second.id)
  assert.equal((await f.send(revoke, { cookie: a.cookie }, consent)).status, 403)
  assert.equal((await f.send(revoke, { ...a, cookie: b.cookie }, consent)).status, 403)
  assert.equal((await f.send(revoke, { ...a, origin: 'https://other.invalid' }, consent)).status, 403)
  assert.equal((await f.send(revoke + '?extra', a, consent)).status, 403)
  for (const body of [
    confirm(),
    confirm(me.id),
    confirm(first.id, me.id),
    confirm(first.id, first.id),
    confirm('bad'),
    { ...consent, all: true },
    { ...consent, confirmed: false },
  ]) {
    assert.equal((await f.send(revoke, a, body)).status, 400)
  }
  const replacement = await f.login(userAgent, b)
  assert.equal((await f.send(revoke, a, consent)).status, 409)
  assert.equal((await f.send(route, b)).status, 401)
  assert.equal((await f.send(route, c)).status, 200)
  const newId = (await f.current(replacement)).id
  assert.notEqual(newId, first.id)
  const afterReview = await f.login()
  assert.deepEqual((await f.send(revoke, a, confirm(newId, second.id))).json, { removed: 2 })
  for (const headers of [c, replacement]) assert.equal((await f.send(route, headers)).status, 401)
  for (const headers of [a, afterReview]) assert.equal((await f.send(route, headers)).json.sessions.length, 2)
})

test(
  'remote sign out closes just the selected streams, private exports and computer reviews and denies a late response',
  { timeout: 5000 },
  async (t) => {
    const pending = Promise.withResolvers(),
      begun = Promise.withResolvers()
    const expired = [],
      reviews = []
    const f = await fixture(t, {
      runtime: {
        async action() {
          begun.resolve()
          await pending.promise
          return { value: 'private response' }
        },
      },
      exports: { revoke: (id) => expired.push(id) },
      computer: { revokeReview: (id) => reviews.push(id) },
    })
    const a = await f.login(),
      b = await f.login()
    const target = await f.current(b)
    const current = await f.stream(a)
    const first = await f.stream(b),
      second = await f.stream(b)
    const processing = f.send('/api/action', b, { type: 'test' })
    await begun.promise
    const r = await f.send(revoke, a, confirm(target.id))
    pending.resolve()
    assert.deepEqual(r.json, { removed: 1 })
    assert.equal((await first.next()).done, true)
    assert.equal((await second.next()).done, true)
    for (const change of f.events) change()
    assert.equal(String((await current.next()).value), 'data: changed\n\n')
    assert.equal(expired.length, 1)
    assert.notEqual(expired[0], target.id)
    assert.deepEqual(reviews, expired)
    const result = await processing
    assert.equal(result.status, 401)
    assert.ok(!JSON.stringify(result).includes('private response'))
    assert.equal((await f.send('/api/draft-recovery', b, { action: 'unlock' })).status, 401)
  },
)

function device(label) {
  return {
    endpoint: 'https://web.push.apple.com/' + label,
    auth: randomBytes(16).toString('base64url'),
    p256dh: Buffer.concat([Buffer.of(4), randomBytes(64)]).toString('base64url'),
  }
}

test('private owner push registrations follow the login, never another browser or a stale registration after restart', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-sessions-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const sent = []
  const push = createPush({
    path: join(dir, 'alerts.sqlite'),
    contact: 'mailto:example@example.invalid',
    send: async (sub) => sent.push(sub.endpoint),
  })
  t.after(() => push.close())
  const old = device('old'),
    one = device('phone'),
    two = device('computer'),
    fresh = device('new')
  push.subscribe(old)
  const f = await fixture(t, { push })
  const a = await f.login(),
    b = await f.login()
  const alert = () => push.notify({ threadId: 'demo', runId: randomUUID(), status: 'done' })
  assert.equal((await alert()).sent, 0)
  const subscribe = (headers, data) => f.send(base + 'subscribe', headers, data)
  assert.equal((await subscribe(a, one)).status, 200)
  assert.equal((await subscribe(b, two)).status, 200)
  assert.equal((await subscribe(b, one)).status, 403)
  assert.equal((await f.send(base + 'unsubscribe', a, { endpoint: two.endpoint })).status, 403)
  assert.equal((await f.send(base + 'preferences', a, { endpoint: two.endpoint })).status, 403)
  assert.equal((await f.send('/api/state', b)).json.sessionAlerts, true)
  assert.equal((await alert()).sent, 2)
  assert.equal((await subscribe(b, fresh)).status, 200)
  assert.ok(!push.preferences(two.endpoint).revision)
  assert.equal((await alert()).sent, 2)
  assert.ok(sent.includes(fresh.endpoint))
  const revoked = await f.send(revoke, a, confirm((await f.current(b)).id))
  assert.equal(revoked.status, 200)
  assert.equal((await alert()).sent, 1)
  assert.equal(sent.at(-1), one.endpoint)
  assert.ok(!push.preferences(fresh.endpoint).revision)
  assert.equal((await f.send('/api/logout', a, {})).status, 200)
  assert.equal((await alert()).sent, 0)
  assert.ok(!sent.includes(old.endpoint))
})

test('expiration runs without a subsequent request and frees private resources', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000000 })
  const lost = []
  const sessions = createSessions({ expire: (s) => lost.push(s.id) })
  const first = sessions.create(null, 'Firefox/1.0'),
    state = sessions.get(first)
  const expected = state.id
  t.mock.timers.tick(4000)
  const second = sessions.create(null, '')
  t.mock.timers.tick(age - 4000)
  assert.deepEqual(lost, [expected])
  assert.ok(state.readers.signal.aborted)
  assert.equal(sessions.get(first), undefined)
  assert.ok(sessions.get(second))
  sessions.clear()
  assert.equal(lost.length, 2)
})

test('the private device limit preserves existing sessions and allows replacing the current login', (t) => {
  const active = createSessions({ expire() {} })
  t.after(active.clear)
  const first = active.create()
  for (let i = 1; i < 32; i++) assert.ok(active.create())
  assert.equal(active.create(), undefined)
  assert.equal(active.list(active.get(first)).length, 32)
  assert.equal(new Set(active.list(active.get(first)).map((row) => row.label)).size, 32)
  const renewed = active.create(first)
  assert.ok(renewed)
  assert.equal(active.get(first), undefined)
  assert.equal(active.list(active.get(renewed)).length, 32)
})

test('temporary login cooldown uses one bounded clock per installation', () => {
  let now = 0
  const gate = loginThrottle(() => now),
    other = loginThrottle(() => now)
  for (let n = 0; n < 10; n++) gate.failed()
  assert.equal(gate.wait(), 60)
  assert.equal(other.wait(), 0)
  now += 59700
  assert.equal(gate.wait(), 1)
  now += 300
  assert.equal(gate.wait(), 0)
  gate.failed()
  gate.success()
  assert.equal(gate.wait(), 0)
})
