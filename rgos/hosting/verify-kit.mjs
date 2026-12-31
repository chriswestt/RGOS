// Validate one worker, its gateway and its owner key before installation.
// A legacy installation containing other sites must never pass as private.
import { lstatSync, readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { readWorker } from './preflight.mjs'
import { privateIp, validUsername, workerSite } from './site.mjs'

function check(condition) {
  if (!condition) throw Error()
}
function privatePath(file, directory = false) {
  const stat = lstatSync(file)
  check(stat.uid === process.getuid() && !(stat.mode & 0o077))
  if (directory) return check(stat.isDirectory())
  check(stat.isFile() && stat.nlink === 1 && stat.size <= 1024 * 1024)
  return readFileSync(file, 'utf8')
}

try {
  const [root, name] = process.argv.slice(2)
  check(process.argv.length === 4 && validUsername(name))
  for (const part of ['', 'workers', 'access']) privatePath(join(root, part), true)
  check(readdirSync(root).length === 3)
  for (const part of ['workers', 'access']) check(readdirSync(join(root, part)).length === 1)
  const env = readWorker(join(root, 'workers', name + '.env'))
  check(privatePath(join(root, 'access', name)) === env.RGOS_OWNER_KEY + '\n')
  const raw = privatePath(join(root, 'sites.caddy'))
  const ip = /import rgos_worker \d+ \S+ ([0-9.]+)\n/.exec(raw)?.[1]
  check(privateIp(ip))
  const domain = new URL(env.RGOS_ORIGIN).hostname
  check(raw === workerSite(domain, env.RGOS_PORT, ip))
  console.log(env.RGOS_PORT)
} catch {
  console.error('Invalid private worker. Check the single site, owner key and file permissions.')
  process.exitCode = 1
}
