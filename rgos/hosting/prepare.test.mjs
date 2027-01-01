import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { readWorker } from './preflight.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const text = (path) => readFileSync(path, 'utf8')
const example = JSON.parse(text(join(root, 'hosting', 'plan.example.json')))
const retired = 'retired-key-must-never-appear'

function fixture(t) {
  const home = mkdtempSync(join(tmpdir(), 'rgos-hosting-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const output = join(home, 'private')
  const config = join(home, 'config.json')
  const secrets = [retired]
  function spawn(cmd, args) {
    const result = spawnSync(cmd, args, {
      encoding: 'utf8',
      cwd: root,
      env: {
        HOME: home,
        PATH: process.env.PATH,
        TMPDIR: home,
        RGOS_OWNER_KEY: retired,
        RGOS_WORK_BOARD: retired,
        RGOS_OE_TEAM: retired,
      },
    })
    assert.ifError(result.error)
    const logs = result.stdout + result.stderr
    for (const value of secrets) assert(!logs.includes(value))
    return { logs, status: result.status }
  }
  function run(plan = example, opts = []) {
    writeFileSync(config, typeof plan === 'string' ? plan : JSON.stringify(plan))
    return spawn(process.execPath, ['hosting/prepare.mjs', '--config', config, '--output', output, ...opts])
  }
  function reject(plan, opts) {
    assert.notEqual(run(plan, opts).status, 0)
    assert(!existsSync(output))
  }
  const dry = (...users) => spawn('bash', ['hosting/install.sh', output, ...users])
  return { home, output, secrets, spawn, run, reject, dry }
}

test('worker accepts optional agent settings and only computer sockets under /run/', (t) => {
  const f = fixture(t)
  assert.equal(f.run().status, 0)
  const file = join(f.output, 'workers', example.username + '.env')
  const base = text(file)
  const read = (settings) => {
    writeFileSync(file, base + '\n' + settings + '\n')
    return readWorker(file)
  }
  for (const slots of [1, 8]) {
    const socket = '/run/rgos-computer/exec.sock'
    const env = read(`RGOS_AGENT_TURNS='off'\nRGOS_AGENT_SLOTS=${slots}\nRGOS_COMPUTER_SOCKET='${socket}'\nRGOS_WEB_SOCKET='/run/rgos-web/web.sock'`)
    assert.equal(env.RGOS_AGENT_TURNS, 'off')
    assert.equal(env.RGOS_AGENT_SLOTS, String(slots))
    assert.equal(env.RGOS_COMPUTER_SOCKET, socket)
  }
  for (const line of [
    "RGOS_AGENT_TURNS='on'",
    'RGOS_AGENT_TURNS=0',
    'RGOS_AGENT_SLOTS=0',
    'RGOS_AGENT_SLOTS=9',
    "RGOS_AGENT_SLOTS='1.5'",
    "RGOS_COMPUTER_SOCKET='run/exec.sock'",
    "RGOS_WEB_SOCKET='/tmp/web.sock'",
    "RGOS_COMPUTER_SOCKET='/run/'",
    "RGOS_COMPUTER_SOCKET='/tmp/exec.sock'",
    "RGOS_COMPUTER_SOCKET='/run/../tmp/exec.sock'",
  ]) assert.throws(() => read(line), /configuration rejected/, line)
})

test('fresh kits contain one worker, owner access file and private HTTPS route', (t) => {
  const owners = new Set()
  for (const username of [example.username, 'personal-host']) {
    const f = fixture(t)
    const result = f.run({ ...example, username })
    assert.equal(result.status, 0, result.logs)
    const files = readdirSync(f.output, { recursive: true }).sort()
    assert.deepEqual(files, [
      'access',
      'access/' + username,
      'sites.caddy',
      'workers',
      'workers/' + username + '.env',
    ])
    for (const item of ['', ...files]) {
      const path = join(f.output, item)
      const stat = lstatSync(path)
      assert.equal(stat.uid, process.getuid())
      assert.equal(stat.mode & 0o777, stat.isDirectory() ? 0o700 : 0o600)
      if (stat.isFile()) assert(!text(path).includes(retired))
    }
    const owner = text(join(f.output, 'access', username)).trim()
    assert.match(owner, /^[a-zA-Z0-9_-]{43}$/)
    assert(!owners.has(owner))
    owners.add(owner)
    f.secrets.push(owner)
    assert(!result.logs.includes(owner))
    const worker = join(f.output, 'workers', username + '.env')
    const { RGOS_OWNER_KEY, ...settings } = readWorker(worker)
    assert(RGOS_OWNER_KEY === owner)
    assert.deepEqual(settings, {
      RGOS_ORIGIN: 'https://rgos.example.org',
      RGOS_PORT: '4401',
    })
    assert.equal(
      text(join(f.output, 'sites.caddy')),
      'https://rgos.example.org {\n  import rgos_worker 4401 rgos.example.org 100.100.1.2\n}\n',
    )
    const dry = f.dry(username)
    assert.equal(dry.status, 0, dry.logs)
    assert.match(dry.logs, /Dry run only/)
    assert.notEqual(f.run().status, 0)
    assert.equal(text(join(f.output, 'access', username)).trim(), owner)
    const key = 'synthetic-key-not-for-logs'
    f.secrets.push(key)
    writeFileSync(
      worker,
      text(worker) +
        "COMPOSIO_API_KEY='" +
        key +
        "'\nRGOS_COMPOSIO_USER_ID='private'\nRGOS_OWNER_COMPUTER=1\n",
    )
    assert.equal(f.dry(username).status, 0)
  }
})

test('dry run rejects extra users, stale access files, altered gateway routes and linked credentials', (t) => {
  const f = fixture(t)
  assert.equal(f.run().status, 0)
  const account = example.username
  const site = join(f.output, 'sites.caddy')
  const worker = join(f.output, 'workers', account + '.env')
  const access = join(f.output, 'access', account)
  const key = text(access)
  f.secrets.push(key.trim())
  for (const users of [[], ['other'], [account, 'other'], ['..'], ['gateway']])
    assert.notEqual(f.dry(...users).status, 0)
  const rejected = () => assert.notEqual(f.dry(account).status, 0)
  const original = text(site)
  for (const bad of [
    original + 'extra',
    original.replace('4401', '4402'),
    original.replace(example.privateIp, '0.0.0.0'),
    original.replace(example.domain, 'other.invalid'),
    original + original,
  ]) {
    writeFileSync(site, bad)
    rejected()
  }
  writeFileSync(site, original)
  writeFileSync(access, 'wrong\n')
  rejected()
  writeFileSync(access, key)
  chmodSync(access, 0o644)
  rejected()
  chmodSync(access, 0o600)
  const link = join(f.home, 'linked')
  linkSync(worker, link)
  rejected()
  rmSync(link)
  const extra = join(f.output, 'workers/other.env')
  writeFileSync(extra, text(worker))
  rejected()
  rmSync(extra)
  assert.equal(f.dry(account).status, 0)
  mkdirSync(join(f.output, 'board'))
  rejected()
})

test('only public host details accepted and no retired credentials loaded', (t) => {
  const f = fixture(t)
  for (const domain of [
    'example.org\n{',
    'example.org/portal',
    '127.0.0.1',
    'bad.localhost',
    '*.*.org',
    'a..org',
    '-bad.example.org',
    'ok-.org',
  ])
    f.reject({ ...example, domain })
  for (const privateIp of [
    '8.8.8.8',
    '0.0.0.0',
    '::1',
    '100.63.255.255',
    '100.128.0.0',
    '172.32.1.1',
    '192.0.2.1',
    '10.0.0.1\n',
    '10.0.0.256',
    '10.0.0.1:443',
  ])
    f.reject({ ...example, privateIp })
  for (const username of [
    'board',
    'engine',
    'gateway',
    'tasks',
    'knowledge',
    'OWNER',
    '1user',
    'o-x-',
    'a'.repeat(24),
    '../../owner',
  ])
    f.reject({ ...example, username })
  f.reject({ ...example, secret: retired })
  f.reject({ ...example, members: [] })
  f.reject({
    domain: example.domain,
    privateIp: example.privateIp,
    workspace: 'retired',
    members: [{ username: 'alice', name: 'Alice' }],
  })
  f.reject(JSON.stringify(example).replace('"username":', '"username":"bad","username":'))
  f.reject(JSON.stringify(example).replace('"username":', '"user\\u006eame":"bad","username":'))
  f.reject('{"invalid": "' + retired)
  f.reject(example, ['--output', join(f.home, 'other-kit')])
  f.reject(example, ['--engine-keys', join(f.home, retired)])
})

test('refuse symlink output and output inside the source tree including via a linked ancestor', (t) => {
  const f = fixture(t)
  symlinkSync(root, f.output)
  assert.notEqual(f.run().status, 0)
  assert(lstatSync(f.output).isSymbolicLink())
  // Use an existing directory to avoid any writes to source even on regression.
  const r = f.spawn(process.execPath, [
    'hosting/prepare.mjs',
    '--config',
    'hosting/plan.example.json',
    '--output',
    join(f.output, 'hosting'),
  ])
  assert.notEqual(r.status, 0)
  assert.match(r.logs, /outside the source tree/)
})
