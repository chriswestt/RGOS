import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readOtherUsage } from './usage-other.mjs'

// Synthetic clients only. No credentials, provider network, login or prompt.
const fake = String.raw`
const fs = require('node:fs')
const data = JSON.parse(fs.readFileSync('input', 'utf8'))
const args = process.argv.slice(2)
fs.appendFileSync('calls', JSON.stringify(args) + '\n')
if (process.env.DONT_FORWARD || process.env.RGOS_OWNER_KEY || process.env.GEMINI_API_KEY ||
    process.env.XAI_API_KEY || fs.realpathSync(process.env.HOME) !== process.cwd()) process.exit(9)
if (args[1] === '--help') {
  if (data.legacy) console.log('usage    Print tokens used for a session')
  else if (process.env.GROK_HOME)
    console.log("  usage          Print your plan's usage limit, or a session's persisted token and cost usage")
  else console.error('  usage           Show account quota usage')
} else if (data.hang) {
  fs.writeFileSync('waiting', process.pid.toString())
  setInterval(() => {}, 1000)
} else {
  console.error('PRIVATE account diagnostics')
  if (data.large) process.stdout.write(' '.repeat(160000))
  if (data.stderr) console.error(JSON.stringify(data.result))
  else console.log(data.invalid ? 'Not JSON' : JSON.stringify(data.result))
  if (data.fail) process.exitCode = 2
}
`

async function setup(t, id) {
  const home = await mkdtemp(join(tmpdir(), 'rgos-usage-fixture-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const env = {
    HOME: home,
    PATH: '/usr/bin:/bin',
    DONT_FORWARD: 'private',
    RGOS_OWNER_KEY: 'private',
    GEMINI_API_KEY: 'private',
    XAI_API_KEY: 'private',
    ...(id === 'grok' && { GROK_HOME: join(home, '.grok') }),
  }
  const profile = { id, env, home, bin: join(home, 'client') }
  await writeFile(profile.bin, '#!' + process.execPath + '\n' + fake, { mode: 0o700 })
  return {
    profile,
    calls: async () => (await readFile(join(home, 'calls'), 'utf8')).trim().split('\n').map(JSON.parse),
    read: async (result, options = {}, signal) => {
      await writeFile(join(home, 'input'), JSON.stringify({ result, ...options }))
      return readOtherUsage(profile, signal)
    },
  }
}

const stamp = '2030-11-15T20:15:10.345Z'
const weekly = { id: 'gemini-weekly', reset_time: stamp, remaining_fraction: 0.375 }
const gemini = (...buckets) => ({
  status: 'SUCCESS',
  num_turns: 0,
  response: 'PRIVATE',
  usage: { total_tokens: 420 },
  command: {
    name: 'usage',
    data: {
      groups: [
        { name: 'PRIVATE', buckets: [{ id: '3p-weekly', remaining_fraction: 0.9 }] },
        { name: 'Gemini Models', buckets },
      ],
    },
  },
})
const grok = {
  status: 'ok',
  plan: 'PRIVATE',
  period: 'weekly',
  usedPercent: 12.5,
  resetsAt: stamp,
  payAsYouGo: { mode: 'disabled' },
  partialFailure: null,
}

test('Antigravity converts remaining fractions, ignores third-party quotas and skips unset resets', async (t) => {
  const client = await setup(t, 'gemini')
  const short = { id: 'gemini-5h', remaining_fraction: 1, reset_time: '1970-01-01T00:00:00Z' }
  assert.deepEqual(await client.read(gemini(weekly, short)), [
    { label: '5 hours', windowMinutes: 300, usedPercent: 0 },
    { label: 'Weekly', windowMinutes: 10080, usedPercent: 62.5, resetsAt: Date.parse(stamp) },
  ])
  assert.deepEqual(await client.calls(), [
    ['--no-server', '--help'],
    ['--no-server', 'usage', '--json'],
  ])
  assert.deepEqual(await client.read(gemini({ id: 'gemini-5h', remaining_fraction: 0 })), [
    { label: '5 hours', windowMinutes: 300, usedPercent: 100 },
  ])
  for (const response of [
    { ...gemini(weekly), status: 'ERROR' },
    { ...gemini(weekly), num_turns: 1 },
    gemini(weekly, weekly),
    gemini({ ...weekly, disabled: true }),
    gemini({ ...weekly, remaining_amount: 500 }),
    gemini({ ...weekly, remaining_fraction: '0' }),
    gemini({ ...weekly, remaining_fraction: -0.01 }),
    gemini({ ...weekly, remaining_fraction: 1.5 }),
    gemini({ id: 'gemini-weekly', remaining_amount: 1 }),
    gemini({ ...weekly, reset_time: '2030-02-30T05:00:00Z' }),
  ])
    assert.deepEqual(await client.read(response), [])
})

test('Grok uses only complete plan readings, preserves precise used percent and variable-length months', async (t) => {
  const client = await setup(t, 'grok')
  assert.deepEqual(await client.read(grok), [
    { label: 'Weekly', windowMinutes: 10080, usedPercent: 12.5, resetsAt: Date.parse(stamp) },
  ])
  assert.deepEqual(await client.calls(), [
    ['--no-auto-update', '--help'],
    ['--no-auto-update', 'usage', '--json'],
  ])
  assert.deepEqual(await client.read({ ...grok, period: 'monthly', resetsAt: null, usedPercent: 0 }), [
    { label: 'Monthly', usedPercent: 0 },
  ])
  for (const fields of [
    { partialFailure: 'PRIVATE' },
    { status: 'failure' },
    { period: 'unknown' },
    { usedPercent: '0' },
    { usedPercent: null },
    { usedPercent: 100.1 },
    { usedPercent: -1 },
    { resetsAt: '2031-01-01' },
  ])
    assert.deepEqual(await client.read({ ...grok, ...fields }), [])
})

test('only supported isolated profiles can run a usage subcommand and diagnostics stay private', async (t) => {
  const { read, calls, profile } = await setup(t, 'grok')
  for (const override of [
    { id: 'claude' },
    { bin: 'grok' },
    { home: '.' },
    { env: { ...profile.env, GROK_HOME: '/tmp' } },
    { env: { ...profile.env, HOME: '/tmp' } },
  ])
    assert.deepEqual(await readOtherUsage({ ...profile, ...override }), [])
  assert.deepEqual(await read(grok, {}, AbortSignal.abort()), [])
  assert.deepEqual(await read(grok, { legacy: true }), [])
  assert.deepEqual(await calls(), [['--no-auto-update', '--help']])
  for (const field of ['stderr', 'large', 'fail', 'invalid'])
    assert.deepEqual(await read(grok, { [field]: true }), [])
  assert.deepEqual(await readOtherUsage({ ...profile, bin: join(profile.home, 'absent') }), [])
})

test(
  'cancellation terminates the waiting client without exposing its partial state',
  { timeout: 12000 },
  async (t) => {
    const { read, profile } = await setup(t, 'grok')
    const controller = new AbortController()
    t.after(() => controller.abort())
    const pending = read(grok, { hang: true }, controller.signal)
    let pid
    await t.waitFor(
      async () => {
        pid = Number(await readFile(join(profile.home, 'waiting'), 'utf8'))
        assert(Number.isSafeInteger(pid) && pid > 1)
      },
      { timeout: 7500 },
    )
    process.kill(pid, 0)
    controller.abort()
    assert.deepEqual(await pending, [])
    await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }), { timeout: 2000 })
  },
)
