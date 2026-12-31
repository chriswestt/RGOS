// No real credentials, service manager, network, machine data or encryption.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { scheduleBackup } from './scheduled-backup.mjs'

const code = (name) => readFileSync(new URL(name, import.meta.url), 'utf8')
const secret = '  illustrated 🌻 home only  '
const totals = { bots: 2, tasks: 1, routines: 3, messages: 10, attachments: 4, notes: 2 }
const space = (gib) => () => ({ bavail: gib * 1024, bsize: 1024 ** 2 })
const write = (path, data) => writeFileSync(path, data, { mode: 0o600, flag: 'wx' })

function fixture(t) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'rgos-backup-timer-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'data')
  const directory = join(root, 'backups')
  const credentials = join(root, 'credentials')
  for (const dir of [data, directory, credentials]) mkdirSync(dir, { mode: 0o700 })
  const credential = join(credentials, 'backup.passphrase')
  const marker = join(directory, 'last-verified.json')
  const args = { home: root, directory, credentials }
  const calls = []
  function run(request) {
    calls.push(request)
    if (request.action === 'create') write(request.file, 'simulated')
    return totals
  }
  const backup = (runner = run, gib = 12) => scheduleBackup(args, runner, space(gib))
  return { root, data, directory, credential, credentials, marker, args, calls, backup, run }
}

test('nightly schedule is optional, isolated and points at the same owner data as the worker', () => {
  const service = code('rgos-backup.service')
  const timer = code('rgos-backup.timer')
  const home = code('rgos-worker@.service')
    .match(/Environment=HOME=(.*)/)[1]
    .replace('%i', 'owner')
  assert.ok(service.includes('Environment=HOME=' + home + '\n'))
  assert.ok(service.includes('ReadOnlyPaths=' + home + '/data\n'))
  for (const line of [
    'User=rgos-owner',
    'Type=oneshot',
    'PrivateNetwork=yes',
    'ProtectSystem=strict',
    'PrivateTmp=yes',
    'NoNewPrivileges=yes',
    'UMask=0077',
    'ReadWritePaths=/var/backups/rgos-owner',
    'LoadCredentialEncrypted=backup.passphrase:/etc/rgos/backup.passphrase.cred',
    'ExecStart=/usr/bin/node /opt/rgos/current/hosting/scheduled-backup.mjs',
  ])
    assert.ok(service.split('\n').includes(line), line)
  assert.doesNotMatch(service, /worker\.env|--password/iu)
  assert.match(timer, /^OnCalendar=\*-\*-\* 03:00:00 UTC$/m)
  assert.match(timer, /^Persistent=true$/m)
  assert.match(timer, /^Unit=rgos-backup\.service$/m)
  assert.doesNotMatch(code('install.sh'), /rgos-backup/)
})

test('create and verify each new archive before updating the private UTC receipt', async (t) => {
  const f = fixture(t)
  write(f.credential, secret + '\n')
  const first = await f.backup()
  assert.match(first.archive, /^rgos-\d{4}-\d\d-\d\dT[0-9.-]+Z-[a-f0-9-]+\.age$/)
  const file = join(f.directory, first.archive)
  assert.deepEqual(f.calls, [
    { action: 'create', data: f.data, file, password: secret },
    { action: 'verify', file, password: secret },
  ])
  const { lowSpace, ...rest } = first
  assert.equal(lowSpace, false)
  const marker = readFileSync(f.marker, 'utf8')
  assert.deepEqual(JSON.parse(marker), rest)
  assert.equal(rest.bytes, 9)
  assert.equal(statSync(f.marker).mode & 0o777, 0o600)
  assert.ok(Number.isFinite(Date.parse(rest.verifiedAt)))
  assert.ok(!marker.includes(secret))
  const next = await f.backup(f.run, 3)
  assert.ok(next.lowSpace)
  assert.notEqual(next.archive, first.archive)
  assert.equal(JSON.parse(readFileSync(f.marker)).archive, next.archive)
  assert.ok(existsSync(file))
})

test('a failed or changed archive never supersedes a verified backup or leaks the error', async (t) => {
  const f = fixture(t)
  write(f.credential, secret)
  await f.backup()
  const original = readFileSync(f.marker, 'utf8')
  for (const fail of ['create', 'verify', 'different', 'replaced', 'private']) {
    const run = (request) => {
      if (request.action === fail) throw Error(request.password)
      const result = f.run(request)
      if (request.action === 'verify') {
        if (fail === 'different') return { ...result, tasks: 0 }
        if (fail === 'replaced') writeFileSync(request.file, 'changed')
        if (fail === 'private') chmodSync(request.file, 0o644)
      }
      return result
    }
    await assert.rejects(
      f.backup(run),
      (error) => !error.message.includes(secret) && /failed/.test(error.message),
    )
    assert.equal(readFileSync(f.marker, 'utf8'), original)
  }
})

test('invalid credentials and low free space stop before any backup work', async (t) => {
  const f = fixture(t)
  await assert.rejects(f.backup(), /credential/)
  write(f.credential, secret)
  for (const value of [
    'x'.repeat(15),
    'x'.repeat(257),
    ' '.repeat(16),
    '🌻'.repeat(15),
    secret + '\n\n',
    secret + '\r\n',
    secret + '\0',
    secret + '\nother',
    Buffer.from([...Buffer.from(secret), 255]),
  ]) {
    writeFileSync(f.credential, value)
    await assert.rejects(f.backup(), /credential/)
  }
  writeFileSync(f.credential, secret)
  chmodSync(f.credential, 0o640)
  await assert.rejects(f.backup(), /credential/)
  chmodSync(f.credential, 0o400)
  await assert.rejects(f.backup(f.run, 0.5), /storage/)
  linkSync(f.credential, join(f.root, 'alias'))
  await assert.rejects(f.backup(), /credential/)
  assert.equal(f.calls.length, 0)
})

test('the Unicode password limits include exactly 16 and 256 scalars', async (t) => {
  const f = fixture(t)
  for (const size of [16, 256]) {
    const text = '💎'.repeat(size)
    writeFileSync(f.credential, text + '\n', { mode: 0o600 })
    await f.backup()
    assert.equal(f.calls.at(-1).password, text)
  }
})

test('prevent output under worker data and refuse unsafe paths', async (t) => {
  const f = fixture(t)
  write(f.credential, secret)
  const nested = join(f.data, 'backups')
  const alias = join(f.root, 'linked')
  mkdirSync(nested, { mode: 0o700 })
  symlinkSync(f.directory, alias)
  for (const directory of [f.data, nested, alias, f.root, f.credentials, 'relative']) {
    await assert.rejects(scheduleBackup({ ...f.args, directory }, f.run, space(12)), /private directories/)
  }
  chmodSync(f.directory, 0o750)
  await assert.rejects(f.backup(), /private directories/)
  chmodSync(f.directory, 0o700)
  symlinkSync(f.credential, f.marker)
  await assert.rejects(f.backup(), /private directories/)
  assert.equal(f.calls.length, 0)
  assert.equal(readFileSync(f.credential, 'utf8'), secret)
})
