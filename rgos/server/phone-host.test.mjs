import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { createPairing, createPhoneHost } from './phone-host.mjs'

const minute = 60_000
const week = 7 * 24 * 60 * minute
const epoch = Date.UTC(2026, 10, 4)

function pairingFixture() {
  const abort = new AbortController()
  const state = { now: epoch, cleared: 0, abort }
  state.pairing = createPairing({
    now: () => state.now,
    signal: abort.signal,
    clearDevices: () => state.cleared++,
  })
  return state
}

test('only the approved browser can redeem its one-use ticket, and a six-digit code cannot authenticate', () => {
  const f = pairingFixture()
  const { pairing } = f
  const other = pairing.request()
  const { code, ticket, expiresIn } = pairing.request()
  assert.match(code, /^[0-9]{6}$/)
  assert.notEqual(code, other.code)
  assert.match(ticket, /^[a-f0-9]{64}$/)
  assert.notEqual(ticket, other.ticket)
  assert.notEqual(ticket, pairing.id)
  assert.equal(expiresIn, 2 * minute)
  assert.throws(() => pairing.approve(ticket))
  assert.throws(() => pairing.approve(Number(code)))
  assert.equal(pairing.poll(ticket), false)
  pairing.approve(code)
  assert.deepEqual(pairing.status(), { state: 'pairing', expires: epoch + 5 * minute, approved: true })
  assert.throws(() => pairing.request())
  assert.throws(() => pairing.approve(other.code))
  for (const wrong of [other.ticket, code, pairing.id]) assert.throws(() => pairing.poll(wrong))
  assert.equal(f.cleared, 0)
  f.now += minute
  assert.equal(pairing.poll(ticket), true)
  assert.equal(f.cleared, 1)
  assert.throws(() => pairing.poll(ticket))
  assert.throws(() => pairing.request())
  assert.deepEqual(pairing.status(), { state: 'paired', expires: f.now + week })
  f.now += week - 1
  assert.equal(pairing.paired(), true)
  f.now++
  assert.equal(pairing.paired(), false)
  assert.equal(pairing.expired(), true)
  assert.throws(() => pairing.request())
})

test('requests are bounded, expire even after approval and cannot extend the five-minute pairing window', () => {
  const f = pairingFixture()
  const { pairing } = f
  const pending = Array.from({ length: 8 }, () => pairing.request())
  assert.equal(new Set(pending.map((item) => item.code)).size, pending.length)
  assert.throws(() => pairing.request(), /Too many/)
  pairing.approve(pending[0].code)
  f.now += 2 * minute
  assert.deepEqual(pairing.status(), { state: 'pairing', expires: epoch + 5 * minute })
  assert.throws(() => pairing.poll(pending[0].ticket))
  const unapproved = pairing.request()
  f.now = epoch + 5 * minute - 10
  assert.throws(() => pairing.approve(unapproved.code))
  const last = pairing.request()
  assert.equal(last.expiresIn, 10)
  pairing.approve(last.code)
  f.now += 10
  assert.equal(pairing.expired(), true)
  assert.throws(() => pairing.poll(last.ticket))
  assert.throws(() => pairing.request())
})

test('logout revokes access and starts a fresh window, but stopping invalidates even approved tickets', () => {
  const f = pairingFixture()
  const { pairing } = f
  const first = pairing.request()
  pairing.approve(first.code)
  pairing.poll(first.ticket)
  f.now += 60 * minute
  pairing.logout()
  assert.deepEqual(pairing.status(), { state: 'pairing', expires: f.now + 5 * minute })
  assert.equal(f.cleared, 2)
  assert.throws(() => pairing.poll(first.ticket))
  const second = pairing.request()
  pairing.approve(second.code)
  f.abort.abort()
  assert.throws(() => pairing.poll(second.ticket))
  assert.throws(() => pairing.request())
  assert.equal(pairing.paired(), false)
})

const origin = 'https://device.test-net.ts.net'
const target = { state: 'ready', bin: '/fake/tailscale', origin }
const start = { action: 'start', origin, confirmed: true }
const check = { action: 'check' }
const stop = { action: 'stop' }

// No socket, CLI, local profile or push service is used, even during failures.
function fixture(t) {
  const f = { now: epoch, notifications: [], cleanup: [] }
  f.network = {
    discover: async () => target,
    start: (details) => {
      f.launch = details
    },
    probe: async (url, signal) => {
      f.probe = { url, signal }
      return { id: f.app.pairing.id }
    },
  }
  f.host = createPhoneHost({
    now: () => f.now,
    services: { runtime: {} },
    network: f.network,
    makePush: (url) => {
      f.pushOrigin = url
      return {
        clearDevices: () => f.cleanup.push('devices'),
        close: () => f.cleanup.push('push'),
        notify: (event) => f.notifications.push(event),
      }
    },
    makeApp: (options) => {
      f.app = options
      const server = new EventEmitter()
      server.listen = (...args) => {
        f.listen = args
        queueMicrotask(() => server.emit('listening'))
      }
      server.address = () => ({ port: 41931 })
      server.close = () => f.cleanup.push('listener')
      server.closeAllConnections = () => f.cleanup.push('connections')
      f.server = server
      return server
    },
  })
  t.after(() => f.host.close())
  return f
}

test('start requires fresh consent for the same private origin, and check never returns CLI paths', async (t) => {
  const f = fixture(t)
  const { action } = f.host
  assert.deepEqual(await action(check), { state: 'ready', origin })
  for (const confirmed of [false, undefined, 'true']) await assert.rejects(action({ ...start, confirmed }))
  await assert.rejects(action({ ...start, origin: 'https://other.test-net.ts.net' }))
  f.network.discover = async () => ({ ...target, state: 'busy' })
  await assert.rejects(action(start))
  await assert.rejects(action({ action: 'approve', code: '123456' }))
  assert.equal(f.server, undefined)
  assert.equal(f.launch, undefined)
  assert.equal(f.host.active(), false)
})

test('only a protected loopback listener is shared and notifications follow approval, redemption and stop', async (t) => {
  const f = fixture(t)
  const { action, notify } = f.host
  const pairingState = { state: 'pairing', origin, expires: f.now + 5 * minute }
  assert.deepEqual(await action(start), pairingState)
  assert.deepEqual(f.listen, [0, '127.0.0.1'])
  assert.equal(f.launch.port, 41931)
  assert.equal(f.launch.bin, target.bin)
  assert.equal(f.probe.url, origin)
  assert.ok(f.probe.signal instanceof AbortSignal)
  assert.equal(f.app.origin, origin)
  assert.equal(f.pushOrigin, origin)
  assert.match(f.app.secret, /^[a-f0-9]{64}$/)
  const { pairing, secret } = f.app
  assert.notEqual(secret, pairing.id)
  await assert.rejects(action(start))
  const { code, ticket } = pairing.request()
  await assert.rejects(action({ action: 'approve', code: ticket }))
  assert.deepEqual(await action({ action: 'approve', code }), { ...pairingState, approved: true })
  notify('pending')
  assert.equal(pairing.poll(ticket), true)
  assert.deepEqual(await action(check), { state: 'paired', origin, expires: f.now + week })
  notify('paired')
  const old = f.launch
  assert.deepEqual(await action(stop), { state: 'off' })
  assert.equal(old.signal.aborted, true)
  assert.equal(pairing.paired(), false)
  notify('stopped')
  assert.deepEqual(f.notifications, ['paired'])
  assert.deepEqual(f.cleanup, ['devices', 'devices', 'listener', 'connections', 'devices', 'push'])
  await action(start)
  assert.notEqual(f.app.secret, secret)
  assert.notEqual(f.app.pairing.id, pairing.id)
  old.onExit()
  assert.equal(f.host.active(), true)
  f.host.close()
  f.host.close()
  assert.equal(f.host.active(), false)
  await assert.rejects(action(check))
  assert.equal(f.cleanup.filter((x) => x === 'listener').length, 2)
})

test('a slow readiness check cannot disclose pairing until HTTPS routes to this listener', async (t) => {
  const f = fixture(t)
  const slow = Promise.withResolvers(),
    probing = Promise.withResolvers(),
    finish = Promise.withResolvers()
  const { action } = f.host
  f.network.discover = () => slow.promise
  const checking = action(check)
  f.network.discover = async () => target
  f.network.probe = () => {
    probing.resolve()
    return finish.promise
  }
  const starting = action(start)
  await probing.promise
  slow.resolve(target)
  const observed = await checking
  const concurrent = await action(check)
  await assert.rejects(action({ action: 'approve', code: f.app.pairing.request().code }))
  finish.resolve({ id: f.app.pairing.id })
  assert.equal((await starting).state, 'pairing')
  assert.deepEqual(concurrent, { state: 'starting' })
  assert.deepEqual(observed, { state: 'starting' })
})

test('an HTTPS response from a different listener cannot complete startup', async (t) => {
  const f = fixture(t)
  let probes = 0
  f.network.probe = async () => ({ id: ++probes === 1 ? 'another listener' : f.app.pairing.id })
  assert.equal((await f.host.action(start)).state, 'pairing')
  assert.equal(probes, 2)
})

test('stop during verification prevents a late HTTPS response from reviving the listener', async (t) => {
  const f = fixture(t)
  const probing = Promise.withResolvers(),
    finish = Promise.withResolvers()
  f.network.probe = () => {
    probing.resolve()
    return finish.promise
  }
  const rejected = assert.rejects(f.host.action(start), /verify private HTTPS/)
  await probing.promise
  await f.host.action(stop)
  finish.resolve({ id: f.app.pairing.id })
  await rejected
  assert.equal(f.host.active(), false)
  assert.equal(f.launch.signal.aborted, true)
  assert.equal(f.app.pairing.expired(), true)
})

test('closing during discovery prevents listener creation', async (t) => {
  const f = fixture(t)
  const slow = Promise.withResolvers()
  f.network.discover = () => slow.promise
  const rejected = assert.rejects(f.host.action(start))
  f.host.close()
  slow.resolve(target)
  await rejected
  assert.equal(f.server, undefined)
  assert.equal(f.launch, undefined)
})

test('a failed launch, listener error or unexpected Serve exit closes both services exactly once', async (t) => {
  for (const event of ['failed launch', 'listener error', 'exit']) {
    const f = fixture(t)
    if (event === 'failed launch') {
      f.network.start = () => {
        throw Error('private diagnostics')
      }
      await assert.rejects(
        f.host.action(start),
        (error) => error.expose && !error.message.includes('private diagnostics'),
      )
    } else {
      await f.host.action(start)
      if (event === 'exit') f.launch.onExit()
      else f.server.emit('error', Error('private diagnostics'))
      assert.equal(f.launch.signal.aborted, true)
    }
    assert.equal(f.host.active(), false)
    f.host.close()
    assert.deepEqual(f.cleanup, ['devices', 'listener', 'connections', 'devices', 'push'])
  }
})

test('expired unclaimed access automatically shuts down the private listener', async (t) => {
  const f = fixture(t)
  t.mock.timers.enable({ apis: ['setInterval'] })
  await f.host.action(start)
  f.now += 5 * minute
  t.mock.timers.tick(1000)
  assert.equal(f.host.active(), false)
  assert.equal(f.launch.signal.aborted, true)
})
