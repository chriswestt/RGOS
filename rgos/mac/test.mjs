// Run from the checkout after building RGOS. No GUI, notification center,
// Keychain, installed application, default port, live data or external service.
import assert from 'node:assert/strict'
import { execFile, spawnSync } from 'node:child_process'
import { once } from 'node:events'
import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const cwd = import.meta.dirname
const root = mkdtempSync(join(tmpdir(), 'rgos-mac-'))
const destination = join(root, 'Test Applications')
const app = join(destination, 'RGOS.app')
const resources = join(app, 'Contents', 'Resources')
const profile = join(root, 'synthetic-home')
const helper = join(root, 'test-host')
const options = { cwd, env: { PATH: process.env.PATH, HOME: root, TMPDIR: tmpdir() } }
const unused = createServer()
let redirected = false
const unrelated = createServer((req, res) => {
  if (req.url !== '/manifest.webmanifest') redirected = true
  res.writeHead(302, { location: '/elsewhere' }).end()
})
let oldRequests = 0
const older = createServer((req, res) => {
  if (oldRequests++ > 0) res.setHeader('X-RGOS-Build', '0'.repeat(64))
  res.end(JSON.stringify({ name: 'RGOS', start_url: '/', display: 'standalone' }))
})
const servers = [unused, unrelated, older]
try {
  // No generic import of arbitrary startup fields or inherited secrets.
  mkdirSync(join(root, 'server'))
  const boot = join(root, 'bootstrap.mjs')
  copyFileSync(join(cwd, 'bootstrap.mjs'), boot)
  writeFileSync(
    join(root, 'server/index.mjs'),
    `
    if (process.env.RGOS_OE_TEAM || process.env.RGOS_WORK_BOARD || process.env.RGOS_OE_URL ||
        process.env.RGOS_EXTRA)
      process.exit(1)
  `,
  )
  const pipe = (data) =>
    spawnSync(process.execPath, [boot], {
      ...options,
      input: JSON.stringify(data),
      encoding: 'utf8',
      timeout: 5000,
    })
  const handoff = pipe({
    RGOS_EXTRA: 'ignored-secret',
    RGOS_OE_URL: 'https://retired.invalid',
    RGOS_OE_TEAM: 'ignored-legacy-feed',
    RGOS_WORK_BOARD: 'ignored-legacy-board',
  })
  assert.equal(handoff.status, 0)
  assert.equal(handoff.stdout + handoff.stderr, '')
  mkdirSync(destination)
  await run('./install.command', [destination], options)
  await assert.rejects(run('./install.command', [destination], options), /already exists/)
  await run('/usr/bin/codesign', ['--verify', '--strict', app], options)
  await run('/usr/bin/codesign', ['--verify', '--strict', join(app, 'Contents/MacOS/RGOSReadText')], options)
  await run(
    '/usr/bin/codesign',
    ['--verify', '--strict', join(app, 'Contents/Helpers/RGOS Images.app')],
    options,
  )
  for (const pkg of [
    'marked',
    'pdfjs-dist',
    'fflate',
    'qrcode-generator',
    'beautiful-mermaid',
    'highlight.js',
    'katex',
  ])
    assert.ok(statSync(join(resources, 'LICENSE-' + pkg)).size > 100)
  await run('/usr/bin/plutil', ['-lint', join(app, 'Contents/Info.plist')], options)
  const icon = await run('/usr/bin/sips', ['-g', 'pixelWidth', join(resources, 'RGOS.icns')], options)
  assert.match(icon.stdout, /pixelWidth: 512/)
  assert.equal(statSync(app).mode & 0o077, 0)
  assert.ok(
    !readdirSync(app, { recursive: true }).some((name) => /sqlite|\.env|node_modules|profile/i.test(name)),
  )
  assert.ok(statSync(join(resources, 'server/backup.mjs')).size > 1000)
  assert.ok(statSync(join(resources, 'BackupLicenses.txt')).size > 1000)
  const privateHelper = join(root, 'backup-helper-test')
  await run(
    '/usr/bin/xcrun',
    ['swiftc', '-parse-as-library', 'Backups.swift', 'BackupTests.swift', '-o', privateHelper],
    options,
  )
  await run(privateHelper, [process.execPath], options)
  const index = readFileSync(join(resources, 'dist/index.html'), 'utf8')
  for (const [, file] of index.matchAll(/(?:src|href)="\/(.*?)"/g)) {
    assert.ok(statSync(join(resources, 'dist', file)).isFile())
  }
  await run(
    '/usr/bin/xcrun',
    [
      'swiftc',
      '-DRGOS_TESTING',
      '-parse-as-library',
      'Composio.swift',
      'TaskAlerts.swift',
      'LocalServer.swift',
      'PrivateHost.swift',
      'LocalServerTests.swift',
      '-o',
      helper,
    ],
    options,
  )
  for (const server of servers) {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
  }
  const ports = servers.map((s) => String(s.address().port))
  unused.close()
  await once(unused, 'close')
  await run(helper, [resources, profile, ...ports], {
    cwd,
    env: {
      ...options.env,
      COMPOSIO_API_KEY: 'ignored-parent-key',
      RGOS_COMPOSIO_USER_ID: 'ignored-parent-id',
      RGOS_WORK_BOARD: 'ignored-parent-board',
      RGOS_OE_TEAM: 'ignored-parent-feed',
    },
  })
  assert.equal(oldRequests, 2)
  assert.equal(statSync(join(profile, '.rgos/data/chat.sqlite')).mode & 0o077, 0)
  const archive = join(root, 'test mac backup.age')
  const recovery = join(root, 'recovery')
  function backup(...args) {
    const operation = spawnSync(
      process.execPath,
      [join(resources, 'server/backup.mjs'), ...args, '--file', archive, '--stdin'],
      {
        ...options,
        input: 'Temporary mac test fixture only\n',
        encoding: 'utf8',
        timeout: 30000,
      },
    )
    assert.ifError(operation.error)
    assert.equal(operation.status, 0, operation.stdout)
    return JSON.parse(operation.stdout)
  }
  const created = backup('create', '--data', join(profile, '.rgos/data'))
  assert.equal(created.ok, true)
  assert.deepEqual(backup('verify'), created)
  assert.deepEqual(backup('restore', '--into', recovery), created)
  assert.deepEqual(readdirSync(recovery).sort(), [
    'attachments',
    'chat.sqlite',
    'tasks.sqlite',
  ])
  console.log('PASS  Bundled Mac backup, verification and restore with a disposable worker.')
  for (const name of readdirSync(profile, { recursive: true })) {
    const path = join(profile, name)
    if (statSync(path).isFile())
      assert.doesNotMatch(
        readFileSync(path, 'utf8'),
        /synthetic-project-key|synthetic-user|replacement-key|ignored-parent-board|ignored-parent-feed/i,
      )
  }
  // Simulate a synchronized Desktop on an ordinary disposable directory.
  const desktop = join(root, 'Desktop')
  mkdirSync(desktop)
  await run('/usr/bin/xattr', ['-w', 'com.apple.icloud.desktop', 'fixture', desktop], options)
  await run('./install.command', [], options)
  const link = join(desktop, 'RGOS.app')
  const local = join(root, 'Applications/RGOS.app')
  assert.equal((await run('/usr/bin/readlink', [link], options)).stdout.trim(), local)
  await run('/usr/bin/codesign', ['--verify', '--strict', local], options)
  await assert.rejects(run('./install.command', [], options), /already exists/)
  assert.equal(redirected, false)
  console.log(
    'PASS  Signed local bundle, installer guards, private data, restart, duplicate opens, activity cap, mock Composio Keychain, private local tasks, worker alert pipe, private mock notices, mutes and click routes.',
  )
} finally {
  for (const server of servers) server.close()
  rmSync(root, { recursive: true, force: true })
}
