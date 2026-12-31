import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, writeFile, readFile, rm, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { codexDisabledFeatures, codexLoginConfig, loginProfile } from './providers.mjs'
import { readChatGPTUsage } from './usage-chatgpt.mjs'

const cli = String.raw`
const fs=require('node:fs')
const { mode, result } = JSON.parse(fs.readFileSync('response','utf8'))
const out = data => process.stdout.write(JSON.stringify(data)+'\n')
fs.writeFileSync('launch', JSON.stringify({pid: process.pid, args: process.argv.slice(2), env: process.env}))
console.error('PRIVATE_DIAGNOSTIC')
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const msg = JSON.parse(line)
  fs.appendFileSync('wire', line+'\n')
  if(msg.method==='initialize'){
    if(mode==='early-exit')process.exit(1)
    if(mode==='wrong-home')return out({id:1,result:{codexHome:'/other'}})
    if(mode==='bad-json')return console.log('PRIVATE_BAD_JSON')
    if(mode==='flood')return process.stdout.write('x'.repeat(270000))
    return out({id:1,result:{codexHome:fs.realpathSync.native(process.env.CODEX_HOME)}})
  }
  if(msg.method!=='account/rateLimits/read')return
  out({method:'account/rateLimits/updated',params:{rateLimits:{primary:{usedPercent:92}}}})
  if(mode==='hang')return
  if(mode==='auth')return out({id:2,error:{message:'PRIVATE_AUTH_FAILURE'}})
  if(mode==='unknown')return out({id:2,error:{code:-32601}})
  if(mode==='tool')return out({id:2,method:'item/tool/requestUserInput',params:{}})
  if(mode==='wrong-id')return out({id:3,result})
  const data=JSON.stringify({id:2,result})+'\n'
  process.stdout.write(data.slice(0,14))
  setTimeout(()=>process.stdout.write(data.slice(14)),3)
})
`

async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'rgos-codex-usage-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const home = join(root, 'chatgpt')
  const bin = join(root, 'codex')
  await mkdir(home, { mode: 0o700 })
  await mkdir(join(home, '.codex'), { mode: 0o700 })
  await writeFile(bin, '#!' + process.execPath + '\n' + cli, { mode: 0o700 })
  const profile = await loginProfile('chatgpt', { RGOS_AUTH_DIR: root, RGOS_CHATGPT_BIN: bin })
  assert.equal(profile.home, home)
  Object.assign(profile.env, {
    OPENAI_API_KEY: 'PRIVATE_KEY',
    HTTPS_PROXY: 'PRIVATE_PROXY',
    NODE_OPTIONS: 'PRIVATE_OPTIONS',
  })
  return {
    profile,
    async run(result, mode = '', signal) {
      await writeFile(join(home, 'response'), JSON.stringify({ result, mode }))
      return readChatGPTUsage(profile, signal)
    },
    read: (name) => readFile(join(home, name), 'utf8'),
  }
}

test('reads only the Codex bucket with exact percentages, reported windows and epoch-ms resets', async (t) => {
  const f = await fixture(t)
  const windows = await f.run({
    rateLimits: { limitId: 'codex_other', primary: { usedPercent: 60 } },
    rateLimitsByLimitId: {
      codex_other: { limitId: 'codex_other', primary: { usedPercent: 60 } },
      codex: {
        limitId: 'codex',
        limitName: 'PRIVATE_LABEL',
        planType: 'PRIVATE_PLAN',
        credits: { balance: 'PRIVATE_CREDITS' },
        primary: { usedPercent: 0, windowDurationMins: 300, resetsAt: 1730947200 },
        secondary: { usedPercent: 83.5, windowDurationMins: 10080, resetsAt: 1731552000 },
      },
    },
    rateLimitResetCredits: { availableCount: 2, credits: [{ id: 'PRIVATE_CREDIT' }] },
  })
  assert.deepEqual(windows, [
    { label: '5 hours', usedPercent: 0, windowMinutes: 300, resetsAt: 1730947200000 },
    { label: 'Weekly', usedPercent: 83.5, windowMinutes: 10080, resetsAt: 1731552000000 },
  ])
  const launch = JSON.parse(await f.read('launch'))
  assert.equal(launch.env.CODEX_HOME, f.profile.env.CODEX_HOME)
  assert.equal(launch.env.HOME, f.profile.home)
  assert.doesNotMatch(JSON.stringify(launch), /PRIVATE_/)
  assert.deepEqual(launch.args, [
    'app-server',
    '--stdio',
    ...codexLoginConfig,
    '-c',
    'web_search="disabled"',
    ...codexDisabledFeatures.flatMap((feature) => ['--disable', feature]),
  ])
  const messages = (await f.read('wire')).trim().split('\n').map(JSON.parse)
  assert.deepEqual(
    messages.map((m) => m.method),
    ['initialize', 'initialized', 'account/rateLimits/read'],
  )
  assert.deepEqual(messages[2], { method: 'account/rateLimits/read', id: 2 })
})

test('accepts the backward-compatible window without assuming durations, positions, or reset dates', async (t) => {
  const f = await fixture(t)
  assert.deepEqual(
    await f.run({
      rateLimits: {
        primary: { usedPercent: 100, windowDurationMins: null, resetsAt: null },
        secondary: { usedPercent: 2, windowDurationMins: 15 },
      },
      rateLimitsByLimitId: null,
    }),
    [
      { label: 'Primary', usedPercent: 100 },
      { label: '15 min', usedPercent: 2, windowMinutes: 15 },
    ],
  )
  assert.deepEqual(
    await f.run({
      rateLimits: {
        limitId: 'codex',
        primary: null,
        secondary: { usedPercent: 66, windowDurationMins: 300 },
      },
    }),
    [{ label: '5 hours', usedPercent: 66, windowMinutes: 300 }],
  )
})

test('model-specific limits, malformed replies or unknown usage return no speculative values', async (t) => {
  const f = await fixture(t)
  const other = { limitId: 'codex_other', primary: { usedPercent: 20 } }
  for (const data of [
    { rateLimits: other },
    { rateLimitsByLimitId: { codex_other: other } },
    { rateLimitsByLimitId: { codex: other } },
    { rateLimits: { primary: { usedPercent: '20' }, secondary: { usedPercent: null } } },
    { rateLimits: { primary: { usedPercent: -1 }, secondary: { usedPercent: 101 } } },
    {
      rateLimits: {
        primary: { usedPercent: 12, windowDurationMins: -4 },
        secondary: { usedPercent: 13, resetsAt: 1e15 },
      },
    },
    { rateLimits: { primary: null, secondary: null } },
    {},
  ])
    assert.deepEqual(await f.run(data), [])
})

test('rejects an unexpected app-server, RPC error, request, response ID or excessive output', async (t) => {
  const f = await fixture(t)
  for (const mode of [
    'wrong-home',
    'early-exit',
    'bad-json',
    'flood',
    'unknown',
    'auth',
    'tool',
    'wrong-id',
  ]) {
    assert.deepEqual(await f.run({ rateLimits: { primary: { usedPercent: 22 } } }, mode), [])
  }
})

test('a missing or unsafe profile or pre-cancelled read cannot start the app-server', async (t) => {
  const f = await fixture(t)
  const p = f.profile
  for (const bad of [
    undefined,
    { reason: 'unavailable' },
    { ...p, id: 'claude' },
    { ...p, bin: 'codex' },
    { ...p, env: { ...p.env, CODEX_HOME: p.home } },
    { ...p, bin: join(p.home, 'missing') },
  ]) {
    assert.deepEqual(await readChatGPTUsage(bad), [])
  }
  assert.deepEqual(await readChatGPTUsage(p, AbortSignal.abort()), [])
  await chmod(p.env.CODEX_HOME, 0o755)
  assert.deepEqual(await readChatGPTUsage(p), [])
  await assert.rejects(f.read('launch'), { code: 'ENOENT' })
})

test('aborting a pending usage read stops the isolated process without any further RPC', async (t) => {
  const f = await fixture(t)
  const controller = new AbortController()
  t.after(() => controller.abort())
  const run = f.run({}, 'hang', controller.signal)
  // A parallel browser build can delay process startup. Verify the RPC
  // actually reached a live client before exercising cancellation.
  await t.waitFor(
    async () => {
      assert((await f.read('wire')).includes('account/rateLimits/read'))
    },
    { timeout: 7500 },
  )
  const { pid } = JSON.parse(await f.read('launch'))
  assert(Number.isSafeInteger(pid) && pid > 1)
  process.kill(pid, 0)
  controller.abort()
  assert.deepEqual(await run, [])
  await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }), { timeout: 2000 })
  assert.equal((await f.read('wire')).trim().split('\n').length, 3)
})
