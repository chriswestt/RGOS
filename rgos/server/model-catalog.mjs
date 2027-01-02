import { loginProfile, readClaudeModels, validModelId } from './providers.mjs'
import { readChatGPTModels } from './usage-chatgpt.mjs'

const efforts = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'])
const codexId = /^(?:gpt-[0-9]|o[0-9]|codex-)[a-z0-9.-]{0,78}$/
const claudeId = /^claude-(opus|sonnet|haiku|fable)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?$/
const title = (text) => text[0].toUpperCase() + text.slice(1)

// Only return recognized first-party model identifiers, never raw descriptions,
// account information, server instructions, or CLI diagnostics.
export function modelVariants(provider, entries) {
  if (!Array.isArray(entries)) return []
  const models = new Map()
  let selected
  for (const item of entries.slice(0, 100)) {
    if (!item || item.hidden === true) continue
    let id, label, levels, fast, preferred, defaultEffort
    if (provider === 'chatgpt') {
      id = item.model
      if (typeof id !== 'string' || !codexId.test(id)) continue
      label = id.replace(/^gpt-/, 'GPT-').replace(/-([a-z])/g, (_, letter) => ' ' + letter.toUpperCase())
      preferred = item.isDefault === true
      levels = Array.isArray(item.supportedReasoningEfforts)
        ? item.supportedReasoningEfforts.map((e) => e?.reasoningEffort)
        : []
      defaultEffort = item.defaultReasoningEffort
      fast = Array.isArray(item.serviceTiers)
        ? item.serviceTiers.some((tier) => ['priority', 'fast'].includes(tier?.id))
        : Array.isArray(item.additionalSpeedTiers) && item.additionalSpeedTiers.includes('fast')
    } else if (provider === 'claude') {
      id = item.resolvedModel
      const model = typeof id === 'string' && claudeId.exec(id)
      if (!model) continue
      label = 'Claude ' + title(model[1]) + ' ' + [model[2], model[3]].filter(Boolean).join('.')
      preferred = item.value === 'default'
      levels = item.supportsEffort && Array.isArray(item.supportedEffortLevels) ? item.supportedEffortLevels : []
      // Claude Fast mode always bills to usage credits on subscriptions.
    } else continue
    if (preferred) selected ??= id
    if (models.has(id) && !preferred) continue
    const supported = [...new Set(levels.filter((level) => efforts.has(level)))]
    models.set(id, {
      id, label,
      ...(supported.length && { efforts: supported }),
      ...(supported.includes(defaultEffort) && { defaultEffort }),
      ...(fast && { fast: true }),
    })
  }
  if (models.size) (models.get(selected) ?? models.values().next().value).default = true
  return [...models.values()]
}

export function validModelOptions(models, options) {
  if (!options || typeof options !== 'object' || Array.isArray(options) ||
    Object.keys(options).some((k) => !['variant', 'effort', 'fast'].includes(k))) return false
  const model = models?.find((item) => item.id === options.variant)
  return !!model && (options.effort === undefined || !!model.efforts?.includes(options.effort)) &&
    (options.fast === undefined || (model.fast === true && typeof options.fast === 'boolean'))
}

// A state read starts discovery in the background. Share one request across
// tabs. Only a send naming a particular variant waits for its metadata.
export function createModelCatalog(settingsFor, changed) {
  const cache = new Map()
  let closed = false
  function clear(id) {
    cache.get(id)?.controller.abort()
    cache.delete(id)
  }
  async function read(id, wait = false) {
    if (closed) return []
    const settings = settingsFor(id)
    const key = 'RGOS_' + id.toUpperCase()
    const model = settings[key + '_MODEL']
    if (settings[key + '_SUBSCRIPTION_VERIFIED'] !== '1') return []
    // The owner selected a specific included model when connecting these clients.
    if (id === 'gemini' || id === 'grok')
      return validModelId(id, model) ? [{ id: model, label: model, default: true }] : []
    const source = JSON.stringify([settings.RGOS_AUTH_DIR, settings[key + '_BIN']])
    if (cache.has(id) && cache.get(id).source !== source) clear(id)
    const previous = cache.get(id)
    if (previous?.pending) return wait ? previous.pending : previous.models
    if (previous && Date.now() < previous.until) return previous.models
    const item = { source, controller: new AbortController(), models: previous?.models ?? [] }
    cache.set(id, item)
    const signal = AbortSignal.any([item.controller.signal, AbortSignal.timeout(8000)])
    async function load() {
      const profile = await loginProfile(id, settings)
      if (profile.reason || signal.aborted) return []
      const probe = id === 'claude' ? readClaudeModels : readChatGPTModels
      return modelVariants(id, await probe(profile, signal))
    }
    item.pending = load().catch(() => []).then((models) => {
      if (cache.get(id) !== item) return []
      item.pending = undefined
      item.until = Date.now() + (models.length ? 300_000 : 30_000)
      if (JSON.stringify(models) !== JSON.stringify(item.models)) {
        item.models = models
        changed()
      }
      return models
    })
    return wait ? item.pending : item.models
  }
  return {
    read,
    clear,
    close() {
      closed = true
      for (const id of cache.keys()) clear(id)
    },
  }
}
