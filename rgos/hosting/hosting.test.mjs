// Disposable credentials, homes and two isolated loopback workers only. Never
// invoke a real installer, DNS, remote service, provider, or service manager.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { spawn, spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { readWorker, privateCredential } from './preflight.mjs'

const here = import.meta.dirname
const code = (file) => readFileSync(join(here, file), 'utf8')
test('systemd read ACL is accepted only for root-owned runtime credentials', () => {
  const path = '/run/credentials/rgos-worker@alice.service/worker.env'
  const system = { uid: 0, mode: 0o440 }
  assert(privateCredential(system, path, 700))
  assert(privateCredential({ uid: 700, mode: 0o400 }, path, 700))
  assert(!privateCredential(system, '/etc/rgos/workers/alice.env', 700))
  assert(!privateCredential({ ...system, uid: 1 }, path, 700))
  assert(!privateCredential({ ...system, mode: 0o444 }, path, 700))
  assert(!privateCredential({ ...system, mode: 0o640 }, path, 700))
})
function temporary(t) {
  const root = mkdtempSync(join(tmpdir(), 'rgos-private-host-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  return root
}
function write(file, content) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  writeFileSync(file, content, { mode: 0o600 })
}
function config(name, port) {
  const origin = 'https://' + name + '.test.invalid'
  const owner = randomUUID()
  const engine = { workspace: 'default:private-' + name, key: randomUUID() }
  const id = randomUUID()
  const lines = [
    "RGOS_ORIGIN='" + origin + "'",
    "RGOS_OWNER_KEY='" + owner + "'",
    'RGOS_PORT=' + port,
    "RGOS_OE_URL='http://127.0.0.1:4200'",
    "RGOS_OE_THREADS='" + JSON.stringify({ [id]: engine }) + "'",
  ]
  return { owner, id, engine, origin, port, raw: lines.join('\n') + '\n' }
}
test('credentials reject omissions, duplicates, incorrect links and unsafe modes before startup', (t) => {
  const dir = temporary(t),
    file = join(dir, 'worker.env')
  const { raw, owner, id, engine, origin } = config('alice', 4401)
  write(file, raw)
  assert.equal(readWorker(file).RGOS_OWNER_KEY, owner)
  write(file, raw.split('RGOS_OE_URL')[0])
  assert.equal(readWorker(file).RGOS_PORT, '4401')
  for (const input of [
    raw.replace('RGOS_PORT=4401', 'RGOS_PORT=4319'),
    raw.replace('RGOS_PORT=4401', 'RGOS_PORT=99999'),
    raw.replace('https://', 'http://'),
    raw.replace('http://127.0.0.1:4200', origin),
    raw.replace('http://127.0.0.1:4200', 'http://outside.invalid'),
    raw.replace(engine.key, owner),
    raw.replace(id, 'malformed'),
    raw.replace(engine.workspace, 'default:default'),
    raw.replace(engine.workspace, 'path/traversal'),
    ...[
      { ...engine, key: randomUUID() },
      { ...engine, workspace: 'default:another' },
    ].map((other) =>
      raw.replace(JSON.stringify({ [id]: engine }), JSON.stringify({ [id]: engine, [randomUUID()]: other })),
    ),
    raw.replace('RGOS_OE_URL', 'RGOS_OE_BAD'),
    raw.split('RGOS_OE_THREADS')[0],
    raw + "RGOS_WORK_BOARD='retired'\n",
    raw + "RGOS_OE_TEAM='retired'\n",
    raw + 'RGOS_PORT=4402\n',
    raw + 'NODE_OPTIONS=1\n',
    raw + 'RGOS_DATA_DIR=1\n',
    raw.replace(owner, 'short'),
    raw.replace(engine.key, ''),
  ]) {
    write(file, input)
    assert.throws(() => readWorker(file), /^Error: Private worker configuration rejected/)
  }
  write(file, raw)
  symlinkSync(file, join(dir, 'link'))
  assert.throws(() => readWorker(join(dir, 'link')))
  chmodSync(file, 0o644)
  assert.throws(() => readWorker(file))
})

const integration = (key, id) => `COMPOSIO_API_KEY='${key}'\nRGOS_COMPOSIO_USER_ID='${id}'\n`
test('optional worker features require explicit setup, complete private credentials and safe errors', (t) => {
  const file = join(temporary(t), 'worker.env')
  const { raw, owner, engine } = config('alice', 4401)
  const key = randomUUID()
  const id = 'ü'.repeat(128)
  const pair = integration(key, id)
  write(file, raw)
  assert.equal(readWorker(file).RGOS_OWNER_COMPUTER, undefined)
  assert.equal(readWorker(file).COMPOSIO_API_KEY, undefined)
  write(file, raw + pair)
  assert.equal(readWorker(file).COMPOSIO_API_KEY, key)
  assert.equal(readWorker(file).RGOS_COMPOSIO_USER_ID, id)
  assert.equal(readWorker(file).RGOS_OWNER_COMPUTER, undefined)
  write(file, raw + 'RGOS_OWNER_COMPUTER=1\n')
  assert.equal(readWorker(file).RGOS_OWNER_COMPUTER, '1')
  assert.equal(readWorker(file).COMPOSIO_API_KEY, undefined)
  for (const bad of [
    'RGOS_OWNER_COMPUTER=0\n',
    "RGOS_OWNER_COMPUTER='yes'\n",
    'RGOS_OWNER_COMPUTER=1\nRGOS_OWNER_COMPUTER=1\n',
    pair.split('\n')[0],
    pair.split('\n')[1],
    pair + pair,
    integration('', id),
    integration('bad key', id),
    integration('a'.repeat(2049), id),
    integration(key, '   '),
    integration(key, 'a\tb'),
    integration(key, id + 'x'),
    ...[owner, engine.key].map((credential) => integration(credential, id)),
  ]) {
    write(file, raw + bad)
    assert.throws(() => readWorker(file), /^Error: Private worker configuration rejected/)
  }
  write(file, raw + integration(key, id + 'x'))
  const check = spawnSync(process.execPath, [join(here, 'preflight.mjs'), '--check', file], {
    encoding: 'utf8',
  })
  assert.equal(check.status, 1)
  for (const value of [key, id, owner]) assert(!(check.stdout + check.stderr).includes(value))
})

test('gateway exposes only the private worker and the optional Engine stays on loopback', () => {
  for (const name of ['rgos-worker@', 'rgos-gateway']) {
    const unit = code(name + '.service')
    for (const flag of [
      'NoNewPrivileges=yes',
      'PrivateTmp=yes',
      'ProtectSystem=strict',
      'UMask=0077',
      'Restart=on-failure',
      'StartLimitBurst=',
    ])
      assert.ok(unit.includes(flag))
    assert.doesNotMatch(unit, /User=root|Environment=.*(?:KEY|TOKEN|PASSWORD)=/)
  }
  const unit = code('rgos-worker@.service')
  assert.match(unit, /User=rgos-%i\nGroup=rgos-%i/)
  assert.match(unit, /LoadCredential=worker.env:\/etc\/rgos\/workers\/%i.env/)
  assert.match(unit, /StateDirectory=rgos-%i\nStateDirectoryMode=0700/)
  assert.match(code('engine.service'), /IPAddressDeny=any\nIPAddressAllow=localhost/)
  const proxy = code('Caddyfile')
  assert.match(proxy, /admin off/)
  assert.match(proxy, /auto_https off/)
  assert.match(proxy, /strict_sni_host on/)
  assert.equal(proxy.match(/^ +bind /gm)?.length, 1)
  assert.equal(proxy.match(/reverse_proxy /g)?.length, 1)
  assert.doesNotMatch(proxy, /reverse_proxy (?!127\.0\.0\.1:)|rgos_board|\/v1\/tasks|\/api\/sessions/)
})
async function unusedPort() {
  const listener = createServer()
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const { port } = listener.address()
  await new Promise((resolve) => listener.close(resolve))
  return port
}

test(
  'two workers boot through release symlinks, isolate cookies and require different owner keys',
  { skip: process.getuid() === 0 ? 'Worker must be unprivileged' : false, timeout: 20000 },
  async (t) => {
    const root = temporary(t)
    const release = join(root, 'release', 'rgos')
    const current = join(root, 'current')
    mkdirSync(join(release, 'hosting'), { recursive: true })
    copyFileSync(join(here, 'preflight.mjs'), join(release, 'hosting/preflight.mjs'))
    cpSync(join(here, '../server'), join(release, 'server'), {
      recursive: true,
      filter: (name) => !name.endsWith('.test.mjs'),
    })
    symlinkSync(join(here, '../node_modules'), join(release, 'node_modules'))
    symlinkSync(join(here, '../../web'), join(root, 'release/web'))
    symlinkSync(release, current)
    write(join(release, 'dist/index.html'), 'fixture')
    const workers = []
    async function launch(name, minimal = false) {
      const cfg = config(name, await unusedPort())
      const home = join(root, name)
      const credentials = join(root, 'credentials', name)
      mkdirSync(home, { mode: 0o700 })
      cfg.projectKey = randomUUID()
      const extra = integration(cfg.projectKey, name) + 'RGOS_OWNER_COMPUTER=1\n'
      write(join(credentials, 'worker.env'), cfg.raw.split('RGOS_OE_URL')[0] + (minimal ? '' : extra))
      const child = spawn(
        process.execPath,
        [
          '--use-system-ca',
          '--import',
          'data:text/javascript,globalThis.fetch%3D()%3D%3E%7Bthrow%20Error()%7D',
          join(current, 'hosting/preflight.mjs'),
        ],
        {
          cwd: current,
          env: {
            HOME: home,
            TMPDIR: home,
            CREDENTIALS_DIRECTORY: credentials,
            PATH: '/usr/bin:/bin',
            RGOS_OWNER_KEY: 'pretend-inherited-key',
            RGOS_WORK_BOARD: 'ignored-retired-board',
            RGOS_OE_TEAM: 'ignored-retired-feed',
            RGOS_DATA_DIR: root,
            RGOS_OWNER_COMPUTER: '1',
            COMPOSIO_API_KEY: 'inherited-key',
            RGOS_COMPOSIO_USER_ID: 'inherited-id',
          },
          stdio: 'pipe',
          timeout: 18000,
        },
      )
      const exit = once(child, 'close')
      let output = ''
      workers.push({ child, exit, cfg, log: () => output })
      for (const stream of [child.stdout, child.stderr])
        stream.on('data', (chunk) => {
          output += chunk
        })
      await t.waitFor(() => assert.ok(output.includes('ready at ' + cfg.origin)), { timeout: 8000 })
      const call = (path, { key, cookie, host = new URL(cfg.origin).host } = {}) =>
        new Promise((resolve, reject) => {
          const req = request(
            {
              hostname: '127.0.0.1',
              port: cfg.port,
              path,
              method: key ? 'POST' : 'GET',
              headers: {
                Host: host,
                Origin: cfg.origin,
                'Content-Type': 'application/json',
                ...(cookie ? { Cookie: cookie } : {}),
              },
            },
            (res) => {
              let body = ''
              res.on('data', (chunk) => {
                body += chunk
              })
              res.on('end', () => resolve({ status: res.statusCode, body, headers: res.headers }))
            },
          )
          req.on('error', reject)
          req.end(key ? JSON.stringify({ key }) : undefined)
        })
      return { call, home, cfg }
    }
    try {
      const a = await launch('alice')
      const b = await launch('bob', true)
      assert.equal((await a.call('/api/state')).status, 401)
      assert.equal((await b.call('/api/login', { key: a.cfg.owner })).status, 403)
      assert.equal(
        (await a.call('/api/login', { key: a.cfg.owner, host: new URL(b.cfg.origin).host })).status,
        403,
      )
      const result = await a.call('/api/login', { key: a.cfg.owner })
      assert.equal(result.status, 200)
      const session = result.headers['set-cookie'][0]
      assert.match(session, /^__Host-rgos=.*Secure; HttpOnly; SameSite=Strict/)
      const cookie = session.split(';')[0]
      assert.equal((await b.call('/api/state', { cookie })).status, 401)
      assert.equal((await a.call('/api/state', { cookie })).status, 200)
      const second = await b.call('/api/login', { key: b.cfg.owner })
      const other = second.headers['set-cookie'][0].split(';')[0]
      for (const [worker, session, enabled] of [
        [a, cookie, true],
        [b, other, false],
      ]) {
        const state = await worker.call('/api/state', { cookie: session })
        const apps = await worker.call('/api/integrations', { cookie: session })
        const machine = await worker.call('/api/computer', {cookie: session})
        assert.equal(JSON.parse(machine.body).assigned, true)
        assert.equal(JSON.parse(apps.body).configured, enabled)
        for (const key of [a.cfg.projectKey, 'inherited-key', 'inherited-id'])
          assert(!(state.body + apps.body).includes(key))
        const tasks = await worker.call('/api/team-tasks', { cookie: session })
        assert.equal(JSON.parse(tasks.body).mode, 'local')
        assert.ok((await worker.call('/api/team-knowledge', { cookie: session })).status >= 400)
      }
      for (const { home } of [a, b]) assert.equal(statSync(join(home, 'data/chat.sqlite')).mode & 0o077, 0)
      assert(!existsSync(join(root, 'chat.sqlite')))
    } finally {
      for (const { child, exit, log, cfg } of workers) {
        child.kill('SIGTERM')
        await exit
        for (const secret of [
          cfg.owner,
          cfg.engine.key,
          cfg.projectKey,
          'ignored-retired-board',
          'ignored-retired-feed',
        ])
          assert(!log().includes(secret))
      }
    }
  },
)
