// Subscription windows belong to one signed-in worker. Keep only short-lived
// numeric receipts. A failed probe must not change billing or quota holds.
import { PROVIDERS, loginProfile, probeSignIn, validModelId } from './providers.mjs'
import { readChatGPTIdentity, readChatGPTUsage } from './usage-chatgpt.mjs'
import { readClaudeUsage } from './usage-claude.mjs'
import { readOtherUsage } from './usage-other.mjs'

const readers = {
  claude: readClaudeUsage,
  chatgpt: readChatGPTUsage,
  gemini: readOtherUsage,
  grok: readOtherUsage,
}
const unavailable = () => ({ windows: [] })
const tiers = {
  claude: ['Pro', 'Max', 'Ultra'],
  chatgpt: ['Free', 'Go', 'Plus', 'Pro', 'ProLite', 'Team', 'Business', 'Enterprise', 'Edu'],
}
// Only a recognized tier and a plain address can reach the owner's tooltip.
// Neither belongs in a chat snapshot, the usage cache or diagnostics.
export function publicIdentity(id, value) {
  if (typeof id !== 'string' || !Object.hasOwn(tiers, id)) return {}
  const { email, plan } = value ?? {}
  const tier = tiers[id].find((name) => plan === name || plan === name.toLowerCase() ||
    (name === 'ProLite' && (plan === 'pro_lite' || plan === 'proLite')))
  const address =
    typeof email === 'string' &&
    email.length <= 254 &&
    !email.includes('..') &&
    /^[a-z0-9_+%-][a-z0-9._+%-]{0,63}(?<!\.)@(?:[a-z0-9][a-z0-9-]{0,62}(?<!-)\.)+[a-z]{2,63}$/i.test(email)
  return { ...(address && { email }), ...(tier && { plan: tier }) }
}
const named = new Set([
  '5 hours',
  'Weekly',
  'Monthly',
  'Daily',
  'Primary',
  'Secondary',
  'Session',
  'Weekly · Sonnet',
  'Weekly · Opus',
  'Weekly · Fable',
])
export function publicUsage(value, now = Date.now()) {
  if (
    !value ||
    !Array.isArray(value.windows) ||
    !Number.isSafeInteger(value.checkedAt) ||
    value.checkedAt <= 0 ||
    value.checkedAt > now + 5000
  )
    return unavailable()
  const windows = []
  for (const entry of value.windows.slice(0, 12)) {
    if (!entry) continue
    const { label, usedPercent, windowMinutes, resetsAt } = entry
    if (typeof label !== 'string' || !(named.has(label) || /^\d{1,6} (?:min|hours?)$/.test(label))) continue
    if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) continue
    if (
      windowMinutes != null &&
      (!Number.isSafeInteger(windowMinutes) || windowMinutes < 1 || windowMinutes > 525600)
    )
      continue
    if (
      resetsAt != null &&
      (!Number.isSafeInteger(resetsAt) || resetsAt <= now || resetsAt > 8640000000000000)
    )
      continue
    windows.push({
      label,
      usedPercent,
      ...(windowMinutes != null && { windowMinutes }),
      ...(resetsAt != null && { resetsAt }),
    })
  }
  return windows.length ? { windows, checkedAt: value.checkedAt } : unavailable()
}

export function createPlanUsage({
  settingsFor,
  readersById = readers,
  profileFor = loginProfile,
  now = Date.now,
}) {
  const cache = new Map()
  const identityScopes = new Map()
  let closed = false
  function sourceFor(settings, key) {
    return JSON.stringify([settings.RGOS_AUTH_DIR, settings[key + '_BIN'], settings[key + '_MODEL']])
  }
  function clear(id) {
    identityScopes.get(id)?.abort()
    identityScopes.delete(id)
    const item = cache.get(id)
    cache.delete(id)
    item?.controller.abort()
  }
  async function identity(id, signal) {
    if (closed || typeof id !== 'string' || !Object.hasOwn(tiers, id) || signal?.aborted) return {}
    const settings = settingsFor(id)
    const key = 'RGOS_' + id.toUpperCase()
    if (settings[key + '_SUBSCRIPTION_VERIFIED'] !== '1') return {}
    const source = sourceFor(settings, key)
    if (!identityScopes.has(id)) identityScopes.set(id, new AbortController())
    const stop = AbortSignal.any([
      identityScopes.get(id).signal,
      AbortSignal.timeout(12000),
      ...(signal ? [signal] : []),
    ])
    try {
      let result = await probeSignIn(id, settings, stop)
      if (id === 'chatgpt' && !stop.aborted)
        result = await readChatGPTIdentity(await profileFor(id, settings), stop)
      const current = settingsFor(id)
      if (stop.aborted || current[key + '_SUBSCRIPTION_VERIFIED'] !== '1' || sourceFor(current, key) !== source)
        return {}
      return publicIdentity(id, result)
    } catch {
      return {}
    }
  }
  async function usage(id, refresh = false) {
    if (closed || !PROVIDERS.includes(id)) return unavailable()
    const settings = settingsFor(id)
    const key = 'RGOS_' + id.toUpperCase()
    if (settings[key + '_SUBSCRIPTION_VERIFIED'] !== '1' || !validModelId(id, settings[key + '_MODEL'])) {
      clear(id)
      return unavailable()
    }
    // A host can change a configured profile or model independently of
    // the local connection dialog. Don't reuse another profile's work.
    const source = sourceFor(settings, key)
    if (cache.has(id) && cache.get(id).source !== source) clear(id)
    const previous = cache.get(id)
    if (previous?.pending) return previous.pending
    if (previous && now() < previous.until && (!refresh || now() < previous.refreshAfter))
      return publicUsage(previous.value, now())
    const controller = new AbortController()
    const item = { controller, source }
    cache.set(id, item)
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(12000)])
    async function load() {
      try {
        const profile = await profileFor(id, settings)
        if (profile?.id !== id || profile.reason || signal.aborted) return unavailable()
        const windows = await readersById[id](profile, signal)
        if (signal.aborted || cache.get(id) !== item) return unavailable()
        return publicUsage({ windows, checkedAt: now() }, now())
      } catch {
        return unavailable()
      }
    }
    const cancelled = new Promise((resolve) =>
      signal.addEventListener('abort', () => resolve(unavailable()), { once: true }),
    )
    item.pending = Promise.race([load(), cancelled]).then((result) => {
      if (cache.get(id) !== item) return unavailable()
      item.pending = undefined
      item.value = result
      item.until = Math.min(
        now() + (result.windows.length ? 180000 : 30000),
        ...result.windows.map((row) => row.resetsAt ?? Infinity),
      )
      item.refreshAfter = refresh ? now() + 15000 : 0
      return result
    })
    return item.pending
  }
  return {
    usage,
    identity,
    clear,
    close() {
      closed = true
      for (const id of cache.keys()) clear(id)
      for (const id of identityScopes.keys()) clear(id)
    },
  }
}
