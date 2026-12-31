import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  mkdtempSync,
  existsSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createComputer, createComputerConnection } from './computer.mjs'

const key = 'unit-test-token'
const id = '5552c750-b912-40fc-ba1b-532205edbe4d'
const base = 'https://www.orgo.ai/api/computers/' + id
const record = {
  id,
  status: 'running',
  ram: 8,
  vnc_password: 'private',
  name: 'private',
  url: 'https://provider.invalid/private',
  instance_details: { disk_size_gb: 80, serverAddress: 'private' },
}

function fixture(handler, options = {}) {
  const calls = []
  const computer = createComputer({
    key,
    id,
    ...options,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return handler?.(url)
    },
  })
  return { ...computer, calls }
}

test('missing configuration or a non-UUID never issues a provider request', async () => {
  for (const invalid of [{ key: '' }, { id: undefined }, { id: '../computers' }, { id: 'instance-123' }]) {
    const c = fixture(null, invalid)
    assert.deepEqual(await c.status(), { configured: false, state: 'unconfigured' })
    await assert.rejects(c.screenshot(), /preview unavailable/)
    assert.equal(c.calls.length, 0)
  }
})

test('status only exposes state, capacity and count, with fixed HTTPS GET endpoints', async () => {
  const c = fixture((url) => Response.json(url === base ? record : { screens: [{ vnc_port: 1234 }, {}] }))
  assert.deepEqual(await c.status(), {
    configured: true,
    state: 'running',
    ramGB: 8,
    diskGB: 80,
    screens: 2,
  })
  assert.deepEqual(
    c.calls.map((call) => call.url),
    [base, base + '/screens'],
  )
  for (const { init } of c.calls) {
    assert.equal(init.headers.Authorization, 'Bearer ' + key)
    assert.equal(init.method, 'GET')
    assert.equal(init.redirect, 'error')
    assert.equal(init.cache, 'no-store')
    assert.ok(init.signal)
  }
})

test('a missing optional screens endpoint and unknown capacity never produce fake stats', async () => {
  const c = fixture((url) =>
    url === base
      ? Response.json({ id, status: 'running', ram: 'private', disk_size_gb: -1 })
      : new Response(null, { status: 404 }),
  )
  assert.deepEqual(await c.status(), { configured: true, state: 'running' })
})

test('a selected screen is checked and captured by ID without exposing other computer details', async () => {
  const endsAt = '2027-03-01T12:00:00.000Z'
  const bytes = Buffer.from('89504e470d0a1a0a00', 'hex')
  const c = fixture((url) => {
    if (url === base)
      return Response.json({ ...record, ends_at: endsAt, instance_details: { billing_mode: 'hourly' } })
    if (url === base + '/screens')
      return Response.json({
        screens: [
          { id: 'default', display: ':99', ws_port: 6080, vnc_port: 5999 },
          { id: 'screen-100', width: 1440, height: 900, other: key },
        ],
      })
    return new Response(bytes, { headers: { 'Content-Type': 'image/png' } })
  })
  assert.deepEqual(await c.status(), {
    configured: true,
    state: 'running',
    screens: 2,
    ramGB: 8,
    hourly: true,
    endsAt,
    displays: [{ id: 'default' }, { id: 'screen-100', width: 1440, height: 900 }],
  })
  assert.deepEqual(await c.screenshot('screen-100'), bytes)
  assert.equal(c.calls.at(-1).url, base + '/screenshot?response_format=binary&format=png&screen=screen-100')
  await assert.rejects(c.screenshot('screen-101'), { status: 404 })
  for (const screen of ['screen-100&format=url', '', null, '../', ['screen-100']])
    await assert.rejects(c.screenshot(screen), /preview unavailable/)
  assert.equal(c.calls.length, 7)
  assert.equal(c.calls.filter((x) => x.url.includes('/screenshot')).length, 1)
})

test('screen access failures disclose no provider response and never silently switch displays', async () => {
  const c = fixture((url) => (url === base ? Response.json(record) : new Response(key, { status: 403 })))
  assert.equal((await c.status()).previewDenied, true)
  await assert.rejects(c.screenshot('screen-100'), { status: 403, message: 'Computer preview unavailable' })
  assert.equal(c.calls.filter((x) => x.url.includes('/screenshot')).length, 0)
})

test('suspended or stopped machines remain untouched', async () => {
  for (const state of ['suspended', 'suspending', 'frozen', 'stopped', 'deleted', 'error']) {
    const c = fixture(() => Response.json({ id, status: state }))
    assert.deepEqual(await c.status(), { configured: true, state })
    await assert.rejects(c.screenshot(), /preview unavailable/)
    assert.deepEqual(
      c.calls.map((call) => call.url),
      [base, base],
    )
  }
})

test('misdirected, invalid and unavailable responses never expose provider details', async () => {
  for (const handler of [
    () => Response.json({ ...record, id: 'someone-else' }),
    () => Response.json({ ...record, permissions: { canView: false } }),
    () => Response.json({ ...record, status: 'private' }),
    () => Response.json(record, { status: 403 }),
    () => {
      throw new Error(key)
    },
  ]) {
    const c = fixture(handler)
    assert.deepEqual(await c.status(), { configured: true, state: 'unavailable' })
    await assert.rejects(c.screenshot(), { message: 'Computer preview unavailable' })
    assert.deepEqual(
      c.calls.map((call) => call.url),
      [base, base],
    )
  }
})

test('on-demand capture requests bytes directly without storing or following a URL', async () => {
  for (const [mime, hex] of [
    ['image/png', '89504e470d0a1a0a00'],
    ['image/jpeg', 'ffd8ffe000'],
  ]) {
    const bytes = Buffer.from(hex, 'hex')
    const c = fixture((url) =>
      url === base ? Response.json(record) : new Response(bytes, { headers: { 'Content-Type': mime } }),
    )
    assert.deepEqual(await c.screenshot(), bytes)
    assert.deepEqual(
      c.calls.map((call) => call.url),
      [base, base + '/screenshot?response_format=binary&format=png'],
    )
  }
})

test('preview rejects storage links, unexpected encodings and sleep races', async () => {
  for (const response of [
    Response.json({ image: 'https://example.org/path' }),
    new Response('private', { headers: { 'Content-Type': 'image/png' } }),
    new Response('private', { headers: { 'Content-Type': 'image/svg+xml' } }),
    Response.json({ code: 'computer_asleep' }, { status: 409 }),
    Response.redirect('https://example.org/path'),
  ]) {
    const c = fixture((url) => (url === base ? Response.json(record) : response))
    await assert.rejects(c.screenshot(), { message: 'Computer preview unavailable' })
    assert.equal(c.calls.length, 2)
  }
})

function localConnection(t, handler) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-orgo-'))
  const calls = []
  const stores = []
  const open = (config = {}) => {
    const connection = createComputerConnection({
      directory,
      ...config,
      fetchImpl: async (url, init) => {
        calls.push({ url, init })
        return handler(url, init)
      },
    })
    stores.push(connection)
    return connection
  }
  t.after(() => {
    for (const store of stores) store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return { open, calls, directory, file: join(directory, 'computer.sqlite') }
}

const localKey = 'sk_local-fake-credential'
const connect = { action: 'connect', key: localKey, id }
const noMachine = { configured: false, state: 'unconfigured' }

test('explicit list reads only Orgo workspaces, hides private records and never saves the supplied key', async (t) => {
  const { open, calls, file } = localConnection(t, () =>
    Response.json({
      workspaces: [
        { permissions: { canView: false }, desktops: [record] },
        {
          owner_email: 'private',
          desktops: [
            { ...record, name: 'Shared' },
            { ...record, id: 'not-a-machine' },
            { ...record, permissions: { canView: false } },
            { ...record, status: 'deleted' },
            { ...record, lock: true },
          ],
        },
      ],
      projects: [{ desktops: [record] }],
    }),
  )
  const app = open()
  assert.deepEqual(await app.status(), noMachine)
  assert.equal(calls.length, 0)
  const result = await app.action({ action: 'list', key: localKey })
  assert.deepEqual(result, { computers: [{ id, name: 'Shared', state: 'running', ramGB: 8, diskGB: 80 }] })
  assert.equal(calls.length, 1)
  assert.equal(calls[0].url, 'https://www.orgo.ai/api/workspaces')
  assert.equal(calls[0].init.method, 'GET')
  assert.equal(calls[0].init.redirect, 'error')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + localKey)
  assert.equal(existsSync(file), false)
  assert.deepEqual(await app.status(), noMachine)
})

test('the Orgo picker and bot details hide credentials before shortening computer names', async (t) => {
  const desktop = { ...record, asleep: true, desktop_api_token: 'synthetic-desktop-credential' }
  const names = [
    'Desk ' + desktop.vnc_password,
    'x'.repeat(74) + desktop.desktop_api_token,
    'x'.repeat(96) + desktop.vnc_password,
    'Desk ' + localKey,
    'Desk https://example.invalid/',
    'Desk pri\u200bvate',
    'Desk sk_example',
  ]
  const { open } = localConnection(t, () =>
    Response.json({ workspaces: [{ desktops: names.map((name) => ({ ...desktop, name })) }] }),
  )
  const result = await open().action({ action: 'list', key: localKey })
  assert(result.computers.every((row) => row.state === 'suspended'))
  assert.deepEqual(
    result.computers.map((row) => row.name),
    names.map(() => 'Orgo computer'),
  )
  for (const name of names) {
    const c = fixture(() => Response.json({ ...desktop, name }), { key: localKey })
    assert.equal((await c.details(true)).name, undefined)
  }
})

test('verified web connections live in memory and expire on worker restart without any disk writes', async (t) => {
  const { open, calls, directory } = localConnection(t, (_url, init) => {
    if (init.headers.Authorization !== 'Bearer ' + localKey) throw Error('private provider response')
    return Response.json({ ...record, status: 'frozen' })
  })
  const app = open()
  const expected = { configured: true, state: 'frozen', managed: 'memory', ramGB: 8, diskGB: 80 }
  assert.deepEqual(await app.action(connect), expected)
  assert.deepEqual(readdirSync(directory), [])
  assert.deepEqual(
    calls.map((x) => x.url),
    [base],
  )
  await assert.rejects(app.action({ ...connect, key: 'sk_wrong' }), /Could not verify/)
  assert.deepEqual(await app.status(), expected)
  app.close()
  const second = open()
  assert.deepEqual(await second.status(), noMachine)
  assert.equal(calls.length, 3)
  assert.deepEqual(await second.action(connect), expected)
  assert.deepEqual(await second.action({ action: 'disconnect' }), noMachine)
  assert.deepEqual(readdirSync(directory), [])
  second.close()
  const third = open()
  assert.deepEqual(await third.status(), noMachine)
  await assert.rejects(third.screenshot(), /preview unavailable/)
  assert.deepEqual(
    calls.map((x) => [x.url, x.init.method]),
    Array(4).fill([base, 'GET']),
  )
})

test('invalid actions, non-Orgo keys and unsafe IDs never reach a provider, and provider failures remain private', async (t) => {
  const { open, calls, file } = localConnection(t, () => {
    throw Object.assign(Error(localKey), { expose: true })
  })
  const app = open()
  for (const bad of [
    { ...connect, action: 'start' },
    { ...connect, id: '../../' },
    { ...connect, key: 'other-key' },
    { ...connect, key: 'sk_x\nwrong' },
    { action: 'list' },
    { action: 'connect', id },
  ])
    await assert.rejects(app.action(bad))
  assert.equal(calls.length, 0)
  for (const action of ['connect', 'list'])
    await assert.rejects(
      app.action({ ...connect, action }),
      (err) => err.expose === true && !err.message.includes(localKey),
    )
  assert.equal(calls.length, 2)
  assert.equal(existsSync(file), false)
  assert.deepEqual(await app.status(), noMachine)
})

test('environment-managed computers are immutable and their credentials never hit local storage', async (t) => {
  const { open, calls, file } = localConnection(t, () => Response.json({ ...record, status: 'stopped' }))
  const app = open({ key, id })
  assert.deepEqual(await app.status(), {
    configured: true,
    state: 'stopped',
    managed: 'env',
    diskGB: 80,
    ramGB: 8,
  })
  for (const action of ['list', 'connect', 'disconnect'])
    await assert.rejects(app.action({ ...connect, action }), /host manages/)
  assert.equal(calls.length, 1)
  assert.equal(existsSync(file), false)
})

test('disconnect cancels pending verification so a slow request cannot restore credentials', async (t) => {
  const pending = Promise.withResolvers()
  const { open, file } = localConnection(t, () => pending.promise)
  const app = open()
  const request = app.action(connect)
  await app.action({ action: 'disconnect' })
  pending.resolve(Response.json({ ...record, status: 'stopped' }))
  await assert.rejects(request, /changed/)
  assert.deepEqual(await app.status(), noMachine)
  assert.equal(existsSync(file), false)
})

test('unsafe local credential stores fail closed without changing other files or contacting Orgo', async (t) => {
  const { open, calls, file } = localConnection(t)
  const other = file + '.unrelated'
  writeFileSync(other, 'unchanged', { mode: 0o644 })
  const mode = statSync(other).mode
  symlinkSync(other, file)
  const app = open()
  assert.deepEqual(await app.status(), { ...noMachine, legacyUnavailable: true })
  await assert.rejects(app.action({ action: 'removeLegacy' }), /No verified/)
  assert.equal(calls.length, 0)
  assert.equal(statSync(other).mode, mode)
  assert.equal(readFileSync(other, 'utf8'), 'unchanged')
})

const oldKey = 'sk_test-old-credential'
function oldStore(file) {
  const db = new DatabaseSync(file)
  try {
    db.exec(
      'CREATE TABLE computer (row INTEGER PRIMARY KEY CHECK(row=1), id TEXT NOT NULL, key TEXT NOT NULL)',
    )
    db.prepare('INSERT INTO computer VALUES(1,?,?)').run(id, oldKey)
  } finally {
    db.close()
  }
  chmodSync(file, 0o600)
}

test('legacy keys remain dormant and untouched across new sign-ins and ordinary disconnects', async (t) => {
  const { open, calls, directory, file } = localConnection(t, () =>
    Response.json({ ...record, status: 'frozen' }),
  )
  oldStore(file)
  const original = readFileSync(file)
  assert.ok(original.includes(oldKey))
  const app = open()
  assert.deepEqual(await app.status(), { ...noMachine, legacy: true })
  await assert.rejects(app.screenshot(), /preview unavailable/)
  assert.equal(calls.length, 0)
  assert.equal((await app.action(connect)).legacy, true)
  assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + localKey)
  assert.deepEqual(await app.action({ action: 'disconnect' }), { ...noMachine, legacy: true })
  app.close()
  const second = open()
  assert.deepEqual(await second.status(), { ...noMachine, legacy: true })
  await assert.rejects(second.action({ action: 'removeLegacy', key: 'unexpected' }), /No verified/)
  assert.deepEqual(readFileSync(file), original)
  assert.deepEqual(readdirSync(directory), ['computer.sqlite'])
  assert.deepEqual(await second.action({ action: 'removeLegacy' }), noMachine)
  assert.equal(calls.length, 1)
  assert.ok(!readFileSync(file).includes(oldKey))
  assert.ok(!readFileSync(file).includes(localKey))
  assert.deepEqual(readdirSync(directory), ['computer.sqlite'])
  second.close()
  assert.deepEqual(await open().status(), noMachine)
})

for (const managed of ['memory', 'env'])
  test(
    'explicit legacy removal keeps the active ' + managed + ' connection and never contacts Orgo',
    async (t) => {
      const { open, calls, file } = localConnection(t, () => Response.json({ ...record, status: 'stopped' }))
      oldStore(file)
      const app = open(managed === 'env' ? { key: localKey, id } : {})
      const info = managed === 'env' ? await app.status() : await app.action(connect)
      assert.equal(info.managed, managed)
      assert.equal(info.legacy, true)
      assert.equal(calls.length, 1)
      assert.equal(calls[0].init.headers.Authorization, 'Bearer ' + localKey)
      const { legacy, ...safe } = info
      assert.deepEqual(await app.action({ action: 'removeLegacy' }), safe)
      assert.equal(calls.length, 1)
      assert.deepEqual(await app.status(), safe)
      assert.equal(calls[1].init.headers.Authorization, 'Bearer ' + localKey)
      assert.ok(!readFileSync(file).includes(oldKey))
    },
  )

test('changes to a legacy file or an unfamiliar sidecar prevent deletion and preserve both files', async (t) => {
  const { open, calls, file } = localConnection(t)
  oldStore(file)
  const original = readFileSync(file)
  const app = open()
  assert.equal((await app.status()).legacy, true)
  writeFileSync(file + '-journal', 'unfamiliar', { mode: 0o600 })
  await assert.rejects(app.action({ action: 'removeLegacy' }), /Could not remove/)
  assert.deepEqual(await open().status(), { ...noMachine, legacyUnavailable: true })
  assert.deepEqual(readFileSync(file), original)
  assert.equal(readFileSync(file + '-journal', 'utf8'), 'unfamiliar')
  assert.equal(calls.length, 0)
})

test('disconnect aborts an in-flight preview before any follow-up screenshot or key reuse', async (t) => {
  const slow = Promise.withResolvers()
  const { open, calls } = localConnection(t, (_url, init) =>
    calls.length === 1 ? Response.json({ ...record, status: 'suspended' }) : slow.promise,
  )
  const app = open()
  await app.action(connect)
  const reading = app.screenshot()
  assert.equal(calls.length, 2)
  await app.action({ action: 'disconnect' })
  assert.ok(calls[1].init.signal.aborted)
  slow.resolve(Response.json(record))
  await assert.rejects(reading, /preview unavailable/)
  assert.equal(calls.length, 2)
  app.close()
  await assert.rejects(app.action(connect), /closed/)
})
