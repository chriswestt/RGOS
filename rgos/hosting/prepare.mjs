// Generate a single private worker offline. Never overwrite existing setup.
import { randomBytes } from 'node:crypto'
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { readWorker } from './preflight.mjs'

import { privateIp, validUsername, workerSite } from './site.mjs'

const source = realpathSync.native(fileURLToPath(new URL('../../', import.meta.url)))
const maxBytes = 1024 * 1024
const exact = (v, keys) =>
  v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  Object.keys(v).length === keys.length &&
  keys.every((k) => Object.hasOwn(v, k))
function check(condition) {
  if (!condition) throw Error()
}
function argumentsFor(args) {
  const values = new Map()
  for (let i = 0; i < args.length; i += 2) {
    const key = args[i],
      value = args[i + 1]
    check(['--config', '--output'].includes(key) && !values.has(key) && value && !value.startsWith('--'))
    values.set(key, value)
  }
  check(values.has('--config') && values.has('--output'))
  return values
}

function readJson(path) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const file = fstatSync(fd)
    check(file.isFile() && file.size > 0 && file.size <= maxBytes)
    const raw = new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(fd))
    const value = JSON.parse(raw)
    // Reject duplicate fields even if one spelling uses a JSON escape.
    const objects = []
    for (const [token] of raw.matchAll(/"(?:\\.|[^"\\])*"\s*:?|[{}]/g)) {
      if (token === '{') objects.push(new Set())
      else if (token === '}') objects.pop()
      else if (token.endsWith(':')) {
        const key = JSON.parse(token.slice(0, -1))
        check(!objects.at(-1).has(key))
        objects.at(-1).add(key)
      }
    }
    return value
  } finally {
    closeSync(fd)
  }
}

function planFrom(value) {
  check(exact(value, ['domain', 'privateIp', 'username']))
  const { domain, username } = value
  check(
    typeof domain === 'string' &&
      domain.length <= 253 &&
      /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain) &&
      !domain.endsWith('.localhost') &&
      new URL('https://' + domain).hostname === domain,
  )
  check(privateIp(value.privateIp) && validUsername(username))
  return value
}

function destination(path) {
  const target = resolve(path)
  const parent = realpathSync.native(dirname(target))
  const folder = lstatSync(parent)
  check(folder.isDirectory() && (!(folder.mode & 0o022) || folder.mode & 0o1000))
  const output = join(parent, basename(target))
  const location = relative(source, output)
  check(location.startsWith('..' + sep) && !lstatSync(output, { throwIfNoEntry: false }))
  return output
}

const write = (path, text) => writeFileSync(path, text, { mode: 0o600, flag: 'wx', flush: true })

function generate({ domain, privateIp, username }, output) {
  const owner = randomBytes(32).toString('base64url')
  const origin = 'https://' + domain
  const text = "RGOS_PORT=4401\nRGOS_ORIGIN='" + origin + "'\nRGOS_OWNER_KEY='" + owner + "'\n"
  mkdirSync(output, { mode: 0o700 })
  for (const folder of ['workers', 'access']) mkdirSync(join(output, folder), { mode: 0o700 })
  const path = join(output, 'workers', username + '.env')
  write(path, text)
  const env = readWorker(path)
  check(env.RGOS_OWNER_KEY === owner && env.RGOS_ORIGIN === origin)
  write(join(output, 'access', username), owner + '\n')
  // The installer requires all three artifacts. Incomplete kits fail closed.
  write(join(output, 'sites.caddy'), workerSite(domain, env.RGOS_PORT, privateIp))
}

process.umask(0o077)
let notice = 'Usage: node hosting/prepare.mjs --config plan.json --output NEW-DIRECTORY'
try {
  const args = argumentsFor(process.argv.slice(2))
  notice = 'Check the private address, domain and single service username in the public plan.'
  const plan = planFrom(readJson(args.get('--config')))
  notice = 'Use a new output directory outside the source tree with an existing, protected parent.'
  const output = destination(args.get('--output'))
  notice = 'Cannot prepare the private worker. Check storage. Do not install partial output.'
  generate(plan, output)
  console.log('Prepared one private worker. No services started.')
} catch {
  console.error(notice)
  process.exitCode = 1
}
