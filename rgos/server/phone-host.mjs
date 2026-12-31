import { randomBytes, randomInt } from 'node:crypto'
import { once } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import { createApp } from './http.mjs'
import { phoneNetwork } from './phone-network.mjs'

const token = () => randomBytes(32).toString('hex')
const problem = (message) => Object.assign(Error(message), { expose: true })
const minute = 60000
// The short code is displayed on the phone and entered on the Mac. It is
// never accepted as a credential by the HTTPS service. Only the requesting
// browser has the full-length, one-use ticket that can redeem approval.
export function createPairing({ now = Date.now, signal, clearDevices }) {
  const requests = new Map()
  let deadline = now() + 5 * minute
  let approved,
    pairedUntil = 0
  function expired() {
    return signal.aborted || now() >= deadline
  }
  function paired() {
    return !expired() && pairedUntil > now()
  }
  function clean() {
    if (expired()) throw problem('Start pairing again on your Mac.')
    for (const [ticket, item] of requests) if (item.until <= now()) requests.delete(ticket)
    if (!requests.has(approved)) approved = undefined
  }
  function request() {
    clean()
    if (paired() || approved) throw problem('A phone already has access. Stop sharing on the Mac first.')
    if (requests.size >= 8) throw problem('Too many requests. Wait two minutes and try again.')
    const ticket = token()
    let code
    do {
      code = randomInt(100000, 1000000).toString()
    } while ([...requests.values()].some((item) => item.code === code))
    const until = Math.min(deadline, now() + 2 * minute)
    requests.set(ticket, { code, until })
    return { ticket, code, expiresIn: until - now() }
  }
  function approve(code) {
    clean()
    const match = [...requests].find(([, item]) => item.code === code)
    if (!match || approved || paired()) throw problem('Check the code on your iPhone or request a new one.')
    approved = match[0]
    requests.clear()
    requests.set(...match)
  }
  function poll(ticket) {
    clean()
    if (!requests.has(ticket)) throw problem('Code expired. Request a new code.')
    if (approved !== ticket) return false
    clearDevices()
    requests.clear()
    approved = undefined
    pairedUntil = deadline = now() + 7 * 86400000
    return true
  }
  function logout() {
    pairedUntil = 0
    deadline = now() + 5 * minute
    clearDevices()
  }
  return {
    id: token(),
    expired,
    paired,
    request,
    poll,
    approve,
    logout,
    status() {
      const waiting = requests.get(approved)?.until > now()
      return {
        state: paired() ? 'paired' : 'pairing',
        expires: deadline,
        ...(waiting ? { approved: true } : {}),
      }
    },
  }
}

// Only local, CSRF-checked requests can start the listener and grant access.
// The unprotected desktop listener is never a proxy target.
export function createPhoneHost({
  services,
  network = phoneNetwork(),
  makePush,
  makeApp = createApp,
  now = Date.now,
}) {
  let live,
    starting = false,
    closed = false
  const status = () => (live ? { ...live.pairing.status(), origin: live.origin } : { state: 'off' })
  function stop(instance) {
    if (!instance || live !== instance) return
    live = undefined
    services.changed?.()
    clearInterval(instance.timer)
    instance.abort.abort()
    instance.server?.close()
    instance.server?.closeAllConnections()
    try {
      instance.push?.clearDevices()
    } finally {
      instance.push?.close()
    }
  }
  async function start(data) {
    if (starting || closed || live || data.confirmed !== true)
      throw problem('Check private access on your Mac and try again.')
    starting = true
    let instance
    try {
      const target = await network.discover()
      if (closed || target.state !== 'ready' || target.origin !== data.origin)
        throw problem('Network settings changed. Check again before sharing.')
      const { origin } = target
      const abort = new AbortController()
      const push = makePush(origin)
      const pairing = createPairing({ now, signal: abort.signal, clearDevices: () => push.clearDevices() })
      instance = live = { origin, abort, push, pairing }
      push.clearDevices()
      const server = (instance.server = makeApp({ ...services, origin, secret: token(), push, pairing }))
      server.listen(0, '127.0.0.1')
      await once(server, 'listening', { signal: abort.signal })
      server.on('error', () => stop(instance))
      const port = server.address().port
      await network.start({ ...target, port, signal: abort.signal, onExit: () => stop(instance) })
      // Check that the intended HTTPS hostname routes to this exact listener.
      // Never show a QR code on a best-effort or unverified proxy start.
      const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(20000)])
      for (;;) {
        signal.throwIfAborted()
        let result
        try {
          result = await network.probe(origin, AbortSignal.any([signal, AbortSignal.timeout(4000)]))
        } catch {}
        signal.throwIfAborted()
        if (result?.id === pairing.id) break
        await wait(500, null, { signal })
      }
      instance.timer = setInterval(() => {
        if (pairing.expired()) stop(instance)
      }, 1000)
      instance.timer.unref()
      services.changed?.()
      return status()
    } catch (error) {
      stop(instance)
      if (error?.expose) throw error
      throw problem('Couldn’t verify private HTTPS. Check Tailscale and Serve on the Mac, then retry.')
    } finally {
      starting = false
    }
  }
  async function action(data) {
    if (closed) throw problem('Reopen RGOS to set up access.')
    switch (data?.action) {
      case 'check': {
        if (starting) return { state: 'starting' }
        if (live) return status()
        const { origin, state } = await network.discover()
        if (starting) return { state: 'starting' }
        return live ? status() : { state, origin }
      }
      case 'start':
        return start(data)
      case 'approve':
        if (!live || starting) throw problem('Start private access first.')
        live.pairing.approve(data.code)
        return status()
      case 'stop':
        if (starting && !live) throw problem('Still checking the network. Please try again.')
        stop(live)
        return status()
      default:
        throw problem('Unknown sharing action.')
    }
  }
  return {
    action,
    active: () => !!live,
    notify: (event) => (live?.pairing.paired() ? live.push.notify(event) : undefined),
    close() {
      closed = true
      stop(live)
    },
  }
}
