import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { join } from 'node:path'
import { PROVIDERS } from './providers.mjs'
import { createSubscriptions } from './subscriptions.mjs'

// All four binaries are replaced with a local test fixture, including when
// exercising the terminal command. No AppleEvents or external calls.
const fake = String.raw`
const fs=require('node:fs')
const home=process.env.CLAUDE_CONFIG_DIR ? require('node:path').dirname(process.env.CLAUDE_CONFIG_DIR) : process.env.HOME
const args=process.argv.slice(2)
fs.appendFileSync(home+'/actions', JSON.stringify({args,env:process.env,cwd:process.cwd()})+'\n')
if (args[0]==='auth' && args[1]==='status') {
  const subscriptionType = fs.existsSync(home+'/approved') ? 'pro' : null
  console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',subscriptionType,email:'owner+one@example.invalid',orgName:'PRIVATE'}))
} else if (args.includes('status')) {
  console.error(fs.existsSync(home+'/approved')?'Logged in using ChatGPT':'Private user id and token')
} else if (args[0]==='app-server') {
  require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
    const msg = JSON.parse(line)
    fs.appendFileSync(home+'/wire', line+'\n')
    if(msg.method==='initialize') console.log(JSON.stringify({id:1,result:{codexHome:process.env.CODEX_HOME}}))
    if(msg.method==='model/list') {
      const data=[
        {model:'gpt-5.6-sol',displayName:'PRIVATE',isDefault:true,defaultReasoningEffort:'low',
          supportedReasoningEfforts:['low','max','ultra','unknown'].map(reasoningEffort=>({reasoningEffort})),
          serviceTiers:[{id:'priority'}]},
        {model:'gpt-5.2',supportedReasoningEfforts:[{reasoningEffort:'high'}],serviceTiers:[]},
        {model:'gpt-5.6-private',hidden:true},
        {model:'--unsafe'},
      ]
      console.log(JSON.stringify({id:2,result:{data}}))
    }
    if(msg.method==='account/read') {
      const type = fs.existsSync(home+'/wrong')?'apiKey':'chatgpt'
      const account = {type,email:'owner@example.invalid',planType:'plus',other:'PRIVATE'}
      if (!fs.existsSync(home+'/hang')) console.log(JSON.stringify({id:2,result:{account}}))
    }
  })
} else if (args[0]==='-p') {
  const input = fs.readFileSync(0,'utf8')
  if (args.includes('--input-format')) {
    const msg = JSON.parse(input)
    fs.appendFileSync(home+'/wire', input)
    const models = ['default','opus','sonnet','fable'].map(value=>({value,
      resolvedModel:value==='fable'?'claude-fable-5-2':value==='sonnet'?'claude-sonnet-5-6':'claude-opus-5-6',
      supportsFastMode:true,supportsEffort:true,supportedEffortLevels:['low','xhigh','max'],description:'PRIVATE'}))
    console.log(JSON.stringify({type:'control_response',response:{request_id:msg.request_id,subtype:'success',response:{models}}}))
  } else if (fs.existsSync(home+'/quota')) console.log(JSON.stringify({type:'result',is_error:true,result:'Usage limit reached'}))
  else if(args.includes('--include-partial-messages')){
    console.log(JSON.stringify({type:'system',subtype:'init',session_id:'s',tools:[]}))
    console.log(JSON.stringify({type:'result',subtype:'success',session_id:'s',result:input}))
  }
  else console.log(JSON.stringify({type:'result',subtype:'success',result:input}))
} else if (args[0]==='exec') {
  console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:fs.readFileSync(0,'utf8')}}))
  console.log(JSON.stringify({type:'turn.completed'}))
}
`

async function setup(t) {
  const base = await mkdtemp(join(tmpdir(), 'rgos-signin-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const directory = join(base, "Owner's RGOS ($HOME)")
  const bin = join(base, 'test-client')
  await mkdir(directory, { mode: 0o700 })
  await writeFile(bin, '#!' + process.execPath + '\n' + fake, { mode: 0o700 })
  const host = Object.fromEntries(PROVIDERS.map((id) => ['RGOS_' + id.toUpperCase() + '_BIN', bin]))
  const launches = []
  const create = (options = {}) =>
    createSubscriptions({
      directory,
      host,
      platform: 'darwin',
      launch: async (cmd) => launches.push(cmd),
      ...options,
    })
  return {
    directory,
    base,
    host,
    create,
    launches,
    home: (id) => join(directory, 'profiles', id),
    calls: async (id) =>
      (await readFile(join(directory, 'profiles', id, 'actions'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
    config: join(directory, 'subscriptions.json'),
  }
}

const row = (response, id) => response.providers.find((p) => p.id === id)
const chat = { provider: 'chatgpt' }
const enable = { ...chat, action: 'enable', confirmed: true }

test('catalog probes are shared, metadata-only and limited to signed-in models', async (t) => {
  const f = await setup(t)
  let updates = 0
  const service = f.create({ onModelsChange: () => updates++ })
  t.after(() => service.close())
  for (const provider of ['claude', 'chatgpt']) {
    await service.action({ provider, action: 'prepare' })
    await writeFile(join(f.home(provider), 'approved'), '')
    await service.action({ ...enable, provider })
  }
  await service.action({ ...enable, provider: 'gemini', model: 'gemini-test' })
  const first = await service.availability({ models: true })
  assert.equal(first.chatgpt.models, undefined)
  assert.deepEqual(first.gemini.models, [{ id: 'gemini-test', label: 'gemini-test', default: true }])
  const providers = await Promise.all(['chatgpt', 'claude'].map(async (waitFor) =>
    (await service.availability({ models: true, waitFor }))[waitFor]))
  assert.equal(updates, 2)
  assert.deepEqual(providers[0].models, [
    { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', default: true, efforts: ['low', 'max', 'ultra'], defaultEffort: 'low', fast: true },
    { id: 'gpt-5.2', label: 'GPT-5.2', efforts: ['high'] },
  ])
  assert.deepEqual(providers[1].models, [
    { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', default: true, efforts: ['low', 'xhigh', 'max'] },
    { id: 'claude-sonnet-5-6', label: 'Claude Sonnet 5.6', efforts: ['low', 'xhigh', 'max'] },
  ])
  assert.doesNotMatch(JSON.stringify(await service.availability({ models: true })), /PRIVATE|example\.invalid/)
  const wire = async (id) => (await readFile(join(f.home(id), 'wire'), 'utf8')).trim().split('\n').map(JSON.parse)
  assert.deepEqual((await wire('chatgpt')).map((x) => x.method), ['initialize', 'initialized', 'model/list'])
  assert.deepEqual(await wire('claude'), [{ type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }])
  await service.action({ ...chat, action: 'disable' })
  assert.equal((await service.availability({ models: true })).chatgpt.models, undefined)
})

test('model selections change the actual client invocation, stay on their provider and reject unsupported settings', async (t) => {
  const f = await setup(t)
  const service = f.create()
  t.after(() => service.close())
  for (const provider of ['claude', 'chatgpt']) {
    await service.action({ provider, action: 'prepare' })
    await writeFile(join(f.home(provider), 'approved'), '')
    await service.action({ ...enable, provider })
  }
  const turn = (id, modelOptions, tools) => service.runWithFallback([id], 'hello', {
    modelProvider: id, modelOptions, tools,
  })
  const last = async (id) => (await f.calls(id)).at(-1).args
  for (const fast of [true, false]) {
    const tools = fast ? { web: true } : undefined
    assert.equal((await turn('chatgpt', { variant: 'gpt-5.6-sol', effort: 'ultra', fast }, tools)).text, 'hello')
    const codex = await last('chatgpt')
    assert.equal(codex[codex.indexOf('--model') + 1], 'gpt-5.6-sol')
    assert(codex.includes('model_reasoning_effort="ultra"'))
    assert(codex.includes(fast ? 'service_tier="fast"' : 'service_tier="default"'))
    assert.equal(codex.at(-1), '-')
    assert.equal((await turn('claude', { variant: 'claude-sonnet-5-6', effort: 'max' }, tools)).text, 'hello')
    const claude = await last('claude')
    assert.equal(claude[claude.indexOf('--model') + 1], 'claude-sonnet-5-6')
    assert.equal(claude[claude.indexOf('--effort') + 1], 'max')
    assert(claude.includes('--restricted'))
  }
  for (const options of [
    { variant: 'gpt-5.2', fast: true }, { variant: 'gpt-5.2', effort: 'ultra' },
    { variant: 'gpt-5.6-private' }, { variant: 'gpt-5.6-sol', fast: 'true' }, { variant: '--unsafe' },
  ]) await assert.rejects(turn('chatgpt', options), { code: 'unavailable' })
  await assert.rejects(turn('claude', { variant: 'claude-opus-5-6', fast: true }), { code: 'unavailable' })
  await writeFile(join(f.home('claude'), 'quota'), '')
  const result = await service.runWithFallback(['claude', 'chatgpt'], 'hello', {
    modelProvider: 'claude', modelOptions: { variant: 'claude-opus-5-6', effort: 'xhigh' },
  })
  assert.equal(result.provider, 'chatgpt')
  assert.doesNotMatch(JSON.stringify(await last('chatgpt')), /--model|service_tier|reasoning_effort/)
})

test('owner identity requires a fresh verified sign-in and stays out of settings and readiness', async (t) => {
  const f = await setup(t)
  const service = f.create()
  t.after(() => service.close())
  for (const provider of ['claude', 'chatgpt']) {
    await service.action({ provider, action: 'prepare' })
    await writeFile(join(f.home(provider), 'approved'), '')
    assert.deepEqual(await service.identity(provider), {})
    await assert.rejects(stat(join(f.home(provider), 'actions')), { code: 'ENOENT' })
    await service.action({ ...enable, provider })
  }
  const wire = join(f.home('chatgpt'), 'wire')
  for (const data of [await service.status(), await service.availability(), await readFile(f.config, 'utf8')])
    assert.doesNotMatch(JSON.stringify(data), /example\.invalid|PRIVATE/)
  await assert.rejects(stat(wire), { code: 'ENOENT' })
  assert.deepEqual(await service.identity('claude'), { email: 'owner+one@example.invalid', plan: 'Pro' })
  assert.deepEqual(await service.identity('chatgpt'), { email: 'owner@example.invalid', plan: 'Plus' })
  const messages = (await readFile(wire, 'utf8')).trim().split('\n').map(JSON.parse)
  assert.deepEqual(messages.map((m) => m.method), ['initialize', 'initialized', 'account/read'])
  assert.deepEqual(messages[2].params, { refreshToken: false })
  await writeFile(join(f.home('chatgpt'), 'wrong'), '')
  assert.deepEqual(await service.identity('chatgpt'), {})
  const before = await readFile(wire, 'utf8')
  for (const provider of ['claude', 'chatgpt']) {
    await rm(join(f.home(provider), 'approved'))
    assert.deepEqual(await service.identity(provider), {})
  }
  assert.equal(await readFile(wire, 'utf8'), before)
  for (const id of ['grok', 'gemini', 'constructor', ['claude']]) assert.deepEqual(await service.identity(id), {})
})

test('disconnect aborts an open account read and suppresses its result', async (t) => {
  const f = await setup(t)
  const service = f.create()
  t.after(() => service.close())
  await service.action({ ...chat, action: 'prepare' })
  const home = f.home('chatgpt')
  for (const name of ['approved', 'hang']) await writeFile(join(home, name), '')
  await service.action(enable)
  const pending = service.identity('chatgpt')
  await t.waitFor(async () => assert.match(await readFile(join(home, 'wire'), 'utf8'), /account\/read/), {
    timeout: 7500,
  })
  await service.action({ ...chat, action: 'disable' })
  assert.deepEqual(await pending, {})
  assert.deepEqual(await service.identity('chatgpt'), {})
})

test('manual sign-in check bypasses the selected cached probe only, without a prompt or settings change', async (t) => {
  const f = await setup(t)
  const service = f.create()
  for (const provider of ['claude', 'chatgpt']) {
    await service.action({ provider, action: 'prepare' })
    await writeFile(join(f.home(provider), 'approved'), '')
    await service.action({ ...enable, provider })
  }
  const saved = await readFile(f.config, 'utf8')
  const status = await service.availability()
  assert(status.claude.ready && status.chatgpt.ready)
  const file = join(f.home('chatgpt'), 'approved')
  await rm(file)
  assert.equal((await service.availability()).chatgpt.ready, true)
  await service.action({ ...chat, action: 'check' })
  assert.equal((await service.availability()).chatgpt.ready, false)
  await writeFile(file, '')
  await service.action({ ...chat, action: 'check' })
  assert.equal((await service.availability()).chatgpt.ready, true)
  assert.equal((await f.calls('claude')).length, 2)
  const calls = await f.calls('chatgpt')
  assert.equal(calls.length, 4)
  assert(calls.every((c) => c.args.includes('status')))
  assert.deepEqual(f.launches, [])
  assert.equal(await readFile(f.config, 'utf8'), saved)
  await assert.rejects(service.action({ ...chat, action: 'check', confirmed: true }), /supported connection/)
})

for (const action of ['prepare', 'login']) {
  test(`first ChatGPT ${action} creates a private CODEX_HOME before use and preserves it on retry`, async (t) => {
    const f = await setup(t)
    const home = f.home('chatgpt')
    const codex = join(home, '.codex')
    const marker = join(codex, 'existing-profile')
    let atLaunch
    const service = f.create({
      launch: async (cmd) => {
        atLaunch = await lstat(codex)
        f.launches.push(cmd)
      },
    })
    await assert.rejects(lstat(codex), { code: 'ENOENT' })
    const result = await service.action({ ...chat, action })
    const dir = action === 'login' ? atLaunch : await lstat(codex)
    assert.ok(dir.isDirectory())
    assert.equal(dir.mode & 0o777, 0o700)
    const command = action === 'login' ? f.launches[0] : result.command
    assert.match(command, /test-client/)
    execFileSync('/bin/sh', ['-c', command], { env: {} })
    const log = JSON.parse(await readFile(join(home, 'actions'), 'utf8'))
    assert.equal(log.env.CODEX_HOME, codex)
    await writeFile(marker, 'preserve me')
    await service.action({ ...chat, action })
    assert.equal(await readFile(marker, 'utf8'), 'preserve me')
    assert.equal((await lstat(codex)).mode & 0o777, 0o700)
  })
}

test('ChatGPT offers device and browser login without changing authorization or status flags', async (t) => {
  const f = await setup(t)
  const service = f.create()
  for (const method of ['device', 'browser']) {
    const { command } = await service.action({ ...chat, action: 'prepare', method })
    await service.action({ ...chat, action: 'login', method })
    assert.equal(f.launches.at(-1), command)
    execFileSync('/bin/sh', ['-c', command], { env: {} })
  }
  const home = f.home('chatgpt')
  await writeFile(join(home, 'approved'), '')
  await service.action(enable)
  const logs = await f.calls('chatgpt')
  const config = ['-c', 'forced_login_method="chatgpt"', '-c', 'cli_auth_credentials_store="file"']
  assert.deepEqual(
    logs.map((log) => log.args),
    [
      ['login', '--device-auth', ...config],
      ['login', ...config],
      ['login', ...config, 'status'],
    ],
  )
})

test('Claude distinguishes a missing plan from a failed login and verifies using the same private profile', async (t) => {
  const f = await setup(t)
  const service = f.create()
  const home = f.home('claude')
  const request = { ...enable, provider: 'claude' }
  const { command } = await service.action({ provider: 'claude', action: 'prepare' })
  execFileSync('/bin/sh', ['-c', command], { env: {} })
  await assert.rejects(service.action(request), /Claude signed in.*plan/)
  assert.equal(row(await service.status(), 'claude').enabled, false)
  await writeFile(join(home, 'approved'), '')
  assert.equal(row(await service.action(request), 'claude').enabled, true)
  const [login, ...probes] = await f.calls('claude')
  assert.equal(probes.length, 2)
  for (const probe of probes) {
    assert.deepEqual(probe.args, ['auth', 'status', '--json'])
    assert.equal(probe.env.HOME, login.env.HOME)
    assert.equal(probe.env.CLAUDE_CONFIG_DIR, login.env.CLAUDE_CONFIG_DIR)
    assert.equal(probe.env.USER, login.env.USER)
  }
})

test('fresh Claude and Codex sign-ins survive restart and fall back in order on quota', async (t) => {
  const f = await setup(t)
  const service = f.create()
  const order = ['claude', 'chatgpt']
  for (const provider of order) {
    await service.action({ provider, action: 'login' })
    execFileSync('/bin/sh', ['-c', f.launches.at(-1)], { env: {} })
    await writeFile(join(f.home(provider), 'approved'), '')
    assert.equal(row(await service.action({ ...enable, provider }), provider).enabled, true)
    const [login, probe, ...extra] = await f.calls(provider)
    assert.deepEqual(
      login.args.slice(0, 2),
      provider === 'claude' ? ['auth', 'login'] : ['login', '--device-auth'],
    )
    assert.ok(probe.args.includes('status'))
    assert.equal(extra.length, 0)
  }

  const restarted = f.create()
  const prompt = 'Summarize a sample report'
  await writeFile(join(f.home('claude'), 'quota'), '')
  const result = await restarted.runWithFallback(order, prompt)
  assert.equal(result.text, prompt)
  assert.equal(result.provider, 'chatgpt')
  assert.deepEqual(
    result.attempts.map(({ provider, status }) => [provider, status]),
    [
      ['claude', 'quota'],
      ['chatgpt', 'ok'],
    ],
  )
  for (const provider of order) {
    const [login, , recheck, turn] = await f.calls(provider)
    assert.ok(recheck.args.includes('status'))
    assert.equal(turn.args[0], provider === 'claude' ? '-p' : 'exec')
    for (const key of ['HOME', 'CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'USER']) {
      assert.equal(recheck.env[key], login.env[key])
      assert.equal(turn.env[key], login.env[key])
    }
  }

  // A persisted selection alone must never send a prompt to an expired account.
  await rm(join(f.home('chatgpt'), 'approved'))
  await assert.rejects(restarted.runWithFallback(order, prompt), { code: 'quota' })
  assert.equal((await f.calls('chatgpt')).filter(({ args }) => args[0] === 'exec').length, 1)
  await rm(join(f.home('claude'), 'quota'))
  const resumed = await restarted.runWithFallback(order, prompt)
  assert.equal(resumed.provider, 'claude')
  assert.equal(resumed.attempts.length, 1)
})

test('ChatGPT refuses a linked CODEX_HOME before issuing a command or launching sign-in', async (t) => {
  const f = await setup(t)
  const service = f.create()
  const home = f.home('chatgpt')
  await mkdir(home, { recursive: true, mode: 0o700 })
  await symlink(f.base, join(home, '.codex'))
  for (const action of ['prepare', 'login']) {
    await assert.rejects(service.action({ ...chat, action }), /private/i)
  }
  assert.equal(f.launches.length, 0)
})

test('status is offline, and sign-in opens only fixed, single-provider commands after a local request', async (t) => {
  const f = await setup(t)
  const service = f.create()
  const state = await service.status()
  assert.equal(state.canLaunch, true)
  assert.ok(
    state.providers.every(
      (p) => p.installed && !p.enabled && !p.managed && p.installUrl.startsWith('https://'),
    ),
  )
  assert.equal(f.launches.length, 0)
  await assert.rejects(stat(join(f.directory, 'profiles')), { code: 'ENOENT' })
  const args = {
    chatgpt: [
      'login',
      '--device-auth',
      '-c',
      'forced_login_method="chatgpt"',
      '-c',
      'cli_auth_credentials_store="file"',
    ],
    claude: ['auth', 'login', '--claudeai'],
    grok: ['login', '--device-auth'],
    gemini: ['--no-server', 'login'],
  }
  for (const provider of PROVIDERS) {
    const manual = await service.action({ provider, action: 'prepare' })
    const result = await service.action({ provider, action: 'login' })
    assert.equal(row(result, provider).enabled, false)
    assert.equal(result.command, undefined)
    assert.equal(f.launches.at(-1), manual.command)
    assert.match(manual.command, /test-client/)
    execFileSync('/bin/sh', ['-c', manual.command], {
      env: { OPENAI_API_KEY: 'never-pass', NODE_OPTIONS: 'hidden' },
    })
    const home = f.home(provider)
    const log = JSON.parse(await readFile(join(home, 'actions'), 'utf8'))
    assert.deepEqual(log.args, args[provider])
    assert.equal(await realpath(log.cwd), await realpath(home))
    const macClaude = provider === 'claude' && process.platform === 'darwin'
    assert.equal(log.env.HOME, macClaude ? userInfo().homedir : home)
    if (provider === 'claude') assert.equal(log.env.CLAUDE_CONFIG_DIR, join(home, '.claude'))
    if (macClaude) {
      assert.equal(log.env.USER, userInfo().username)
      assert.equal(log.env.LOGNAME, userInfo().username)
      assert.equal(log.env.ANTHROPIC_CONFIG_DIR, join(home, '.config', 'anthropic'))
    }
    assert.doesNotMatch(JSON.stringify(log), /never-pass|hidden/)
    assert.equal((await stat(home)).mode & 0o777, 0o700)
  }
  assert.equal(f.launches.length, 4)
  await assert.rejects(stat(f.config), { code: 'ENOENT' })
})

test('only persisted changes to account selection invalidate a usage hold', async (t) => {
  const f = await setup(t)
  const changes = []
  const service = f.create({ onAccountChange: (id) => changes.push(id) })
  await assert.rejects(service.action(enable))
  await writeFile(join(f.home('chatgpt'), 'approved'), '')
  await service.action(enable)
  await service.action({ ...chat, action: 'check' })
  await service.action(enable)
  assert.deepEqual(changes, ['chatgpt'])
  await service.action({ ...chat, action: 'disable' })
  await service.action({ ...chat, action: 'disable' })
  assert.deepEqual(changes, ['chatgpt', 'chatgpt'])
})

test('enabling requires confirmation and a verified sign-in, persists no secrets, and disabling takes effect immediately', async (t) => {
  const f = await setup(t)
  const service = f.create()
  await assert.rejects(service.action({ ...enable, confirmed: 'true' }), /Confirm plan/)
  await assert.rejects(service.action(enable), (error) => error.expose && !error.message.includes('Private'))
  assert.equal((await service.availability()).chatgpt.ready, false)
  await assert.rejects(stat(f.config), { code: 'ENOENT' })
  await writeFile(join(f.home('chatgpt'), 'approved'), '')
  assert.equal(row(await service.action(enable), 'chatgpt').enabled, true)
  assert.equal((await service.availability()).chatgpt.ready, true)
  assert.equal((await service.runWithFallback(['claude', 'chatgpt'], 'hello')).text, 'hello')
  assert.deepEqual(JSON.parse(await readFile(f.config, 'utf8')), { chatgpt: { enabled: true, model: '' } })
  assert.equal((await stat(f.config)).mode & 0o777, 0o600)
  const restarted = f.create()
  assert.equal(row(await restarted.status(), 'chatgpt').enabled, true)
  await assert.rejects(restarted.action({ ...chat, action: 'login' }), /Disable/)
  await restarted.action({ ...chat, action: 'disable' })
  assert.equal((await restarted.availability()).chatgpt.ready, false)
  await assert.rejects(restarted.runWithFallback(['chatgpt'], 'hello'), { code: 'unavailable' })
  assert.equal(row(await f.create().status(), 'chatgpt').enabled, false)
  assert.ok(await stat(join(f.home('chatgpt'), 'approved')))
})

test('remote and non-Mac instances cannot launch applications; unsupported fields and launch failures are safe', async (t) => {
  const f = await setup(t)
  for (const service of [f.create({ remote: true }), f.create({ platform: 'linux' })]) {
    assert.equal((await service.status()).canLaunch, false)
    await assert.rejects(service.action({ ...chat, action: 'login' }), /manual/)
    assert.match((await service.action({ ...chat, action: 'prepare' })).command, /test-client/)
  }
  for (const req of [
    { provider: 'constructor', action: 'login' },
    { ...chat, action: 'login', args: ['-p'] },
    { ...chat, action: 'login', command: 'anything' },
    { ...chat, action: 'login', method: '--with-api-key' },
    { ...chat, action: 'prepare', method: ['device'] },
    { ...chat, action: 'login', method: null },
    { ...enable, method: 'device' },
    { provider: 'claude', action: 'prepare', method: 'device' },
    { ...chat, action: 'install' },
    null,
  ])
    await assert.rejects(f.create().action(req), /supported connection/)
  assert.equal(f.launches.length, 0)
  const denied = f.create({
    launch: async () => {
      throw Error('sensitive-path')
    },
  })
  await assert.rejects(denied.action({ ...chat, action: 'login' }), /Terminal could not open/)
})

test('models are validated, host settings take precedence, and invalid local profiles cannot run', async (t) => {
  const f = await setup(t)
  const service = f.create()
  for (const model of [undefined, 'grok-4.7', 'gemini-auto', 'gemini-1 --model other', ['gemini-test']])
    await assert.rejects(service.action({ ...enable, provider: 'gemini', model }), /model ID/)
  await service.action({ ...enable, provider: 'gemini', model: 'gemini-test' })
  assert.equal(row(await f.create().status(), 'gemini').model, 'gemini-test')
  const host = { ...f.host, RGOS_GEMINI_SUBSCRIPTION_VERIFIED: '0' }
  const managed = f.create({ host })
  assert.equal(row(await managed.status(), 'gemini').managed, true)
  assert.equal((await managed.availability()).gemini.ready, false)
  await assert.rejects(managed.action({ ...enable, provider: 'gemini', model: 'gemini-test' }), /managed/)
  assert.equal(host.RGOS_GEMINI_SUBSCRIPTION_VERIFIED, '0')
  await chmod(f.config, 0o644)
  assert.equal(row(await f.create().status(), 'gemini').enabled, false)
  await symlink(f.base, f.home('chatgpt'))
  await assert.rejects(service.action({ ...chat, action: 'login' }), /private/)
  assert.equal(f.launches.length, 0)
})
