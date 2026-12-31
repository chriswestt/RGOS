import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import webpush from 'web-push'
import { createPush } from './push.mjs'

const contact = 'mailto:push@example.org'
const apple = 'https://web.push.apple.com/Qaccepted-test'
const fcm = 'https://fcm.googleapis.com/fcm/send/a:tokens-are_private'
const mozilla = 'https://updates.push.services.mozilla.com/wpush/v2/key-for-test'
const event = { threadId: 'thread-1', runId: 'run-1', status: 'done' }

function device(endpoint = apple) {
  return {
    endpoint,
    keys: {
      p256dh: webpush.generateVAPIDKeys().publicKey,
      auth: randomBytes(16).toString('base64url'),
    },
  }
}

function setup(t, overrides = {}) {
  const deliveries = []
  const push = createPush({
    path: ':memory:',
    contact,
    send: async (...args) => deliveries.push(args),
    ...overrides,
  })
  t.after(() => push.close())
  return { push, deliveries }
}

// Load a fresh revision for ordinary edits. Stale edits are exercised below.
function choices(push, endpoint, update) {
  const current = push.preferences(endpoint)
  const { names, muted } =
    update === undefined ? current : push.configure(endpoint, { ...update, revision: current.revision })
  return { names, muted }
}

test('missing VAPID contact disables registration and all sends', async (t) => {
  const { push, deliveries } = setup(t, { contact: '' })
  assert.equal(push.publicKey, null)
  assert.throws(() => push.subscribe(device()), /not configured/)
  await push.notify(event)
  assert.equal(deliveries.length, 0)
})

test('bot check belongs to one reviewed registration, respects its mutes and uses a private click target', async (t) => {
  const { push, deliveries } = setup(t)
  const target = device()
  const other = device(fcm)
  push.subscribe(target)
  push.subscribe(other)
  const params = {
    endpoint: apple,
    threadId: event.threadId,
    label: '  Morning\neditor\u202e🚀 ',
    auth: target.keys.auth,
    revision: push.preferences(apple).revision,
  }
  await assert.rejects(push.check({ ...params, auth: '' }))
  await assert.rejects(push.check({ ...params, threadId: '/private' }))
  await assert.rejects(push.check({ ...params, endpoint: 'http://localhost/' }))
  for (const patch of [
    { revision: null },
    { auth: other.keys.auth },
    { endpoint: fcm, revision: push.preferences(fcm).revision },
  ])
    assert.deepEqual(await push.check({ ...params, ...patch }), { status: 'changed' })
  assert.equal(deliveries.length, 0)
  assert.deepEqual(await push.check(params), { status: 'accepted' })
  assert.equal(deliveries.length, 1)
  const [[recipient, payload, options]] = deliveries
  assert.equal(recipient.endpoint, apple)
  assert.equal(options.TTL, 30)
  const { tag, ...notice } = JSON.parse(payload)
  assert.match(tag, /^[a-f0-9-]{36}$/)
  assert.deepEqual(notice, {
    title: 'RGOS',
    body: 'Your test alert arrived.',
    data: { notification_id: event.threadId },
  })
  const muted = push.configure(apple, { ...params, names: true, muted: [event.threadId] })
  assert.deepEqual(await push.check(params), { status: 'changed' })
  assert.deepEqual(await push.check({ ...params, revision: muted.revision }), { status: 'muted' })
  assert.equal(deliveries.length, 1)
  const { revision } = push.configure(apple, { ...muted, muted: [] })
  assert.deepEqual(await push.check({ ...params, revision }), { status: 'accepted' })
  assert.equal(deliveries.length, 2)
  assert.equal(JSON.parse(deliveries.at(-1)[1]).title, 'RGOS · Morning editor 🚀')
  assert.notEqual(JSON.parse(deliveries.at(-1)[1]).tag, tag)
  push.unsubscribe(apple)
  assert.deepEqual(await push.check({ ...params, revision }), { status: 'changed' })
  assert.equal(deliveries.length, 2)
})

test('bot check distinguishes service failure from expiry without invalidating a new subscription', async (t) => {
  let statusCode = 503,
    expired = 0,
    rotate = false
  const { push } = setup(t, {
    send: async () => {
      if (rotate) push.subscribe(device())
      throw Object.assign(Error('Do not show device details'), { statusCode })
    },
    onExpired: () => expired++,
  })
  const target = device()
  push.subscribe(target)
  const check = () =>
    push.check({
      endpoint: apple,
      revision: push.preferences(apple).revision,
      auth: target.keys.auth,
      threadId: 'chat',
    })
  assert.deepEqual(await check(), { status: 'failed' })
  assert(push.hasDevices())
  statusCode = 410
  rotate = true
  assert.deepEqual(await check(), { status: 'expired' })
  assert(push.hasDevices())
  assert.equal(expired, 0)
  push.subscribe(target)
  rotate = false
  assert.deepEqual(await check(), { status: 'expired' })
  assert(!push.hasDevices())
  assert.equal(expired, 1)
})

test('browser and FounderOS subscriptions are accepted; endpoints are strictly limited', async (t) => {
  const { push, deliveries } = setup(t)
  for (const endpoint of [
    'https://example.org/send',
    'http://web.push.apple.com/abc',
    'https://web.push.apple.com.evil.example/abc',
    'https://web.push.apple.com@localhost/abc',
    'https://fcm.googleapis.com:8080/fcm/send/token',
    'https://fcm.googleapis.com/v1/projects/unknown',
    'https://updates.push.services.mozilla.com/wpush/v2/key?redirect=foo',
    'https://web.push.apple.com/../example',
    'https://web.push.apple.com/a#fragment',
    'https://web.push.apple.com/token\n',
    undefined,
  ]) {
    assert.throws(() => push.subscribe({ ...device(), endpoint }), /endpoint/)
  }
  assert.throws(() => push.subscribe({ endpoint: apple, keys: {} }), /keys/)
  assert.throws(() => push.subscribe({ endpoint: apple, keys: { ...device().keys, auth: 'a' } }), /keys/)
  push.subscribe(device(apple))
  push.subscribe(device(fcm))
  push.subscribe({ endpoint: mozilla, ...device().keys })
  await push.notify(event)
  assert.equal(deliveries.length, 3)
})

test('uses a generic, encrypted Web Push payload and only sends terminal or blocked states', async (t) => {
  const { push, deliveries } = setup(t)
  push.subscribe(device())
  for (const status of ['working', 'stopped', 'done', 'paused', 'error', null, 'constructor']) {
    await push.notify({
      ...event,
      status,
      bot: 'Private name',
      label: 'Private chat',
      text: 'Private content',
    })
  }
  assert.equal(deliveries.length, 3)
  for (const [sub, json, options] of deliveries) {
    const payload = JSON.parse(json)
    assert.deepEqual(Object.keys(payload).sort(), ['body', 'data', 'tag', 'title'])
    assert.match(payload.tag, /^[a-f0-9-]{36}$/)
    assert.equal(payload.title, 'RGOS')
    assert.deepEqual(payload.data, { notification_id: event.threadId })
    assert.doesNotMatch(json, /Private|run-1/)
    assert.equal(options.vapidDetails.publicKey, push.publicKey)
    // Exercise the library's actual encryption and VAPID header path offline.
    const request = webpush.generateRequestDetails(sub, json, options)
    assert.equal(request.endpoint, sub.endpoint)
    assert.equal(request.headers['Content-Encoding'], 'aes128gcm')
    assert.ok(request.headers.Authorization)
    assert.ok(!request.body.includes(json))
  }
})

test('each task gets its own opaque tag while the tap target stays on its original chat', async (t) => {
  const { push, deliveries } = setup(t)
  push.subscribe(device())
  const tasks = [
    { threadId: 'first', runId: 'secret-1', status: 'done', label: 'Private bot one' },
    { threadId: 'second', runId: 'secret-2', status: 'paused', label: 'Private bot two' },
    { threadId: 'first', runId: 'secret-3', status: 'done', label: 'Private bot one' },
  ]
  await Promise.all([...tasks, ...tasks].map((task) => push.notify(task)))
  const payloads = deliveries.map(([, body]) => JSON.parse(body))
  assert.deepEqual(
    payloads.map((p) => p.data.notification_id),
    ['first', 'second', 'first'],
  )
  assert.equal(new Set(payloads.map((p) => p.tag)).size, 3)
  assert.doesNotMatch(JSON.stringify(payloads), /Private|secret/)
  choices(push, apple, { names: true, muted: ['first'] })
  push.subscribe(device())
  assert.deepEqual(choices(push, apple), { names: false, muted: ['first'] })
  await push.notify({ ...tasks[1], runId: 'secret-4' })
  assert.equal(JSON.parse(deliveries.at(-1)[1]).title, 'RGOS')
})

test('keys and subscriptions survive restart and concurrent/replayed events send once', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-push-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'private', 'push.db')
  const first = setup(t, { path })
  first.push.subscribe(device())
  const active = device()
  first.push.subscribe(active)
  await Promise.all([first.push.notify(event), first.push.notify(event)])
  assert.equal(first.deliveries.length, 1)
  assert.deepEqual(first.deliveries[0][0], active)
  first.push.close()
  const next = setup(t, { path })
  assert.equal(next.push.publicKey, first.push.publicKey)
  if (process.platform !== 'win32') assert.equal(statSync(path).mode & 0o777, 0o600)
  await next.push.notify(event)
  assert.equal(next.deliveries.length, 0)
  await next.push.notify({ ...event, runId: 'run-2' })
  next.push.unsubscribe(active.endpoint)
  await next.push.notify({ ...event, runId: 'run-3' })
  assert.equal(next.deliveries.length, 1)
})

test('expired devices are removed; transient errors stay private and do not block other devices', async (t) => {
  const send = async (sub) => {
    if (sub.endpoint === apple) return
    const statusCode = sub.endpoint === fcm ? 410 : 503
    throw Object.assign(new Error(sub.endpoint), { statusCode })
  }
  const { push } = setup(t, { send })
  for (const endpoint of [apple, fcm, mozilla]) push.subscribe(device(endpoint))
  const options = { names: true, muted: ['another-chat'] }
  for (const endpoint of [apple, fcm, mozilla]) choices(push, endpoint, options)
  assert.deepEqual(await push.notify(event), { sent: 1, expired: 1, failed: 1 })
  assert.deepEqual(choices(push, fcm), { names: false, muted: [] })
  assert.deepEqual(choices(push, mozilla), options)
  assert.deepEqual(await push.notify({ ...event, runId: 'run-2' }), { sent: 1, expired: 0, failed: 1 })
})

test('only a permanent failure of the current registration invalidates paired state', async (t) => {
  const changes = []
  let statusCode = 503
  let delay
  const { push } = setup(t, {
    onExpired: () => changes.push(push.hasDevices()),
    send: async () => {
      await delay
      throw Object.assign(new Error('push failure'), { statusCode })
    },
  })
  push.subscribe(device())
  assert.equal((await push.test()).failed, 1)
  assert.equal(push.hasDevices(), true)
  assert.deepEqual(changes, [])
  statusCode = 410
  const pending = Promise.withResolvers()
  delay = pending.promise
  const previous = push.notify(event)
  push.subscribe(device()) // Same endpoint, fresh keys before the old send settles.
  pending.resolve()
  await previous
  assert.equal(push.hasDevices(), true)
  assert.deepEqual(changes, [])
  await Promise.all([push.test(), push.notify({ ...event, runId: 'also-expired' })])
  assert.deepEqual(changes, [false])
  push.subscribe(device())
  statusCode = 404
  await push.notify({ ...event, runId: 'new' })
  assert.deepEqual(changes, [false, false])
})

test('a valid paired registration supersedes only the old phone endpoint, owner mode retains devices', async (t) => {
  const { push, deliveries } = setup(t)
  const options = { names: true, muted: [event.threadId] }
  const active = device(apple)
  push.subscribe(active, { paired: true })
  choices(push, apple, options)
  push.subscribe(active, { paired: true })
  assert.throws(() => push.subscribe({ endpoint: fcm, keys: {} }, { paired: true }), /keys/)
  assert.deepEqual(choices(push, apple), options)
  const replacement = device(fcm)
  push.subscribe(replacement, { paired: true })
  assert.deepEqual(choices(push, apple), { names: false, muted: [] })
  assert.deepEqual(choices(push, fcm), { names: false, muted: [] })
  assert.equal((await push.test()).sent, 1)
  assert.deepEqual(deliveries[0][0], replacement)
  push.subscribe(active, { paired: false })
  push.subscribe(device(mozilla))
  assert.equal((await push.test()).sent, 3)
})

test('preferences upgrade a pre-existing subscription without changing its keys or exposing names', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-old-push-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'push.sqlite')
  const prior = new DatabaseSync(path)
  const saved = device()
  const vapid = webpush.generateVAPIDKeys()
  try {
    prior.exec(
      'CREATE TABLE devices (id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT UNIQUE NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL);' +
        'CREATE TABLE vapid (id INTEGER PRIMARY KEY, publicKey TEXT NOT NULL, privateKey TEXT NOT NULL);',
    )
    prior.prepare('INSERT INTO vapid VALUES (1, ?, ?)').run(vapid.publicKey, vapid.privateKey)
    prior
      .prepare('INSERT INTO devices VALUES (7, ?, ?, ?)')
      .run(saved.endpoint, saved.keys.p256dh, saved.keys.auth)
  } finally {
    prior.close()
  }
  const first = setup(t, { path })
  assert.equal(first.push.publicKey, vapid.publicKey)
  assert.deepEqual(choices(first.push, apple), { names: false, muted: [] })
  await first.push.notify({ ...event, label: 'Private chat' })
  assert.deepEqual(first.deliveries[0][0], saved)
  assert.equal(JSON.parse(first.deliveries[0][1]).title, 'RGOS')
  const options = { names: true, muted: [event.threadId] }
  choices(first.push, apple, options)
  first.push.close()
  const next = setup(t, { path })
  assert.deepEqual(choices(next.push, apple), options)
  next.push.subscribe(saved)
  assert.deepEqual(choices(next.push, apple), options)
  assert.equal((await next.push.notify({ ...event, runId: 'another' })).sent, 0)
  assert.equal(next.deliveries.length, 0)
  next.push.clearDevices()
  next.push.close()
  const check = new DatabaseSync(path, { readOnly: true })
  try {
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM device_preferences').get().n, 0)
    assert.equal(check.prepare('SELECT COUNT(*) AS n FROM deliveries').get().n, 0)
  } finally {
    check.close()
  }
})

test('updates replace only the named device, validate the entire list and never register a new endpoint', (t) => {
  const { push } = setup(t)
  const defaults = { names: false, muted: [] }
  assert.deepEqual(choices(push, apple), defaults)
  assert.throws(() => choices(push, apple, defaults), /subscription/)
  assert.equal(push.hasDevices(), false)
  push.subscribe(device())
  push.subscribe(device(fcm))
  const options = { names: true, muted: ['a', 'b:2'] }
  assert.deepEqual(choices(push, apple, { names: true, muted: ['a', 'b:2', 'a'] }), options)
  for (const invalid of [
    null,
    true,
    {},
    { names: true },
    { names: 1, muted: [] },
    { names: 'false', muted: [] },
  ])
    assert.throws(() => choices(push, apple, invalid), TypeError)
  for (const muted of [
    'a',
    null,
    new Array(1),
    [null],
    ['a', 0],
    [''],
    ['a\nb'],
    ['a/b'],
    ['a'.repeat(129)],
    Array(257).fill('x'),
  ])
    assert.throws(() => choices(push, apple, { names: false, muted }), TypeError)
  assert.deepEqual(choices(push, apple), options)
  assert.deepEqual(choices(push, fcm), defaults)
  assert.deepEqual(choices(push, apple, defaults), defaults)
  assert.deepEqual(choices(push, apple), defaults)
})

test('each device gets its own sanitized title, with no message text and no disclosure by default', async (t) => {
  const { push, deliveries } = setup(t)
  push.subscribe(device())
  push.subscribe(device(fcm))
  choices(push, apple, { names: true, muted: [] })
  for (const [label, expected] of [
    ['  Quality\n\tteam\u202e\u0000 👋\u2029 ', 'RGOS · Quality team 👋'],
    ['🟡'.repeat(100), 'RGOS · ' + '🟡'.repeat(80)],
    [' \n\u2066\u0000\ud800', 'RGOS'],
    [undefined, 'RGOS'],
    [{ text: 'Private' }, 'RGOS'],
  ]) {
    const runId = 'run-' + deliveries.length
    assert.equal((await push.notify({ ...event, runId, label, text: 'Private message' })).sent, 2)
    for (const [sub, json] of deliveries.slice(-2)) {
      const { tag, ...notice } = JSON.parse(json)
      assert.match(tag, /^[a-f0-9-]{36}$/)
      assert.deepEqual(notice, {
        title: sub.endpoint === apple ? expected : 'RGOS',
        body: 'Your result is ready.',
        data: { notification_id: event.threadId },
      })
    }
  }
})

test('muted chats skip all alert types for that device, without replay after unmute', async (t) => {
  const { push, deliveries } = setup(t)
  push.subscribe(device())
  push.subscribe(device(fcm))
  choices(push, apple, { names: true, muted: [event.threadId, 'test'] })
  for (const status of ['done', 'paused', 'error']) {
    assert.deepEqual(await push.notify({ ...event, status }), { sent: 1, failed: 0, expired: 0 })
    assert.equal(deliveries.at(-1)[0].endpoint, fcm)
  }
  assert.equal((await push.notify({ ...event, threadId: 'other' })).sent, 2)
  assert.equal((await push.test()).sent, 2)
  for (const [, payload] of deliveries.slice(-2))
    assert.deepEqual(JSON.parse(payload), { title: 'RGOS', body: 'Your test alert arrived.' })
  choices(push, apple, { names: false, muted: [] })
  assert.equal((await push.notify(event)).sent, 0)
  assert.equal((await push.notify({ ...event, runId: 'new' })).sent, 2)
})

test('unsubscribe and pairing reset remove all preferences even if the endpoint is reused', (t) => {
  const { push } = setup(t)
  const defaults = { names: false, muted: [] }
  const options = { names: true, muted: ['chat-1'] }
  for (const endpoint of [apple, fcm]) {
    push.subscribe(device(endpoint))
    choices(push, endpoint, options)
  }
  push.unsubscribe(apple)
  push.subscribe(device(apple))
  assert.deepEqual(choices(push, apple), defaults)
  assert.deepEqual(choices(push, fcm), options)
  push.clearDevices()
  assert.deepEqual(choices(push, fcm), defaults)
  push.subscribe(device(fcm))
  assert.deepEqual(choices(push, fcm), defaults)
})

test('pairing reset forgets devices, removes stale alert targets and retains the app key', async (t) => {
  const { push, deliveries } = setup(t)
  const publicKey = push.publicKey
  assert.equal(push.hasDevices(), false)
  push.subscribe(device())
  assert.equal(push.hasDevices(), true)
  assert.equal((await push.test()).sent, 1)
  assert.deepEqual(JSON.parse(deliveries[0][1]), { title: 'RGOS', body: 'Your test alert arrived.' })
  push.clearDevices()
  assert.equal(push.hasDevices(), false)
  assert.equal((await push.notify(event)).sent, 0)
  assert.equal((await push.test()).sent, 0)
  assert.equal(deliveries.length, 1)
  assert.equal(push.publicKey, publicKey)
})

test('individual replies to one group request survive duplication and device-wide mutes', async (t) => {
  const { push, deliveries } = setup(t)
  for (const endpoint of [apple, fcm, mozilla]) push.subscribe(device(endpoint))
  choices(push, fcm, { names: true, muted: [] })
  choices(push, mozilla, { names: true, muted: [event.threadId] })
  const replies = ['Alpha', 'Beta'].map((speaker, i) => ({
    ...event,
    label: 'Film',
    speaker,
    messageId: 'msg-' + i,
    text: 'private message',
  }))
  await Promise.all([...replies, ...replies].map((event) => push.notify(event)))
  assert.equal(deliveries.length, 4)
  assert.equal(new Set(deliveries.map(([, raw]) => JSON.parse(raw).tag)).size, 4)
  for (const [device, raw] of deliveries) {
    const payload = JSON.parse(raw)
    assert.doesNotMatch(raw, /private message|run-1/)
    assert.deepEqual(payload.data, { notification_id: event.threadId, message_id: payload.data.message_id })
    const reply = replies.find((r) => r.messageId === payload.data.message_id)
    assert.ok(reply)
    if (device.endpoint === apple) {
      assert.equal(payload.title, 'RGOS')
      assert.doesNotMatch(raw, /Film|Alpha|Beta/)
    } else {
      assert.equal(device.endpoint, fcm)
      assert.equal(payload.title, 'RGOS · ' + reply.speaker + ' · Film')
    }
  }
  choices(push, mozilla, { names: true, muted: [] })
  for (const e of replies) assert.equal((await push.notify(e)).sent, 0)
  await assert.rejects(push.notify({ ...replies[0], messageId: '../x' }), /message ID/)
})

test('a stale form cannot re-enable lock-screen names or undo another tab’s mutes', async (t) => {
  const { push, deliveries } = setup(t)
  push.subscribe(device())
  const defaults = push.preferences(apple)
  assert.match(defaults.revision, /^[a-f0-9]{32}$/)
  const first = push.configure(apple, { ...defaults, names: true })
  const other = push.preferences(apple)
  assert.deepEqual(first, other)
  const privateSettings = push.configure(apple, { ...first, names: false, muted: [event.threadId] })
  assert.notEqual(privateSettings.revision, other.revision)
  assert.throws(() => push.configure(apple, { ...other, muted: ['other'] }), /changed/)
  assert.throws(() => push.configure(apple, { names: true, muted: [] }), /revision/)
  assert.deepEqual(push.preferences(apple), privateSettings)
  const group = { ...event, speaker: 'Secret Bot', label: 'Secret Group', messageId: 'reply' }
  assert.equal((await push.notify(group)).sent, 0)
  assert.equal((await push.notify({ ...group, threadId: 'other' })).sent, 1)
  assert.equal(JSON.parse(deliveries[0][1]).title, 'RGOS')
  assert.doesNotMatch(deliveries[0][1], /Secret/)
  const retry = push.configure(apple, { ...privateSettings, muted: [...privateSettings.muted, 'other'] })
  assert.deepEqual(retry.muted, [event.threadId, 'other'])
  assert.equal(retry.names, false)
})

test('an edit is bound to its loaded device, keys and registration even when values match', (t) => {
  const { push } = setup(t)
  const initial = device()
  push.subscribe(initial)
  push.subscribe(device(fcm))
  const tab = push.preferences(apple)
  const enable = { ...tab, names: true }
  assert.throws(() => push.configure(fcm, enable), /changed/)
  push.subscribe(initial)
  assert.deepEqual(push.preferences(apple), tab)
  const replacement = device()
  push.subscribe(replacement)
  assert.throws(() => push.configure(apple, enable), /changed/)
  const named = push.configure(apple, { ...push.preferences(apple), names: true, muted: ['retain'] })
  push.subscribe(initial)
  assert.throws(() => push.configure(apple, { ...named, muted: [] }), /changed/)
  assert.deepEqual(choices(push, apple), { names: false, muted: ['retain'] })
  const latest = push.preferences(apple)
  push.unsubscribe(apple)
  push.subscribe(initial)
  assert.throws(() => push.configure(apple, { ...latest, names: true }), /changed/)
  assert.deepEqual(choices(push, apple), { names: false, muted: [] })
})

test('existing private settings survive revision migration and stale edits across worker restart', (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-old-prefs-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'push.sqlite')
  const old = new DatabaseSync(path)
  const { keys } = device()
  try {
    old.exec(`
      CREATE TABLE devices (id INTEGER PRIMARY KEY AUTOINCREMENT, endpoint TEXT UNIQUE NOT NULL, p256dh TEXT NOT NULL, auth TEXT NOT NULL);
      CREATE TABLE device_preferences (device INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE, names INTEGER NOT NULL, muted TEXT NOT NULL);
    `)
    old.prepare('INSERT INTO devices VALUES (1, ?, ?, ?)').run(apple, keys.p256dh, keys.auth)
    old.prepare('INSERT INTO device_preferences VALUES (1, 1, ?)').run('["keep"]')
  } finally {
    old.close()
  }
  const first = setup(t, { path })
  const before = first.push.preferences(apple)
  assert.deepEqual(choices(first.push, apple), { names: true, muted: ['keep'] })
  const updated = first.push.configure(apple, { ...before, names: false })
  first.push.close()
  const second = setup(t, { path })
  assert.deepEqual(second.push.preferences(apple), updated)
  assert.throws(() => second.push.configure(apple, before), /changed/)
  assert.deepEqual(choices(second.push, apple), { names: false, muted: ['keep'] })
})
