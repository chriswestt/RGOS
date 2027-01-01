// Read the dedicated systemd credential. No dotenv evaluation, inherited
// billing flags, raw configuration errors, network calls or local-mode fallback.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'
import { parseEnv } from 'node:util'
import { pathToFileURL } from 'node:url'

const allowed = new Set([
  'RGOS_ORIGIN',
  'RGOS_OWNER_KEY',
  'RGOS_PORT',
  'RGOS_OE_URL',
  'RGOS_OE_THREADS',
  'RGOS_PUSH_CONTACT',
  'RGOS_OWNER_COMPUTER',
  'RGOS_AGENT_TURNS',
  'RGOS_AGENT_SLOTS',
  'RGOS_COMPUTER_SOCKET',
  'RGOS_WEB_SOCKET',
  'COMPOSIO_API_KEY',
  'RGOS_COMPOSIO_USER_ID',
])

function requireSafe(value) {
  if (!value) throw Error('Invalid private worker configuration.')
}

function host(value) {
  const url = new URL(value)
  requireSafe(
    url.origin === value &&
      url.protocol === 'https:' &&
      !url.port &&
      /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(
        url.hostname,
      ) &&
      !url.hostname.endsWith('.localhost') &&
      /[a-z]/.test(url.hostname.split('.').at(-1)),
  )
  return url.hostname
}

// systemd may keep ownership of a credential as root and grant its service
// account only a read ACL (the stat group mask is then 040). The ordinary
// on-disk input must still be owner-only. Never accept a generic group file.
export function privateCredential(file, path, uid) {
  if (file.uid === uid && !(file.mode & 0o077)) return true
  return (
    file.uid === 0 &&
    (file.mode & 0o7777) === 0o440 &&
    /^\/run\/credentials\/rgos-worker@[a-z][a-z0-9-]{0,22}\.service\/worker\.env$/.test(path)
  )
}

export function readWorker(path) {
  try {
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
    let raw
    try {
      const file = fstatSync(fd)
      requireSafe(
        file.isFile() &&
          file.nlink === 1 &&
          privateCredential(file, path, process.getuid()) &&
          file.size <= 16384,
      )
      raw = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd))
    } finally {
      closeSync(fd)
    }
    const seen = new Set()
    for (const line of raw.split(/\r?\n/)) {
      if (!line.trim() || line.startsWith('#')) continue
      const name = /^([A-Z_]+)=(?:'[^'\r\n]*'|[0-9]+)$/.exec(line)?.[1]
      requireSafe(allowed.has(name) && !seen.has(name))
      seen.add(name)
    }
    const env = parseEnv(raw)
    requireSafe(seen.size === Object.keys(env).length && !raw.includes('\0'))
    requireSafe(/^[1-9][0-9]{3,4}$/.test(env.RGOS_PORT) && +env.RGOS_PORT >= 4401 && +env.RGOS_PORT <= 65535)
    requireSafe(/^[a-zA-Z0-9_-]{32,128}$/.test(env.RGOS_OWNER_KEY))
    const worker = host(env.RGOS_ORIGIN)
    const privateKeys = [env.RGOS_OWNER_KEY]
    // Personal memory is explicitly scoped to one workspace and one
    // independent credential per chat, with no default destination.
    if (seen.has('RGOS_OE_URL') || seen.has('RGOS_OE_THREADS')) {
      const url = new URL(env.RGOS_OE_URL)
      const loopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)
      requireSafe(url.origin === env.RGOS_OE_URL && url.hostname !== worker)
      requireSafe(url.protocol === 'https:' || (loopback && url.protocol === 'http:'))
      const threads = JSON.parse(env.RGOS_OE_THREADS)
      requireSafe(threads && !Array.isArray(threads) && Object.keys(threads).length)
      const scoped = new Set()
      for (const [id, value] of Object.entries(threads)) {
        const { workspace, key } = value
        requireSafe(
          /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(id) &&
            Object.keys(value).length === 2 &&
            typeof workspace === 'string' &&
            /^[\w.:-]{1,128}$/.test(workspace) &&
            !workspace.includes('..') &&
            workspace !== 'default' &&
            !workspace.endsWith(':default') &&
            !scoped.has(workspace) &&
            typeof key === 'string' &&
            /^[!-~]{16,512}$/.test(key) &&
            !privateKeys.includes(key),
        )
        scoped.add(workspace)
        privateKeys.push(key)
      }
    }
    if (seen.has('RGOS_OWNER_COMPUTER')) requireSafe(env.RGOS_OWNER_COMPUTER === '1')
    if (seen.has('RGOS_AGENT_TURNS')) requireSafe(env.RGOS_AGENT_TURNS === 'off')
    if (seen.has('RGOS_AGENT_SLOTS')) requireSafe(/^[1-8]$/.test(env.RGOS_AGENT_SLOTS))
    for (const name of ['RGOS_COMPUTER_SOCKET', 'RGOS_WEB_SOCKET']) {
      if (!seen.has(name)) continue
      const socket = env[name]
      requireSafe(
        socket.startsWith('/run/') && !socket.endsWith('/') && normalize(socket) === socket && !/\p{Cc}/u.test(socket),
      )
    }
    if (seen.has('COMPOSIO_API_KEY') || seen.has('RGOS_COMPOSIO_USER_ID')) {
      const key = env.COMPOSIO_API_KEY
      const id = env.RGOS_COMPOSIO_USER_ID?.trim()
      requireSafe(
        key &&
          /^[!-~]{1,2048}$/.test(key) &&
          !privateKeys.includes(key) &&
          id &&
          id.length <= 128 &&
          !/\p{Cc}/u.test(env.RGOS_COMPOSIO_USER_ID) &&
          !privateKeys.includes(id) &&
          id !== key,
      )
      env.RGOS_COMPOSIO_USER_ID = id
    }
    if (seen.has('RGOS_PUSH_CONTACT')) {
      const url = new URL(env.RGOS_PUSH_CONTACT)
      requireSafe(['mailto:', 'https:'].includes(url.protocol) && !url.username && !url.password)
    }
    return env
  } catch {
    throw Error(
      'Private worker configuration rejected. Check origins, ports, credentials and file ownership.',
    )
  }
}

async function main() {
  process.umask(0o077)
  if (process.argv[2] === '--check' && process.argv.length === 4) {
    const env = readWorker(process.argv[3])
    console.log('Valid worker on port ' + env.RGOS_PORT)
    return
  }
  const { CREDENTIALS_DIRECTORY: credentials, HOME: home } = process.env
  requireSafe(
    process.argv.length === 2 && isAbsolute(credentials) && isAbsolute(home) && process.getuid() !== 0,
  )
  const state = lstatSync(home)
  requireSafe(state.isDirectory() && state.uid === process.getuid() && !(state.mode & 0o077))
  const env = readWorker(join(credentials, 'worker.env'))
  for (const name of Object.keys(process.env)) {
    if (/^(RGOS_|COMPOSIO_)/.test(name)) delete process.env[name]
  }
  delete process.env.CREDENTIALS_DIRECTORY
  Object.assign(process.env, env, { RGOS_DATA_DIR: join(home, 'data') })
  await import('../server/index.mjs')
}
if (process.argv[1] && import.meta.url === pathToFileURL(realpathSync.native(process.argv[1])).href) {
  main().catch(() => {
    console.error(
      'Private worker could not start. Check its service account, credential, code and private state directory.',
    )
    process.exitCode = 1
  })
}
