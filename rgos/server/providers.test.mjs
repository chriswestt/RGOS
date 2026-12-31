import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { delimiter, dirname, join } from 'node:path'
import { tmpdir, userInfo } from 'node:os'
import { PROVIDERS, availability, loginProfile, runProvider, runWithFallback } from './providers.mjs'

const fail = (code) => Object.assign(new Error('private CLI details'), { code })
test('honors order, skips unavailable subscriptions and removes duplicate retries', async () => {
  const seen = []
  const answer = await runWithFallback(['claude', 'claude', 'gemini', 'grok', 'chatgpt'], 'check', {
    run: async (id) => {
      if (id === 'claude') throw fail('quota')
      if (id === 'gemini') throw fail('unavailable')
      if (id === 'grok') throw fail('transient')
      return 'done'
    },
    onAttempt: (attempt) => seen.push(attempt),
  })
  assert.equal(answer.provider, 'chatgpt')
  assert.equal(answer.text, 'done')
  assert.deepEqual(answer.attempts, seen)
  assert.deepEqual(
    seen.map((a) => a.provider),
    PROVIDERS,
  )
  assert.doesNotMatch(JSON.stringify(seen), /private/)
})

test('exhaustion pauses without adding a paid provider', async () => {
  let count = 0
  await assert.rejects(
    runWithFallback(['claude', 'gemini'], 'check', {
      run: async () => {
        throw fail(++count === 1 ? 'quota' : 'unavailable')
      },
    }),
    { code: 'quota' },
  )
  assert.equal(count, 2)
  await assert.rejects(runWithFallback(['other'], 'check'), { code: 'failed' })
  await assert.rejects(runWithFallback([], 'check'), { code: 'unavailable' })
})

test('a denial, ambiguous error, malformed response or cancellation is terminal', async () => {
  for (const code of ['denied', 'unknown', 'malformed', 'canceled']) {
    const controller = new AbortController()
    let count = 0
    await assert.rejects(
      runWithFallback(PROVIDERS, 'check', {
        signal: controller.signal,
        run: async () => {
          count++
          if (code === 'malformed') return ''
          if (code === 'canceled') controller.abort()
          throw fail(code)
        },
      }),
      { code: code === 'denied' ? 'denied' : 'failed' },
    )
    assert.equal(count, 1)
  }
})

// Each fake executable uses stdin or JSON-RPC. Nothing talks to a live account.
const mock = String.raw`
const fs = require('node:fs')
const args = process.argv.slice(2)
const home = process.env.CLAUDE_CONFIG_DIR ? require('node:path').dirname(process.env.CLAUDE_CONFIG_DIR) : process.env.HOME
const kind = home.split('/').at(-1)
const mode = fs.existsSync(home+'/mode') ? fs.readFileSync(home+'/mode','utf8') : 'ok'
const log = obj => console.log(JSON.stringify(obj))
fs.appendFileSync(home+'/log', JSON.stringify({env:process.env,args,cwd:process.cwd()})+'\n')
if (kind==='grok') {
  require('node:readline').createInterface({input:process.stdin}).on('line',line => {
    const {id,params} = JSON.parse(line)
    const update = (text, sessionId='session', sessionUpdate='agent_message_chunk') =>
      ({method:'session/update',params:{sessionId,update:{sessionUpdate,content:{type:'text',text}}}})
    if (id===1 && ['tail','tool_call','tool_call_update'].includes(mode)) {
      const early=update('No active session','session',mode==='tail'?'agent_message_chunk':mode)
      delete early.params.sessionId
      log(early)
    }
    if (id===1) log({id,result:{authMethods:[{id:mode==='api'?'xai.api_key':'cached_token'}]}})
    if (id===2 && params.methodId==='cached_token') log({id,result:{}})
    if (id===3) log({id,result:{sessionId:'session',models:{currentModelId:mode==='router'?'auto':'grok-4.7'}}})
    if (id===4) {
      if (mode==='tool') return log({id:1,method:'session/request_permission'})
      if (!['all-late','foreign-only'].includes(mode)) log(update(params.prompt[0].text))
      log({id,result:{stopReason:mode==='refusal'?'refusal':'end_turn'}})
      if (mode==='tail') {
        log(update('Other session','foreign'))
        setTimeout(()=>log(update(' final')),150)
        setTimeout(()=>log(update(' words.')),340)
      }
      if (mode==='all-late') setTimeout(()=>{
        fs.writeSync(1,JSON.stringify(update('After completion')))
        process.exit(0)
      },45)
      if (mode==='foreign-only') log(update('Wrong answer','other'))
      if (mode==='late-tool') setTimeout(()=>log(update('','session','tool_call')),35)
      if (mode==='late-refusal') setTimeout(()=>log({id,result:{stopReason:'refusal'}}),35)
      if (mode==='late-error') log({id,error:{message:'quota exhausted'}})
      if (mode==='endless') {
        fs.writeFileSync(home+'/draining','yes')
        setInterval(()=>log(update(' still running')),45)
      }
    }
  })
} else if (args[0]==='auth') {
  log({loggedIn:true,authMethod:mode==='api'?'api_key':'claude.ai',apiProvider:'firstParty',subscriptionType:'max'})
} else if (args.includes('login')) {
  if (kind==='chatgpt') console.error(mode==='api'?'Logged in using API key':'Logged in using ChatGPT')
  else if (mode==='api') process.exitCode=1
} else {
  const input = fs.readFileSync(0,'utf8')
  if (mode==='quota') {console.error('429 quota exceeded private session data'); process.exitCode=1}
  else if (mode==='rate') {console.error('rate limit exceeded private session data'); process.exitCode=1}
  else if (mode==='busy') {console.error('HTTP 429 private session data'); process.exitCode=1}
  else if (mode==='deny') {console.error('Policy refused 429'); process.exitCode=1}
  else if(kind==='claude' && args.includes('--include-partial-messages')){
    if(mode==='no-init') return log({type:'result',subtype:'success',result:'unauthorized'})
    const session_id='fixture-session'
    const send=(type,rest={})=>log({session_id,type,...rest})
    const event=(type,index,rest={})=>send('stream_event',{event:{type,index,...rest}})
    send('system',{subtype:'init',tools:mode==='tools'?['bash']:[],apiKeySource:'none',mcp_servers:[]})
    event('content_block_start',0,{content_block:{type:'thinking'}})
    event('content_block_delta',0,{delta:{type:'thinking_delta',thinking:'Never display internal reasoning'}})
    event('content_block_delta',0,{delta:{type:'text_delta',text:'Not an answer block'}})
    event('content_block_stop',0)
    if(mode==='other') send('system',{session_id:'another'})
    if(mode==='tool') event('content_block_start',1,{content_block:{type:'tool_use'}})
    event('content_block_start',1,{content_block:{type:'text',text:''}})
    event('content_block_delta',1,{delta:{type:'text_delta',text:'{"text":"First '}})
    event('content_block_delta',1,{delta:{type:'text_delta',text:'words."}'}})
    event('content_block_stop',1)
    send('assistant',{message:{content:[{type:'text',text:'Full response'}]}})
    if(mode!=='unfinished')send('result',{subtype:'success',result:input,stop_reason:['refusal','max_tokens','model_context_window_exceeded'].includes(mode)?mode:'end_turn'})
  }
  else if (kind==='claude') log({type:'result',subtype:'success',result:input})
  else if (kind==='gemini') {
    const agent = fs.readFileSync('.agents/agents/rgos-review.md','utf8')
    if (!agent.includes('tools: []') || !agent.includes('excludeDefaultComponents: true')) process.exit(1)
    log({event:'init',init:{agent:'rgos-review',model:'gemini-test',tools:mode==='tool'?['run_command']:[],permission_mode:'request-review'}})
    if (mode==='subagent') log({event:'step_update',step_update:{subagent_info:{subagents:[{role:'helper'}]}}})
    if (mode==='plan-limit' || mode==='blocked') {
      log({event:'result',result:{status:'ERROR',error:mode==='blocked'?'Policy refused 429':'quota exhausted private session data'}})
      if (mode==='blocked') process.exitCode=1
    } else log({event:'result',result:{status:'SUCCESS',response:JSON.parse(input).message.content}})
  } else {
    log({type:'thread.started'})
    log({type:'item.completed',item:{type:'error',message:mode==='unknown-notice'?'Other diagnostic':
      'Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; enable \`features.code_mode_host\` and install \`codex-code-mode-host\`.'}})
    if (mode==='tool') log({type:'item.started',item:{type:'command_execution'}})
    log({type:'item.completed',item:{type:'agent_message',text:input}})
    log({type:'turn.completed'})
  }
}`

async function setup(t) {
  const base = await mkdtemp(join(tmpdir(), 'rgos-provider-test-'))
  const original = { ...process.env }
  t.after(async () => {
    for (const key of Object.keys(process.env)) if (!(key in original)) delete process.env[key]
    Object.assign(process.env, original)
    await rm(base, { recursive: true, force: true })
  })
  process.env.RGOS_AUTH_DIR = base
  for (const key of [
    'XAI_API_KEY',
    'ANTHROPIC_API_KEY',
    'ANTHROPIC_CONFIG_DIR',
    'CLAUDE_CONFIG_DIR',
    'CLAUDE_CODE_OAUTH_TOKEN',
    'OPENAI_API_KEY',
    'GEMINI_API_KEY',
    'NODE_OPTIONS',
    'RGOS_SECRET',
  ])
    process.env[key] = 'sensitive-do-not-pass'
  const bin = join(base, 'fake-cli')
  await writeFile(bin, '#!' + process.execPath + '\n' + mock, { mode: 0o700 })
  for (const id of PROVIDERS) {
    await mkdir(join(base, id), { mode: 0o700 })
    const key = 'RGOS_' + id.toUpperCase()
    process.env[key + '_BIN'] = bin
    process.env[key + '_MODEL'] = id === 'grok' ? 'grok-4.7' : id + '-test'
    delete process.env[key + '_SUBSCRIPTION_VERIFIED']
  }
  return {
    base,
    enable: () => {
      for (const id of PROVIDERS) process.env['RGOS_' + id.toUpperCase() + '_SUBSCRIPTION_VERIFIED'] = '1'
    },
    mode: (id, mode) => writeFile(join(base, id, 'mode'), mode),
    log: async (id) =>
      (await readFile(join(base, id, 'log'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
  }
}

test('env-node clients find the pinned runtime without inheriting shell paths or secrets', async (t) => {
  const f = await setup(t)
  process.env.PATH = f.base
  const bin = join(f.base, 'mock-npm-client')
  await writeFile(bin, '#!/usr/bin/env node\nconsole.log(process.execPath)\n', { mode: 0o700 })
  const { env, home } = await loginProfile('chatgpt', { RGOS_AUTH_DIR: f.base, RGOS_CHATGPT_BIN: bin })
  const paths = env.PATH.split(delimiter)
  assert.deepEqual(paths.slice(0, 2), ['/usr/bin', '/bin'])
  assert.equal(paths.includes(f.base), false)
  assert.ok(paths.slice(0, 3).includes(dirname(process.execPath)))
  assert.doesNotMatch(JSON.stringify(env), /sensitive-do-not-pass/)
  // Linux may already provide a system node. A Mac with only nvm must
  // resolve the exact runtime used by the app, without running a login.
  const expected = await realpath('/usr/bin/node').catch(() =>
    realpath('/bin/node').catch(() => process.execPath),
  )
  assert.equal(execFileSync(bin, [], { cwd: home, env, encoding: 'utf8' }).trim(), expected)
})

test('explicit opt-in and isolated CLI homes are mandatory', async (t) => {
  const f = await setup(t)
  const states = await availability()
  for (const id of PROVIDERS) {
    assert.equal(states[id].ready, false)
    await assert.rejects(runProvider(id, 'example'), { code: 'unavailable' })
    await assert.rejects(f.log(id), { code: 'ENOENT' })
  }
  f.enable()
  process.env.RGOS_AUTH_DIR = 'relative'
  await assert.rejects(runProvider('claude', 'example'), { code: 'unavailable' })
  process.env.RGOS_AUTH_DIR = f.base
  delete process.env.RGOS_GROK_MODEL
  process.env.RGOS_GEMINI_MODEL = 'other-provider'
  for (const id of ['grok', 'gemini'])
    await assert.rejects(runProvider(id, 'example'), { code: 'unavailable' })
})

test('doctor reports PATH and invalid overrides without launching clients or exposing secrets', async (t) => {
  const f = await setup(t)
  f.enable()
  const env = { ...process.env, PATH: f.base, RGOS_CLAUDE_BIN: join(f.base, 'sensitive-do-not-pass') }
  delete env.NODE_OPTIONS
  await symlink(join(f.base, 'fake-cli'), join(f.base, 'codex'))
  const report = execFileSync(process.execPath, [fileURLToPath(new URL('./doctor.mjs', import.meta.url))], {
    env,
    encoding: 'utf8',
  })
  assert.match(report, /chatgpt \(codex\) • found in PATH/)
  assert.match(report, /fix RGOS_CLAUDE_BIN/)
  assert.doesNotMatch(report, /sensitive-do-not-pass|rgos-provider-test-|gemini-test/)
  for (const id of PROVIDERS) await assert.rejects(f.log(id), { code: 'ENOENT' })
})

test('doctor distinguishes app-managed clients and catches a missing or unsafe external CODEX_HOME offline', async (t) => {
  const f = await setup(t)
  const path = join(f.base, 'chatgpt', '.codex')
  // A separate directory avoids collisions with the profile names.
  const bin = join(f.base, 'client-bin')
  await mkdir(bin)
  for (const client of ['codex', 'claude', 'agy', 'grok'])
    await symlink(join(f.base, 'fake-cli'), join(bin, client))
  const home = join(f.base, 'fixture-home')
  await mkdir(home, { mode: 0o700 })
  const env = { PATH: bin, HOME: home, RGOS_AUTH_DIR: f.base }
  const doctor = () =>
    execFileSync(process.execPath, [fileURLToPath(new URL('./doctor.mjs', import.meta.url))], {
      env,
      encoding: 'utf8',
    })
  const app = doctor()
  assert.equal(app.match(/found in PATH/g)?.length, 4)
  assert.equal(app.match(/App-managed/g)?.length, 4)
  assert.doesNotMatch(app, /SUBSCRIPTION_VERIFIED|RGOS_AUTH_DIR|_MODEL|rgos-provider-test-/)
  env.RGOS_CHATGPT_SUBSCRIPTION_VERIFIED = '1'
  const missing = doctor()
  assert.match(missing, /private chatgpt\/\.codex/)
  assert.doesNotMatch(missing, /Host settings present/)
  await assert.rejects(readFile(path), { code: 'ENOENT' })
  await mkdir(path, { mode: 0o700 })
  await chmod(path, 0o755)
  assert.match(doctor(), /private chatgpt\/\.codex/)
  await chmod(path, 0o700)
  assert.match(doctor(), /Host settings present/)
  for (const id of PROVIDERS) await assert.rejects(f.log(id), { code: 'ENOENT' })
})

test('unsafe roots, linked profiles and inherited client settings stop before login', async (t) => {
  const f = await setup(t)
  f.enable()
  await chmod(f.base, 0o755)
  await assert.rejects(runProvider('claude', 'check'), { code: 'unavailable' })
  await chmod(f.base, 0o700)
  await symlink(f.base, join(f.base, 'claude', '.claude'))
  await writeFile(join(f.base, 'chatgpt', '.env'), 'OPENAI_API_KEY=ignored')
  await mkdir(join(f.base, 'gemini', '.gemini', 'antigravity-cli'), { recursive: true })
  await writeFile(
    join(f.base, 'gemini', '.gemini', 'antigravity-cli', 'settings.json'),
    '{"useG1Credits":true}',
  )
  await mkdir(join(f.base, 'grok', '.grok'))
  await writeFile(join(f.base, 'grok', '.grok', 'config.toml'), '[models]')
  for (const id of PROVIDERS) {
    await assert.rejects(runProvider(id, 'check'), { code: 'unavailable' })
    await assert.rejects(f.log(id), { code: 'ENOENT' })
  }
})

test('native CLIs receive literal stdin, private profiles and restricted tool access', async (t) => {
  const f = await setup(t)
  f.enable()
  const prompt = '--model override; $(echo injection)\n一个 test "quoted"'
  const state = await availability()
  for (const id of PROVIDERS) {
    assert.equal(state[id].ready, true, id)
    assert.equal(await runProvider(id, prompt), prompt)
    const calls = await f.log(id)
    for (const call of calls) {
      const home = join(f.base, id)
      const macClaude = id === 'claude' && process.platform === 'darwin'
      assert.equal(call.env.HOME, macClaude ? userInfo().homedir : home)
      if (id === 'claude') assert.equal(call.env.CLAUDE_CONFIG_DIR, join(home, '.claude'))
      if (macClaude) {
        assert.equal(call.env.USER, userInfo().username)
        assert.equal(call.env.LOGNAME, userInfo().username)
        assert.equal(call.env.ANTHROPIC_CONFIG_DIR, join(home, '.config', 'anthropic'))
        assert.equal(call.env.XDG_CONFIG_HOME, join(home, '.config'))
      }
      assert.doesNotMatch(JSON.stringify(call), /sensitive-do-not-pass|injection|override/)
      assert.notEqual(call.cwd, process.cwd())
    }
    const args = calls.at(-1).args
    if (['grok', 'claude'].includes(id)) assert.equal(args[args.indexOf('--tools') + 1], '')
    if (id === 'gemini') {
      assert.ok(args.includes('rgos-review') && args.includes('--no-server'))
      assert.equal(JSON.parse(args[args.indexOf('--settings') + 1]).useG1Credits, false)
    }
    if (id === 'chatgpt') {
      assert.ok(args.includes('read-only') && args.includes('--ignore-user-config'))
      assert.equal(args[args.indexOf('shell_tool') - 1], '--disable')
    }
  }
})

test('no automatic billing router, including a CLI ignoring a pinned model', async (t) => {
  const f = await setup(t)
  f.enable()
  await f.mode('grok', 'router')
  await assert.rejects(runProvider('grok', 'check'), { code: 'unavailable' })
  process.env.RGOS_GROK_MODEL = 'grok-build-router'
  process.env.RGOS_GEMINI_MODEL = 'gemini-auto'
  for (const id of ['grok', 'gemini']) await assert.rejects(runProvider(id, 'check'), { code: 'unavailable' })
})

test('Grok accepts late answer chunks only from the active session through quiet or clean EOF', async (t) => {
  const f = await setup(t)
  f.enable()
  await f.mode('grok', 'tail')
  assert.equal(await runProvider('grok', 'First'), 'First final words.')
  await f.mode('grok', 'all-late')
  assert.equal(await runProvider('grok', 'First'), 'After completion')
  await f.mode('grok', 'foreign-only')
  await assert.rejects(runWithFallback(['grok', 'claude'], 'First'), { code: 'failed' })
  await assert.rejects(f.log('claude'), { code: 'ENOENT' })
})

test(
  'Grok refuses ambiguous tails, tools and cancellation without retrying elsewhere',
  { timeout: 8000 },
  async (t) => {
    const f = await setup(t)
    f.enable()
    const run = (signal) => runWithFallback(['grok', 'claude'], 'First', { signal })
    for (const mode of ['tool_call', 'tool_call_update', 'refusal', 'late-refusal', 'late-tool']) {
      await f.mode('grok', mode)
      await assert.rejects(run(), { code: 'denied' })
    }
    await f.mode('grok', 'late-error')
    await assert.rejects(run(), { code: 'failed' })
    await f.mode('grok', 'endless')
    const controller = new AbortController()
    const canceled = assert.rejects(run(controller.signal), { code: 'failed' })
    for (let i = 0; i < 100; i++) {
      if (await readFile(join(f.base, 'grok', 'draining'), 'utf8').catch(() => '')) break
      await new Promise((resolve) => setTimeout(resolve, 10))
    }
    controller.abort()
    await canceled
    await assert.rejects(run(), { code: 'failed' })
    await assert.rejects(f.log('claude'), { code: 'ENOENT' })
  },
)

test('Antigravity handles streamed error strings and stops unauthorized subagents', async (t) => {
  const f = await setup(t)
  f.enable()
  await f.mode('gemini', 'plan-limit')
  const result = await runWithFallback(['gemini', 'claude'], 'check')
  assert.deepEqual(
    result.attempts.map(({ status }) => status),
    ['quota', 'ok'],
  )
  assert.doesNotMatch(JSON.stringify(result), /private session data/)
  for (const mode of ['blocked', 'subagent']) {
    await f.mode('gemini', mode)
    await assert.rejects(runWithFallback(['gemini', 'claude'], 'check'), { code: 'denied' })
  }
  assert.equal((await f.log('claude')).length, 2) // One probe and one permitted fallback only.
})

test('rechecks login, rejects API-only sessions, disallows tool requests and redacts diagnostics', async (t) => {
  const f = await setup(t)
  f.enable()
  for (const id of PROVIDERS) {
    await f.mode(id, 'api')
    await assert.rejects(runProvider(id, 'check'), { code: 'unavailable' })
    if (id === 'claude') continue
    await f.mode(id, 'tool')
    await assert.rejects(runProvider(id, 'check'), { code: 'denied' })
  }
  await f.mode('claude', 'quota')
  await assert.rejects(runProvider('claude', 'check'), { code: 'quota', message: 'Usage limit reached' })
  await f.mode('claude', 'deny')
  await assert.rejects(runWithFallback(PROVIDERS, 'check'), { code: 'denied' })
})

test('temporary rate limits do not claim plan exhaustion, leak details or override denials', async (t) => {
  const f = await setup(t)
  f.enable()
  for (const mode of ['rate', 'busy']) {
    await f.mode('claude', mode)
    await assert.rejects(runProvider('claude', 'hello'), { code: 'rate', message: 'Rate limit reached' })
    const answer = await runWithFallback(['claude', 'chatgpt'], 'hello')
    assert.deepEqual(
      answer.attempts.map((a) => a.status),
      ['rate', 'ok'],
    )
    assert.doesNotMatch(JSON.stringify(answer), /private session|allowance|quota/i)
  }
  await f.mode('chatgpt', 'quota')
  await assert.rejects(runWithFallback(['claude', 'chatgpt'], 'hello'), { code: 'quota' })
  await f.mode('chatgpt', 'deny')
  await assert.rejects(runWithFallback(['claude', 'chatgpt'], 'hello'), { code: 'denied' })
})

test('Claude text previews isolate answer blocks and preserve the authoritative result', async (t) => {
  const f = await setup(t)
  f.enable()
  const pieces = []
  const onPartial = (...part) => pieces.push(part)
  const final = await runWithFallback(['claude'], 'verified final', { onPartial })
  assert.deepEqual(pieces, [
    ['claude', '{"text":"First '],
    ['claude', 'words."}'],
  ])
  assert.equal(final.text, 'verified final')
  const { args } = (await f.log('claude')).at(-1)
  assert.ok(args.includes('--verbose'))
  assert.ok(args.includes('--include-partial-messages'))
  assert.equal(args[args.indexOf('--output-format') + 1], 'stream-json')
  assert.equal(args[args.indexOf('--tools') + 1], '')
  const settings = JSON.parse(args[args.indexOf('--settings') + 1])
  assert.equal(settings.enabledPlugins['cc-plugin-agents-md@builtin'], false)
  assert.ok(Object.values(settings.enabledPlugins).every(enabled => enabled === false))
  for (const mode of [
    'other',
    'tool',
    'tools',
    'refusal',
    'unfinished',
    'no-init',
    'max_tokens',
    'model_context_window_exceeded',
  ]) {
    pieces.length = 0
    await f.mode('claude', mode)
    await assert.rejects(runWithFallback(['claude', 'chatgpt'], 'check', { onPartial }), {
      code: ['unfinished', 'max_tokens', 'model_context_window_exceeded'].includes(mode)
        ? 'failed'
        : 'denied',
    })
    if (['other', 'tool', 'tools', 'no-init'].includes(mode)) assert.deepEqual(pieces, [])
  }
  await assert.rejects(f.log('chatgpt'), { code: 'ENOENT' })
})

test('an unrecognized Codex diagnostic still stops the chat', async (t) => {
  const f = await setup(t)
  f.enable()
  await f.mode('chatgpt', 'unknown-notice')
  await assert.rejects(runProvider('chatgpt', 'check'), { code: 'denied' })
})

test('Grok streams only current-session answer chunks including delayed text', async (t) => {
  const f = await setup(t)
  f.enable()
  await f.mode('grok', 'tail')
  const pieces = []
  const result = await runWithFallback(['grok'], 'First', { onPartial: (...args) => pieces.push(args) })
  assert.deepEqual(pieces, [
    ['grok', 'First'],
    ['grok', ' final'],
    ['grok', ' words.'],
  ])
  assert.equal(result.text, 'First final words.')
})
