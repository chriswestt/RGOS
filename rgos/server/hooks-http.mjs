// Incoming automation has no app session and grants no access to any
// response, chat or account. Match the raw request target before URL parsing.
const routineId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/
const keyFormat = /^rgwh_[A-Za-z0-9_-]{43}$/
const maxBody = 32 * 1024
const permittedStatuses = new Set([200, 202, 400, 401, 409, 429, 503])
const localAddresses = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

function machine(req) {
  const h = req.headersDistinct
  if (
    req.method !== 'POST' ||
    !localAddresses.has(req.socket.remoteAddress) ||
    h.origin ||
    h.cookie ||
    h.referer ||
    h['x-csrf-token']
  )
    return false
  // Node fetch sends Sec-Fetch-Mode: cors even on a server. Browser
  // deliveries have Origin and/or additional Fetch Metadata headers.
  return Object.keys(h).every(
    (name) =>
      !name.startsWith('sec-fetch-') ||
      (name === 'sec-fetch-mode' && h[name].length === 1 && h[name][0] === 'cors'),
  )
}

async function body(req) {
  const data = Buffer.alloc(maxBody)
  const timer = setTimeout(() => req.destroy(), 10000).unref()
  try {
    let bytes = 0
    for await (const part of req.iterator({ destroyOnReturn: false })) {
      if (bytes + part.length > maxBody) return { status: 413 }
      bytes += part.copy(data, bytes)
    }
    if (!req.complete) return { status: 400 }
    const value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(data.subarray(0, bytes)))
    if (!value || Array.isArray(value) || typeof value !== 'object') return { status: 400 }
    return { value }
  } catch {
    return { status: 400 }
  } finally {
    clearTimeout(timer)
  }
}

export function createHookReceiver(runtime) {
  // Each app instance has a bounded failure budget per target. A noisy
  // sender cannot consume an unrelated routine's budget or block rotation.
  const failures = new Map()
  const pending = new Map()
  let reading = 0
  return async (req) => {
    const id = req.url.slice('/api/hooks/'.length)
    if (!routineId.test(id) || !machine(req)) return 403
    const h = req.headersDistinct
    const now = performance.now()
    const attempts = failures.get(id)
    if (attempts?.until <= now) failures.delete(id)
    else if (attempts?.count >= 24) return 429
    const authorization = h.authorization?.length === 1 ? h.authorization[0] : ''
    const key = authorization.slice(7)
    try {
      if (
        !authorization.startsWith('Bearer ') ||
        !keyFormat.test(key) ||
        runtime.checkWebhook?.(id, key) !== true
      ) {
        if (!failures.has(id)) {
          if (failures.size >= 256) failures.delete(failures.keys().next().value)
          failures.set(id, { count: 0, until: now + 60000 })
        }
        failures.get(id).count++
        return 401
      }
    } catch {
      return 503
    }
    if (
      h['content-type']?.length !== 1 ||
      !/^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/i.test(h['content-type'][0]) ||
      h['content-encoding'] ||
      h.trailer
    )
      return 415
    if (Number(req.headers['content-length']) > maxBody) return 413
    if (reading >= 16 || pending.get(id) >= 4) return 429
    pending.set(id, (pending.get(id) || 0) + 1)
    reading++
    try {
      const { value, status } = await body(req)
      if (status) return status
      if (req.rawTrailers.length) return 400
      // The runtime rechecks the key and current approval in the same
      // transaction that deduplicates and records the event.
      const result = await runtime.deliverWebhook(id, key, value)
      return permittedStatuses.has(result?.status) ? result.status : 503
    } catch {
      return 503
    } finally {
      reading--
      const count = pending.get(id) - 1
      if (count) pending.set(id, count)
      else pending.delete(id)
    }
  }
}

// Only the normal signed-in owner route can mint a key. Never pass through
// arbitrary exceptions, extra fields or a malformed secret from the worker.
export async function issueHookKey(runtime, data) {
  const invalid = { status: 400, body: { error: 'Review the current webhook and confirm key creation.' } }
  if (
    Object.keys(data).length !== 3 ||
    data.confirmed !== true ||
    typeof data.id !== 'string' ||
    !routineId.test(data.id) ||
    !Number.isSafeInteger(data.revision) ||
    data.revision < 1
  )
    return invalid
  try {
    const { key, revision } = await runtime.issueWebhook(data)
    if (typeof key === 'string' && keyFormat.test(key) && Number.isSafeInteger(revision) && revision > 0)
      return { status: 200, body: { key, revision } }
  } catch (error) {
    if (error?.expose && error.code !== 'low_storage') return invalid
  }
  return {
    status: 503,
    body: { error: 'Could not confirm key creation. Reopen the webhook and check storage.' },
  }
}
