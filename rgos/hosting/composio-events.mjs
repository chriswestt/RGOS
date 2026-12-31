// Optional side process. The Composio signing secret and the worker's
// per-routine keys stay outside the browser, SQLite and process arguments.
import { constants, fstatSync, openSync, readFileSync, closeSync, realpathSync } from 'node:fs'
import { isAbsolute } from 'node:path'
import { request } from 'node:http'
import { pathToFileURL } from 'node:url'
import { credential } from '../server/memory.mjs'
import { createSignedReceiver } from './composio-signed.mjs'

const exact = (obj, keys) =>
  obj &&
  typeof obj === 'object' &&
  !Array.isArray(obj) &&
  Object.keys(obj).length === keys.length &&
  keys.every((k) => Object.hasOwn(obj, k))
const validName = (s, n = 128) =>
  typeof s === 'string' && s.length <= n && /^[a-zA-Z0-9][a-zA-Z0-9._:-]*$/.test(s)
const sensitive =
  /password|(?:^|[._-])auth(?:$|[._-])|authorization|authentication|oauth|cookie|passcode|api[_-]?key|credential|token|secret|private[_-]?key|signature|session|__proto__|prototype|constructor/i
const port = (n) => Number.isInteger(n) && n >= 1024 && n <= 65535
function check(ok) {
  if (!ok) throw Error('Check the private Composio event settings and file permissions.')
}
export function readEventSetup(path) {
  check(typeof path === 'string' && isAbsolute(path) && realpathSync.native(path) === path)
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const s = fstatSync(fd)
    check(
      s.isFile() &&
        s.uid === process.getuid() &&
        !(s.mode & 0o077) &&
        s.nlink === 1 &&
        s.size > 0 &&
        s.size <= 65536,
    )
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd)))
  } finally {
    closeSync(fd)
  }
}
function validate(config) {
  check(exact(config, ['signingSecret', 'owner', 'workerPort', 'listenPort', 'routes']))
  const { signingSecret, owner, workerPort, listenPort, routes } = config
  check(typeof signingSecret === 'string' && /^[!-~]{16,512}$/.test(signingSecret))
  check(
    typeof owner === 'string' &&
      owner.trim() === owner &&
      owner.length > 0 &&
      owner.length <= 128 &&
      !/[\p{Cc}\p{Cs}]/u.test(owner),
  )
  check(port(workerPort) && port(listenPort) && workerPort !== listenPort)
  check(Array.isArray(routes) && routes.length >= 1 && routes.length <= 64)
  const ids = new Set(),
    destinations = new Set()
  let host
  for (const rule of routes) {
    check(exact(rule, ['triggerId', 'accountId', 'event', 'fields', 'url', 'key']))
    check(
      validName(rule.triggerId) &&
        validName(rule.accountId) &&
        validName(rule.event, 64) &&
        !credential(rule.event),
    )
    check(!ids.has(rule.triggerId) && !destinations.has(rule.url))
    ids.add(rule.triggerId)
    destinations.add(rule.url)
    const fields = rule.fields
    check(
      Array.isArray(fields) &&
        fields.length >= 1 &&
        fields.length <= 12 &&
        new Set(fields).size === fields.length,
    )
    for (const field of fields) {
      check(
        typeof field === 'string' &&
          field.length <= 96 &&
          field.split('.').length <= 4 &&
          !sensitive.test(field),
      )
      check(field.split('.').every((k) => /^[A-Za-z0-9_][A-Za-z0-9_-]*$/.test(k)))
    }
    check(typeof rule.key === 'string' && /^rgwh_[A-Za-z0-9_-]{43}$/.test(rule.key))
    const site = typeof rule.url === 'string' && URL.parse(rule.url)
    check(
      site &&
        rule.url === site.origin + site.pathname &&
        /^\/api\/hooks\/[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(site.pathname),
    )
    check(site.origin === 'http://127.0.0.1:' + workerPort || site.protocol === 'https:')
    host ??= site.host
    check(site.host === host)
  }
}

function selectedText(data, fields, secret) {
  const entries = []
  for (const name of fields) {
    let value = data
    for (const part of name.split('.')) {
      if (
        value === null ||
        typeof value !== 'object' ||
        Array.isArray(value) ||
        !Object.hasOwn(value, part)
      ) {
        value = undefined
        break
      }
      value = value[part]
    }
    if ((typeof value === 'string' && value.trim()) || typeof value === 'boolean' || Number.isFinite(value)) {
      const str = String(value)
      if (credential(str) || str.includes(secret) || /[\p{Cs}\0]/u.test(str) || /rgwh_/i.test(str)) return
      entries.push([name, str])
    }
  }
  if (!entries.length) return
  // Bound every field independently. One very long email must not hide the
  // other requested fields or split a Unicode surrogate pair.
  const budget = Math.floor(3998 / entries.length)
  return entries
    .map(([name, value]) => {
      const size = budget - name.length - 3
      const text =
        value.length <= size ? value : value.slice(0, size - 1).replace(/[\uD800-\uDBFF]$/, '') + '…'
      return name + ': ' + text
    })
    .join('\n')
}

function forward(workerPort, rule, body) {
  const site = new URL(rule.url)
  return new Promise((resolve) => {
    // Only talk to the local RGOS worker. Neither DNS nor a redirect can
    // send the routine key to the event source or to a different origin.
    const req = request(
      {
        host: '127.0.0.1',
        port: workerPort,
        path: site.pathname,
        method: 'POST',
        agent: false,
        signal: AbortSignal.timeout(2000),
        headers: {
          host: site.host,
          authorization: 'Bearer ' + rule.key,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
      },
      (res) => {
        res.resume()
        res.on('error', () => resolve(503))
        resolve([200, 202, 400, 409, 429].includes(res.statusCode) ? res.statusCode : 503)
      },
    )
    req.on('error', () => resolve(503))
    req.end(body)
  })
}

export function composioRoute(config) {
  validate(config)
  const { signingSecret, owner, workerPort, routes } = structuredClone(config)
  return async function deliver(payload) {
    if (payload?.type !== 'composio.trigger.message') return 200
    const { metadata: m, data, id } = payload
    if (!m || m.user_id !== owner) return 200
    const route = routes.find(
      (rule) =>
        rule.triggerId === m.trigger_id &&
        rule.accountId === m.connected_account_id &&
        rule.event === m.trigger_slug,
    )
    if (!route) return 200
    if (!validName(id) || credential(id) || !data || typeof data !== 'object' || Array.isArray(data))
      return 400
    const text = selectedText(data, route.fields, signingSecret)
    if (!text) return 400
    return forward(workerPort, route, JSON.stringify({ id, event: route.event, text }))
  }
}
export function composioListener(config) {
  const deliver = composioRoute(config)
  return createSignedReceiver({ secret: config.signingSecret, deliver })
}
async function main() {
  const checkOnly = process.argv[2] === '--check'
  check(process.argv.length === (checkOnly ? 4 : 3))
  const config = readEventSetup(process.argv.at(-1))
  if (checkOnly) {
    validate(config)
    console.log('Composio settings passed local validation. No connections were opened.')
    return
  }
  const server = composioListener(config)
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(config.listenPort, '127.0.0.1', resolve)
  })
  console.log(
    'Composio event receiver listening on http://127.0.0.1:' + config.listenPort + '/composio/events',
  )
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync.native(process.argv[1])).href) {
  process.umask(0o077)
  await main().catch(() => {
    process.exitCode = 1
    console.error('Could not start the Composio receiver. Check the private settings file and local port.')
  })
}
