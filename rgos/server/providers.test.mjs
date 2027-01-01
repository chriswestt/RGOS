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

test('a denial, ambiguous error or malformed response tries every model once, cancellation none', async () => {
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
    assert.equal(count, code === 'canceled' ? 1 : PROVIDERS.length)
  }
})

test('the final error keeps a refusal over a missing fallback, and a limit over a refusal', async () => {
  for (const [codes, code] of [
    [['denied', 'unavailable'], 'denied'],
    [['unavailable', 'failed'], 'failed'],
    [['denied', 'quota'], 'quota'],
    [['transient', 'denied'], 'transient'],
  ]) {
    let next = 0
    await assert.rejects(
      runWithFallback(['claude', 'chatgpt'], 'check', {
        run: async () => {
          throw fail(codes[next++])
        },
      }),
      { code },
    )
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
  else if (kind==='claude' && mode.startsWith('agent')) claudeAgent(input)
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
  } else if (mode.startsWith('agent')) codexAgent(input)
  else {
    log({type:'thread.started'})
    log({type:'item.completed',item:{type:'error',message:mode==='unknown-notice'?'Other diagnostic':
      'Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; enable \`features.code_mode_host\` and install \`codex-code-mode-host\`.'}})
    if (mode==='tool') log({type:'item.started',item:{type:'command_execution'}})
    log({type:'item.completed',item:{type:'agent_message',text:input}})
    log({type:'turn.completed'})
  }
}
function hang() { setInterval(()=>{},1000) }
function transient() { console.error('service unavailable'); process.exitCode=1 }
function deny() { console.error('Policy refused this'); process.exitCode=1 }
// Replays the Claude Code agent-mode events measured on the server.
function claudeAgent(input) {
  if (mode==='agent-transient') return transient()
  if (mode==='agent-hang') return hang()
  const at = args.indexOf('--mcp-config')
  if (at>=0) fs.writeFileSync(home+'/mcp', JSON.stringify({
    mode: fs.statSync(args[at+1]).mode & 0o777, path: args[at+1], body: JSON.parse(fs.readFileSync(args[at+1],'utf8')),
  }))
  const session_id='fixture-session'
  const send=(type,rest={})=>log({session_id,type,...rest})
  const event=(type,rest={})=>send('stream_event',{parent_tool_use_id:null,event:{type,...rest}})
  const servers=[{name:'rgos',status:'connected',source:'dynamic'}]
  send('system',{subtype:'init',apiKeySource:'none',
    tools:['WebFetch','WebSearch','mcp__rgos__spike_echo'].concat(mode==='agent-init-tool'?['Bash']:[]),
    mcp_servers:mode==='agent-server'?servers.concat({name:'other'}):servers,
    plugins:mode==='agent-plugin'?[{name:'p'}]:[]})
  send('system',{subtype:'status'})
  log({type:'rate_limit_event',session_id})
  if (mode==='agent-orphan') return send('user',{parent_tool_use_id:null,message:{content:[{type:'tool_result',tool_use_id:'nope',content:'x'}]}})
  if (mode==='agent-subagent') return send('assistant',{parent_tool_use_id:'t1',message:{content:[{type:'text',text:'sub'}]}})
  const use=(index,id,name)=>{
    const block={type:'tool_use',id,name,input:{},caller:{type:'direct'}}
    event('content_block_start',{index,content_block:block})
    event('content_block_delta',{index,delta:{type:'input_json_delta',partial_json:'{}'}})
    event('content_block_stop',{index})
    send('assistant',{parent_tool_use_id:null,message:{content:[block],stop_reason:null}})
    event('message_delta',{delta:{stop_reason:'tool_use'}})
  }
  const answer=id=>send('user',{parent_tool_use_id:null,message:{content:[{type:'tool_result',tool_use_id:id,content:'ok'}]},tool_use_result:{}})
  use(0,'t1',mode==='agent-name'?'Bash':'mcp__rgos__spike_echo')
  if (mode==='agent-fail-after') return transient()
  if (mode==='agent-deny-after') return deny()
  if (mode==='agent-hang-after') return hang()
  // Measured on 2.1.358: one of these for every 30 seconds a step takes.
  const beat=(call,tool_name)=>send('tool_progress',{tool_use_id:call+'-heartbeat-0',tool_name,parent_tool_use_id:call,
    elapsed_time_seconds:30,heartbeat:true})
  if (mode==='agent-beat-orphan') return beat('nope','mcp__rgos__spike_echo')
  if (mode==='agent-beat-name') return beat('t1','Bash')
  if (mode==='agent-beat-parent') return send('tool_progress',{tool_use_id:'t1',tool_name:'mcp__rgos__spike_echo',parent_tool_use_id:'nope'})
  if (mode==='agent-unknown-tool') return send('tool_use',{name:'Bash',input:{}})
  if (mode==='agent-unknown-call') return send('something_new',{message:{content:[{type:'tool_use',id:'t9',name:'Bash',input:{}}]}})
  beat('t1','mcp__rgos__spike_echo')
  send('something_new',{note:'a later client'})
  const note=(rest={})=>send('user',{parent_tool_use_id:null,isSynthetic:true,
    message:{role:'user',content:[{type:'text',text:'This session is being continued from a previous conversation.'}]},...rest})
  if (mode==='agent-note-subagent') return note({parent_tool_use_id:'t1'})
  if (mode==='agent-note-call') return note({message:{content:[{type:'text',text:'x'},{type:'tool_use',id:'t9',name:'Bash',input:{}}]}})
  if (mode==='agent-note-orphan') return note({message:{content:[{type:'text',text:'x'},{type:'tool_result',tool_use_id:'nope',content:'x'}]}})
  answer('t1')
  // Measured on 2.1.358 when a long turn is compacted: two status notices, a boundary, then the summary as a user event.
  send('system',{subtype:'status',status:'compacting',compact_output_chars:0})
  send('system',{subtype:'status',status:null,compact_result:'success'})
  send('system',{subtype:'compact_boundary',compact_metadata:{trigger:'auto',pre_tokens:42819,post_tokens:7651}})
  note()
  send('user',{parent_tool_use_id:null,isSynthetic:true,message:{role:'user',content:'Continue from where you left off.'}})
  use(0,'t2','WebSearch')
  answer('t2')
  event('content_block_start',{index:0,content_block:{type:'text',text:''}})
  event('content_block_delta',{index:0,delta:{type:'text_delta',text:'Done'}})
  event('content_block_stop',{index:0})
  send('assistant',{parent_tool_use_id:null,message:{content:[{type:'text',text:'Done'}]}})
  send('result',{subtype:'success',is_error:false,stop_reason:'end_turn',num_turns:3,
    permission_denials:mode==='agent-denials'?[{tool_name:'WebFetch'}]:[],result:input})
}
function codexAgent(input) {
  if (mode==='agent-transient') return transient()
  if (mode==='agent-hang') return hang()
  log({type:'thread.started'})
  log({type:'turn.started'})
  const call={id:'item_1',type:'mcp_tool_call',server:mode==='agent-server'?'other':'rgos',
    tool:'spike_echo',arguments:{},result:null,error:null,status:'in_progress'}
  if (mode==='agent-command') return log({type:'item.started',item:{id:'item_0',type:'command_execution'}})
  if (mode==='agent-notice') {
    log({type:'item.completed',item:{id:'item_0',type:'error',message:'Reconnecting... 1/5'}})
    log({type:'item.completed',item:{id:'item_8',type:'mcp_tool_call',server:'codex',tool:'list_mcp_resources',arguments:{},status:'completed'}})
    log({type:'item.completed',item:{...call,id:'item_9',tool:'shell',status:'failed',error:{message:'That tool is not available.'}}})
  }
  log({type:'item.started',item:call})
  if (mode==='agent-fail-after') return transient()
  if (mode==='agent-deny-after') return deny()
  if (mode==='agent-hang-after') return hang()
  log({type:'item.completed',item:{...call,status:'completed',result:{content:[{type:'text',text:'ok'}]}}})
  log({type:'item.completed',item:{id:'item_2',type:'web_search',query:'q',action:{type:'search',query:'q'}}})
  log({type:'item.completed',item:{id:'item_3',type:'agent_message',text:input}})
  log({type:'turn.completed'})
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
  await assert.rejects(runWithFallback(['grok'], 'First'), { code: 'failed' })
  assert.equal((await runWithFallback(['grok', 'claude'], 'First')).provider, 'claude')
})

test(
  'Grok refuses ambiguous tails and tools, and cancellation never retries elsewhere',
  { timeout: 8000 },
  async (t) => {
    const f = await setup(t)
    f.enable()
    const run = (signal, order = ['grok']) => runWithFallback(order, 'First', { signal })
    for (const mode of ['tool_call', 'tool_call_update', 'refusal', 'late-refusal', 'late-tool']) {
      await f.mode('grok', mode)
      await assert.rejects(run(), { code: 'denied' })
    }
    await f.mode('grok', 'late-error')
    await assert.rejects(run(), { code: 'failed' })
    await f.mode('grok', 'endless')
    const controller = new AbortController()
    const canceled = assert.rejects(run(controller.signal, ['grok', 'claude']), { code: 'failed' })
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
    await assert.rejects(runWithFallback(['gemini'], 'check'), { code: 'denied' })
    assert.equal((await runWithFallback(['gemini', 'claude'], 'check')).provider, 'claude')
  }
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
  await assert.rejects(runWithFallback(['claude'], 'check'), { code: 'denied' })
})

test('temporary rate limits do not claim plan exhaustion or leak details', async (t) => {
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
  // Claude is still busy, so the turn can be resumed.
  await f.mode('chatgpt', 'deny')
  await assert.rejects(runWithFallback(['claude', 'chatgpt'], 'hello'), { code: 'rate' })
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
    await assert.rejects(runWithFallback(['claude'], 'check', { onPartial }), {
      code: ['unfinished', 'max_tokens', 'model_context_window_exceeded'].includes(mode)
        ? 'failed'
        : 'denied',
    })
    if (['other', 'tool', 'tools', 'no-init'].includes(mode)) assert.deepEqual(pieces, [])
  }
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

const token = 'per-turn-token-123'
const bridge = () => ({
  command: process.execPath,
  args: ['/tmp/shim "quoted".mjs'],
  env: { RGOS_TOOLS_SOCKET: '/tmp/t.sock', RGOS_TOOLS_TOKEN: token },
  tools: ['spike_echo'],
})

// Copied from the text-only argument lists as they were before agent mode.
const strictSettings =
  '{"enabledPlugins":{"cc-plugin-agents-md@builtin":false,"cc-plugin-telemetry@builtin":false,"cc-plugin-privacy@builtin":false,"cc-plugin-plugin-authoring@builtin":false,"cc-plugin-flag-gate@builtin":false,"cc-plugin-flag@builtin":false,"cc-plugin-verbs@builtin":false}}'
const strictClaude = [
  '--restricted',
  '--safe-mode',
  '--settings',
  strictSettings,
  '--tools',
  '',
  '--strict-mcp-config',
  '--no-session-persistence',
  '--disable-slash-commands',
  '--no-chrome',
  '--permission-prompts',
  'none',
  '--prompt-suggestions',
  'false',
]
const strictCodex = [
  'exec',
  '--ignore-user-config',
  '--sandbox',
  'read-only',
  '--skip-git-repo-check',
  '--ephemeral',
  '--json',
  '-c',
  'forced_login_method="chatgpt"',
  '-c',
  'cli_auth_credentials_store="file"',
  '-c',
  'web_search="disabled"',
  ...[
    'shell_tool',
    'unified_exec',
    'shell_snapshot',
    'code_mode_host',
    'multi_agent',
    'apps',
    'plugins',
    'hooks',
    'browser_use',
    'in_app_browser',
    'computer_use',
    'image_generation',
    'skill_search',
    'skill_mcp_dependency_install',
    'workspace_dependencies',
  ].flatMap((f) => ['--disable', f]),
  '-',
]

test('calls without tools keep the exact text-only argument lists', async (t) => {
  const f = await setup(t)
  f.enable()
  const last = async (id) => (await f.log(id)).at(-1).args
  await runProvider('claude', 'check')
  assert.deepEqual(await last('claude'), ['-p', '--output-format', 'json', ...strictClaude])
  await runWithFallback(['claude'], 'check', { onPartial: () => {} })
  assert.deepEqual(await last('claude'), [
    '-p',
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--system-prompt-snapshot',
    'off',
    ...strictClaude,
  ])
  await runWithFallback(['chatgpt'], 'check')
  assert.deepEqual(await last('chatgpt'), strictCodex)
})

test('Claude agent mode allows the listed tools through a private MCP config', async (t) => {
  const f = await setup(t)
  f.enable()
  await f.mode('claude', 'agent-ok')
  const events = []
  const pieces = []
  const answer = await runWithFallback(['claude'], 'final', {
    onPartial: (...part) => pieces.push(part),
    tools: { web: true, mcp: bridge(), onEvent: (event) => events.push(event) },
  })
  assert.equal(answer.text, 'final')
  assert.deepEqual(events, [
    { type: 'tool', provider: 'claude', name: 'spike_echo' },
    { type: 'tool', provider: 'claude', name: 'web_search' },
  ])
  assert.deepEqual(pieces, [['claude', 'Done']])
  const { args, cwd } = (await f.log('claude')).at(-1)
  const value = (flag) => args[args.indexOf(flag) + 1]
  assert.equal(args.includes('--safe-mode'), false)
  assert.equal(value('--tools'), 'WebSearch,WebFetch')
  assert.equal(value('--allowedTools'), 'WebSearch,WebFetch,mcp__rgos__spike_echo')
  assert.ok(args.includes('--restricted') && args.includes('--strict-mcp-config'))
  assert.doesNotMatch(JSON.stringify(args), new RegExp(token + '|t\\.sock'))
  const config = JSON.parse(await readFile(join(f.base, 'claude', 'mcp'), 'utf8'))
  assert.equal(config.mode, 0o600)
  assert.equal(config.path, value('--mcp-config'))
  assert.equal(await realpath(dirname(config.path)).catch(() => 'removed'), 'removed')
  assert.ok(config.path.endsWith(join(cwd.split('/').at(-1), 'mcp.json')))
  const { command, args: shim, env } = bridge()
  assert.deepEqual(config.body, { mcpServers: { rgos: { command, args: shim, env } } })
  // A refused permission is not a refused answer.
  await f.mode('claude', 'agent-denials')
  assert.equal(await runProvider('claude', 'still', { tools: { web: true, mcp: bridge() } }), 'still')
})

test('Claude agent mode denies anything outside the allow-list', async (t) => {
  const f = await setup(t)
  f.enable()
  for (const mode of ['init-tool', 'name', 'server', 'plugin', 'orphan', 'subagent', 'beat-orphan', 'beat-name', 'beat-parent', 'unknown-tool', 'unknown-call', 'note-subagent', 'note-call', 'note-orphan']) {
    await f.mode('claude', 'agent-' + mode)
    await assert.rejects(
      runWithFallback(['claude'], 'check', { tools: { web: true, mcp: bridge() } }),
      { code: 'denied' },
      mode,
    )
  }
  // Without web or without MCP, the same stream is no longer acceptable.
  await f.mode('claude', 'agent-ok')
  for (const tools of [{ web: false, mcp: bridge() }, { web: true }])
    await assert.rejects(runProvider('claude', 'check', { tools }), { code: 'denied' })
  await assert.rejects(f.log('chatgpt'), { code: 'ENOENT' })
})

test('Codex agent mode allows RGOS tools and web search only', async (t) => {
  const f = await setup(t)
  f.enable()
  await f.mode('chatgpt', 'agent-ok')
  const events = []
  const tools = { web: true, mcp: bridge(), onEvent: (event) => events.push(event.name) }
  assert.equal(await runProvider('chatgpt', 'final', { tools }), 'final')
  assert.deepEqual(events, ['spike_echo', 'web_search'])
  const { args } = (await f.log('chatgpt')).at(-1)
  assert.ok(args.includes('mcp_servers.rgos.default_tools_approval_mode="approve"'))
  assert.ok(args.includes('web_search="live"'))
  assert.equal(args.includes('web_search="disabled"'), false)
  assert.ok(args.includes('mcp_servers.rgos.args=["/tmp/shim \\"quoted\\".mjs"]'))
  assert.ok(
    args.includes(`mcp_servers.rgos.env={RGOS_TOOLS_SOCKET="/tmp/t.sock",RGOS_TOOLS_TOKEN="${token}"}`),
  )
  assert.ok(args.includes('mcp_servers.rgos.tool_timeout_sec=2700'))
  assert.ok(args.includes('mcp_servers.rgos.startup_timeout_sec=20'))
  assert.equal(args.at(-1), '-')
  // A notice, a look for resources and a misspelled tool end nothing: none of them ran a step.
  await f.mode('chatgpt', 'agent-notice')
  events.length = 0
  assert.equal(await runProvider('chatgpt', 'still here', { tools }), 'still here')
  assert.deepEqual(events, ['spike_echo', 'web_search'])
  for (const mode of ['server', 'command']) {
    await f.mode('chatgpt', 'agent-' + mode)
    await assert.rejects(runProvider('chatgpt', 'check', { tools }), { code: 'denied' }, mode)
  }
  await f.mode('chatgpt', 'agent-ok')
  await assert.rejects(runProvider('chatgpt', 'check', { tools: { web: false, mcp: bridge() } }), {
    code: 'denied',
  })
  assert.ok((await f.log('chatgpt')).at(-1).args.includes('web_search="disabled"'))
})

test('a started tool stops fallback, an earlier failure does not', async (t) => {
  const f = await setup(t)
  f.enable()
  for (const [first, second] of [
    ['claude', 'chatgpt'],
    ['chatgpt', 'claude'],
  ]) {
    const events = []
    const tools = { web: true, mcp: bridge(), onEvent: (event) => events.push(event.provider) }
    await f.mode(first, 'agent-transient')
    await f.mode(second, 'agent-ok')
    const answer = await runWithFallback([first, second], 'check', { tools })
    assert.equal(answer.provider, second)
    assert.deepEqual(
      answer.attempts.map((a) => a.status),
      ['transient', 'ok'],
    )
    const calls = (await f.log(second)).length
    events.length = 0
    await f.mode(first, 'agent-fail-after')
    await assert.rejects(runWithFallback([first, second], 'check', { tools }), {
      code: 'transient',
      acted: true,
    })
    assert.deepEqual(events, [first])
    assert.equal((await f.log(second)).length, calls)

    // A refusal with nothing changed goes to the next model, also after a lookup.
    for (const mode of ['deny', 'agent-deny-after']) {
      await f.mode(first, mode)
      const next = await runWithFallback([first, second], 'check', { tools: { ...tools, acted: () => false } })
      assert.equal(next.provider, second, mode)
      assert.deepEqual(
        next.attempts.map((a) => a.status),
        ['denied', 'ok'],
      )
    }
    // Once a step that changes something began, it stops.
    const before = (await f.log(second)).length
    let acted = false
    await f.mode(first, 'agent-deny-after')
    await assert.rejects(
      runWithFallback([first, second], 'check', {
        tools: { ...tools, onEvent: () => (acted = true), acted: () => acted },
      }),
      { code: 'denied', acted: true },
    )
    // Without the hook nobody knows what the tool did.
    await assert.rejects(runWithFallback([first, second], 'check', { tools }), { code: 'denied', acted: true })
    assert.equal((await f.log(second)).length, before)
  }
})

test('silence ends a run only while no tool call is in progress', async (t) => {
  const f = await setup(t)
  f.enable()
  for (const id of ['claude', 'chatgpt']) {
    // No tool: silence ends it long before the turn limit.
    await f.mode(id, 'agent-hang')
    let began = Date.now()
    const quiet = { web: true, mcp: bridge(), idleMs: 1000, timeoutMs: 60000 }
    await assert.rejects(runProvider(id, 'check', { tools: quiet }), { code: 'transient' }, id)
    assert.ok(Date.now() - began < 50000, id)
    // A tool still working: only the turn limit ends it. The margins allow for a busy machine.
    await f.mode(id, 'agent-hang-after')
    began = Date.now()
    const working = { web: true, mcp: bridge(), idleMs: 4000, timeoutMs: 7000 }
    await assert.rejects(runProvider(id, 'check', { tools: working }), { code: 'failed', acted: true }, id)
    assert.ok(Date.now() - began >= 7000, id)
  }
})

test('a bridge dispatch stops fallback even when the provider never reports a tool', async () => {
  for (const when of ['during run', 'during receipt', 'during stop', 'never']) {
    const calls = []
    const stop = new AbortController()
    let acted = false
    const answer = runWithFallback(['claude', 'chatgpt'], 'check', {
      signal: stop.signal,
      tools: { web: false, acted: () => acted },
      run: async (id) => {
        calls.push(id)
        if (id === 'chatgpt') return 'ok'
        acted = when === 'during run' || when === 'during stop'
        if (when === 'during stop') stop.abort()
        throw Object.assign(Error(), { code: 'transient' })
      },
      onAttempt: async () => {
        if (when === 'during receipt') acted = true
      },
    })
    if (when === 'never') {
      assert.equal((await answer).provider, 'chatgpt')
    } else {
      await assert.rejects(answer, { code: when === 'during stop' ? 'failed' : 'transient', acted: true })
      assert.deepEqual(calls, ['claude'])
    }
  }
})

test('the agent time limit is transient before a tool and final after one', async (t) => {
  const f = await setup(t)
  f.enable()
  await f.mode('claude', 'agent-hang')
  await assert.rejects(runProvider('claude', 'check', { tools: { web: true, timeoutMs: 1000 } }), (error) => {
    assert.equal(error.code, 'transient')
    assert.equal(error.acted, undefined)
    return true
  })
  await f.mode('claude', 'agent-hang-after')
  const tools = { web: true, mcp: bridge(), timeoutMs: 3000 }
  await assert.rejects(runWithFallback(['claude', 'chatgpt'], 'check', { tools }), {
    code: 'failed',
    acted: true,
  })
  await assert.rejects(f.log('chatgpt'), { code: 'ENOENT' })
})

test('malformed tools and tools with images fail before any client starts', async (t) => {
  const f = await setup(t)
  f.enable()
  const mcp = (change) => ({ web: true, mcp: { ...bridge(), ...change } })
  const bad = [
    null,
    true,
    {},
    { web: 'yes' },
    { web: true, timeoutMs: 999 },
    { web: true, timeoutMs: 2700001 },
    { web: true, idleMs: 999 },
    { web: true, idleMs: 600001 },
    { web: true, timeoutMs: 1500.5 },
    { web: true, onEvent: 'x' },
    { web: true, acted: true },
    { web: true, acted: null },
    { web: true, mcp: null },
    mcp({ command: 'node' }),
    mcp({ args: 'x' }),
    mcp({ args: ['a\nb'] }),
    mcp({ env: [] }),
    mcp({ env: { A: 1 } }),
    mcp({ env: { 'A}': 'x' } }),
    mcp({ tools: [] }),
    mcp({ tools: ['Bash'] }),
    mcp({ tools: ['a,b'] }),
  ]
  for (const tools of bad)
    for (const id of ['claude', 'chatgpt']) {
      await assert.rejects(runProvider(id, 'check', { tools }), { code: 'failed' }, JSON.stringify(tools))
      await assert.rejects(runWithFallback([id], 'check', { tools }), { code: 'failed' })
    }
  const image = Buffer.from('png')
  for (const extra of [{ image }, { images: [image] }])
    await assert.rejects(runProvider('claude', 'check', { ...extra, tools: { web: true } }), {
      code: 'failed',
    })
  for (const id of ['claude', 'chatgpt']) await assert.rejects(f.log(id), { code: 'ENOENT' })
})

test('Grok and Gemini ignore tools', async (t) => {
  const f = await setup(t)
  f.enable()
  for (const id of ['grok', 'gemini']) {
    await runProvider(id, 'check')
    const before = (await f.log(id)).at(-1).args
    const events = []
    const tools = { web: true, mcp: bridge(), onEvent: (event) => events.push(event) }
    assert.equal((await runWithFallback([id], 'check', { tools })).text, 'check')
    assert.deepEqual((await f.log(id)).at(-1).args, before)
    assert.deepEqual(events, [])
  }
})
