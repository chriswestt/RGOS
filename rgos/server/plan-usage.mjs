// Subscription windows belong to one signed-in worker. Keep only short-lived
// numeric receipts. A failed probe must not change billing or quota holds.
import { PROVIDERS, loginProfile, validModelId } from './providers.mjs'
import { readChatGPTUsage } from './usage-chatgpt.mjs'
import { readClaudeUsage } from './usage-claude.mjs'
import { readOtherUsage } from './usage-other.mjs'

const readers = {
  claude: readClaudeUsage,
  chatgpt: readChatGPTUsage,
  gemini: readOtherUsage,
  grok: readOtherUsage,
}
const unavailable = () => ({ windows: [] })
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
  let closed = false
  function clear(id) {
    const item = cache.get(id)
    cache.delete(id)
    item?.controller.abort()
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
    const source = JSON.stringify([settings.RGOS_AUTH_DIR, settings[key + '_BIN'], settings[key + '_MODEL']])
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
    clear,
    close() {
      closed = true
      for (const id of cache.keys()) clear(id)
    },
  }
}
