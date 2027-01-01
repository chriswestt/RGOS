import { PROVIDERS } from './providers.mjs'
import { validVisionRequest } from './vision.mjs'

// A worker serves one owner with one enabled subscription per provider.
// Keep one timestamp per route. A sign-in probe cannot tell us whether an
// allowance has reset, and no provider exposes a common, reliable reset time.
export function createAllowances(db, runWithFallback, notify) {
  db.exec(`CREATE TABLE IF NOT EXISTS provider_allowances (
    provider TEXT PRIMARY KEY, since INTEGER NOT NULL, held INTEGER NOT NULL CHECK(held IN (0,1)))`)
  const rows = db.prepare('SELECT provider,since,held FROM provider_allowances').all()
  const save = db.prepare(`INSERT INTO provider_allowances VALUES(?,?,?)
    ON CONFLICT(provider) DO UPDATE SET since=excluded.since,held=excluded.held`)
  const routes = new Map(
    PROVIDERS.map((id) => {
      const row = rows.find((item) => item.provider === id)
      return [id, { since: row?.since ?? 0, held: !!row?.held, account: 0 }]
    }),
  )
  const queued = db.prepare("SELECT id FROM jobs WHERE runId=? AND state='queued'")
  const retries = new Map()
  let closed = false

  function update(id, held, accountChanged = false) {
    const route = routes.get(id)
    if (!route || closed) throw invalid()
    // Keep the last issued value across clears, clock corrections and
    // restart. An old Settings tab must never release a newer hold.
    const since = held ? Math.max(route.since + 1, Date.now()) : route.since
    if (held || route.held) save.run(id, since, Number(held))
    if (accountChanged) route.account++
    route.since = since
    route.held = held
    const event = { type: 'allowance', provider: id }
    notify(event)
    return event
  }
  function invalid() {
    return Object.assign(Error('This usage limit has changed. Refresh your connections and try again.'), {
      expose: true,
      status: 400,
      statusCode: 400,
    })
  }

  // Capture the generation the owner could see at Resume. A retry never
  // reopens a provider for another job, a later handoff or the next step.
  function snapshot(resume) {
    const versions = new Map()
    for (const [id, route] of routes)
      versions.set(id, { account: route.account, retry: resume && route.held ? route.since : undefined })
    return versions
  }
  function preflight(order, versions, signal) {
    if (!Array.isArray(order) || order.some((id) => !routes.has(id)))
      throw Object.assign(Error(), { code: 'failed' })
    const live = () => !closed && !signal?.aborted
    const current = (id) => live() && routes.has(id) && routes.get(id).account === versions.get(id).account
    const available = (id) => {
      const route = routes.get(id)
      return current(id) && (!route.held || route.since === versions.get(id).retry)
    }
    // Keep the original permissions and requested model outside this
    // filtered list. A skipped first choice still needs a substitution label.
    const candidates = order.filter(available)
    if (!candidates.length) {
      const held = order.some((id) => current(id) && routes.get(id).held)
      throw Object.assign(Error(), { code: held ? 'quota' : 'restricted', skipped: true })
    }
    return { candidates, live, current, available }
  }
  async function run(order, prompt, hooks = {}, versions = snapshot(false)) {
    if (!validVisionRequest(order, hooks.image, hooks.images))
      throw Object.assign(Error(), { code: 'restricted' })
    const { candidates, live, current, available } = preflight(order, versions, hooks.signal)
    const permitted = (id) =>
      candidates.includes(id) && available(id) && (!hooks.permitted || hooks.permitted(id))
    let reported = false
    let result
    try {
      result = await runWithFallback(candidates, prompt, {
        ...hooks,
        // The first attempt can be slow. Another task may have exhausted
        // this fallback or the owner may have switched accounts meanwhile.
        permitted,
        onAttempt(attempt) {
          if (!live()) return
          reported = true
          // Account replacement invalidates the old result. Keep terminal
          // refusals terminal, even while the owner changes a connection.
          if (!current(attempt.provider) && !['denied', 'failed'].includes(attempt.status))
            throw Object.assign(Error(), { code: 'restricted' })
          if (attempt.status === 'quota' && candidates.includes(attempt.provider))
            update(attempt.provider, true)
          return hooks.onAttempt?.(attempt)
        },
      })
    } catch (error) {
      // Alternate single-route adapters may throw directly. With multiple
      // candidates there is no safe way to infer which one was exhausted.
      if (!reported && candidates.length === 1 && error?.code === 'quota' && current(candidates[0]))
        update(candidates[0], true)
      throw error
    }
    const id = result?.provider
    if (!candidates.includes(id)) throw Object.assign(Error(), { code: 'failed' })
    if (!current(id)) throw Object.assign(Error(), { code: 'restricted' })
    const route = routes.get(id)
    if (
      route.held &&
      route.since === versions.get(id).retry &&
      typeof result.text === 'string' &&
      result.text.trim() &&
      result.text.length <= 64000 &&
      !result.text.includes('\0') &&
      permitted(id)
    )
      update(id, false)
    return result
  }

  return {
    run,
    preflight,
    // A one-off image approval expires if an account changes or a new
    // limit arrives during upload, even if later cleared on another device.
    approval(id) {
      const route = routes.get(id)
      if (!route || route.held || closed) return () => false
      const { account, since } = route
      return () => !closed && !route.held && route.account === account && route.since === since
    },
    resume(runId) {
      const versions = snapshot(true)
      for (const { id } of queued.all(runId)) retries.set(id, { runId, versions })
    },
    begin(jobId) {
      const retry = retries.get(jobId)
      retries.delete(jobId)
      return retry?.versions ?? snapshot(false)
    },
    stop(runId) {
      for (const [id, retry] of retries) if (retry.runId === runId) retries.delete(id)
    },
    subscriptionChanged: (id) => update(id, false, true),
    // False once the owner has switched the account a running turn started on.
    sameAccount: (id, versions) => !closed && routes.has(id) && routes.get(id).account === versions.get(id)?.account,
    releaseAllowance(id, since) {
      const route = routes.get(id)
      if (!route?.held || route.since !== since) throw invalid()
      return update(id, false)
    },
    decorate(providers) {
      const result = { ...providers }
      for (const [id, route] of routes) {
        if (route.held && providers[id]) result[id] = { ...providers[id], quotaHold: { since: route.since } }
      }
      return result
    },
    close() {
      closed = true
      retries.clear()
    },
  }
}
