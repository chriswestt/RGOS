import test from 'node:test'
import assert from 'node:assert/strict'
import { checkPhone } from './phone-check.mjs'

const sample = {
  RGOS_ORIGIN: 'https://machine.example.ts.net',
  RGOS_OWNER_KEY: 'fictional-owner-key-for-testing-only',
  RGOS_PUSH_CONTACT: 'mailto:fictional@example.invalid',
}
const missing = () => ({ error: { code: 'ENOENT' } })
const probe =
  (state, dns = 'machine.example.ts.net.') =>
  () => ({
    status: 0,
    stdout: JSON.stringify({
      BackendState: state,
      Self: { DNSName: dns, HostName: 'hidden-host' },
      AuthURL: 'https://example.invalid/private-login',
      TailscaleIPs: ['192.0.2.31'],
      User: { 1: { LoginName: 'fictional@example.invalid' } },
    }),
    stderr: 'private-diagnostics',
  })
function report(env = sample, run = missing, built = () => true) {
  const result = checkPhone({ env, run, built })
  assert.doesNotMatch(
    JSON.stringify(result),
    /fictional|example\.|hidden-host|192\.0\.2|private-login|private-diagnostics|machine\./,
  )
  return { ...result, text: result.lines.join('\n') }
}

test('local-only launchers and invalid owner settings cannot pass the startup gate', () => {
  const local = report({})
  assert.equal(local.canStartOwner, false)
  assert.match(local.text, /Never forward/)
  for (const invalid of [
    { RGOS_ORIGIN: '' },
    { RGOS_OWNER_KEY: undefined },
    { RGOS_OWNER_KEY: ' '.repeat(45) },
    { RGOS_OWNER_KEY: 'x'.repeat(31) },
    { RGOS_ORIGIN: 'https://machine.example.ts.net/' },
    { RGOS_ORIGIN: 'https://machine.example.ts.net/apps' },
    { RGOS_ORIGIN: 'http://machine.example.ts.net' },
    { RGOS_ORIGIN: 'https://127.0.0.1:4317' },
    { RGOS_ORIGIN: 'https://localhost' },
    { RGOS_ORIGIN: 'https://[::1]' },
    { RGOS_PORT: '65536' },
    { RGOS_PORT: '0' },
    { RGOS_PORT: '4e3' },
    { RGOS_PUSH_CONTACT: 'mailto:no-domain' },
    { RGOS_PUSH_CONTACT: 'https://fictional:secret@example.invalid' },
  ])
    assert.equal(report({ ...sample, ...invalid }).canStartOwner, false)
  assert.equal(report(sample, missing, () => false).canStartOwner, false)
  assert.equal(
    report(sample, missing, () => {
      throw Error('private-diagnostics')
    }).canStartOwner,
    false,
  )
})

test('other private proxies and optional alerts work independently of Tailscale', () => {
  const result = report({ ...sample, RGOS_ORIGIN: 'https://machine.example.org:9443', RGOS_PUSH_CONTACT: '' })
  assert.equal(result.canStartOwner, true)
  assert.match(result.text, /CLI not found/)
  assert.match(result.text, /Alerts • Optional/)
  assert.match(
    report({ ...sample, RGOS_PUSH_CONTACT: 'https://machine.example.org/contact' }).text,
    /contact format accepted/,
  )
  assert.match(report().text, /still need verification/)
})

test('only the bounded local status command can run and it receives no owner environment', () => {
  const commands = []
  const result = report({ ...sample, PATH: '/not-trusted', TS_AUTHKEY: 'fictional-secret' }, (...args) => {
    commands.push(args)
    return args[0].startsWith('/Applications/') ? probe('NeedsLogin')() : missing()
  })
  assert.match(result.text, /NeedsLogin/)
  assert.ok(commands.length > 0)
  for (const [bin, args, options] of commands) {
    assert.ok(bin.startsWith('/') && !bin.includes('not-trusted'))
    assert.deepEqual(args, ['status', '--json', '--peers=false'])
    assert.equal(options.shell, false)
    assert.equal(options.env.TAILSCALE_BE_CLI, '1')
    assert.deepEqual(Object.keys(options.env).sort(), ['PATH', 'TAILSCALE_BE_CLI'])
    assert.deepEqual(options.stdio, ['ignore', 'pipe', 'ignore'])
    assert.ok(options.timeout > 0 && options.timeout <= 5000 && options.maxBuffer <= 1024 ** 2)
  }
})

test('only recognized statuses are shown and local names are compared privately', () => {
  assert.match(report(sample, probe('NeedsMachineAuth')).text, /approval/)
  assert.match(report(sample, probe('Stopped')).text, /Stopped/)
  assert.match(report(sample, probe('Starting')).text, /Starting/)
  assert.match(report(sample, probe('Running')).text, /hostname matches/)
  assert.match(report(sample, probe('Running', 'different.example.ts.net.')).text, /differs/)
  for (const run of [
    probe('unknown private-diagnostics'),
    () => ({ status: 1, stdout: 'private-diagnostics' }),
    () => ({ status: 0, stdout: 'private-diagnostics' }),
    () => ({ error: { code: 'ETIMEDOUT' } }),
    () => {
      throw Error('private-diagnostics')
    },
  ])
    assert.match(report(sample, run).text, /status unavailable/)
})
