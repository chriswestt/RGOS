// One private worker owns all these sessions. Public list handles are random,
// independent of the cookie, CSRF token, draft key and export scope.
import { randomBytes, randomUUID } from 'node:crypto'

const lifetime = 7 * 86400000
const maximum = 32
const randomToken = () => randomBytes(32).toString('hex')
const classes = [
  [/iPhone|iPod/i, 'iPhone'],
  [/iPad|Macintosh.*Mobile\//i, 'iPad'],
  [/Android/i, 'Android'],
  [/Macintosh|Mac OS X/i, 'Mac'],
  [/Windows/i, 'Windows'],
  [/CrOS/i, 'ChromeOS'],
  [/Linux/i, 'Linux'],
]
const clients = [
  [/Edg(?:A|iOS)?\//i, 'Edge'],
  [/Firefox\/|FxiOS\//i, 'Firefox'],
  [/OPR\//i, 'Opera'],
  [/Chrome\/|CriOS\//i, 'Chrome'],
  [/Safari\//i, 'Safari'],
]
function device(agent) {
  const ua = typeof agent === 'string' ? agent.slice(0, 512) : ''
  const platform = classes.find(([test]) => test.test(ua))?.[1]
  const browser = clients.find(([test]) => test.test(ua))?.[1] || 'Browser'
  return platform ? browser + ' on ' + platform : browser
}

export function createSessions({ expire, paired = false }) {
  const rows = new Map()
  const get = (token) => rows.get(token)
  function close(token) {
    const row = get(token)
    if (!row) return
    rows.delete(token)
    clearTimeout(row.timer)
    row.readers.abort()
    for (const stream of row.streams) stream.end()
    for (const res of row.transfers) if (res.headersSent && !res.writableEnded) res.destroy()
    expire(row)
  }
  function clear() {
    for (const token of rows.keys()) close(token)
  }
  function prune() {
    const now = Date.now()
    for (const [token, row] of rows) if (row.expires <= now) close(token)
  }
  function create(previous, agent) {
    if (paired) clear()
    else prune()
    close(previous)
    if (rows.size >= maximum) return
    const token = randomToken()
    const now = Date.now()
    // Concurrent logins on identical browsers still need distinct labels
    // in the list, confirmation and accessible sign-out button names.
    const base = device(agent)
    const labels = new Set(Array.from(rows.values(), (row) => row.label))
    let label = base
    for (let i = 2; labels.has(label); i++) label = base + ' · ' + i
    const timer = setTimeout(() => close(token), lifetime)
    timer.unref()
    rows.set(token, {
      id: randomUUID(),
      scope: randomToken(),
      csrf: randomToken(),
      label,
      createdAt: now,
      lastSeenAt: now,
      expires: now + lifetime,
      readers: new AbortController(),
      streams: new Set(),
      transfers: new Set(),
      timer,
    })
    return token
  }
  function list(current) {
    prune()
    return [...rows.values()]
      .map(({ id, label, createdAt, lastSeenAt, expires }) => ({
        id,
        label,
        createdAt,
        lastSeenAt,
        expiresAt: expires,
        current: current.id === id,
      }))
      .sort((a, b) => Number(b.current) - Number(a.current) || b.lastSeenAt - a.lastSeenAt)
  }
  function revoke(current, data) {
    const ids = data.ids
    if (
      data.confirmed !== true ||
      Object.keys(data).length !== 2 ||
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length >= maximum ||
      ids.some((id) => typeof id !== 'string' || id === current.id || !/^[a-f0-9-]{36}$/.test(id)) ||
      new Set(ids).size !== ids.length
    )
      return { status: 400, body: { error: 'Review the other logins and confirm sign out.' } }
    prune()
    const targets = [...rows].filter(([, row]) => ids.includes(row.id))
    // A closed or refreshed login invalidates the whole reviewed selection.
    if (targets.length !== ids.length || current.expires <= Date.now())
      return { status: 409, body: { error: 'The signed-in devices changed. Refresh and review them again.' } }
    for (const [token] of targets) close(token)
    return { status: 200, body: { removed: targets.length } }
  }
  function owner(endpoint) {
    if (endpoint)
      for (const row of rows.values()) if (row.endpoint === endpoint && row.expires > Date.now()) return row
  }
  return { get, create, close, clear, list, revoke, owner }
}

// A dedicated worker has a single owner key. Do not trust spoofable forwarded
// addresses or create an unbounded table of unsuccessful login attempts.
export function loginThrottle(clock = () => performance.now()) {
  let failures = 0,
    until = 0
  function wait() {
    const now = clock()
    if (now >= until) failures = 0
    return failures < 10 ? 0 : Math.ceil((until - now) / 1000)
  }
  return {
    wait,
    failed() {
      if (!failures) until = clock() + 60000
      failures++
    },
    success() {
      failures = 0
    },
  }
}
