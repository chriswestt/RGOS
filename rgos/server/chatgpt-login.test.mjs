import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as pause } from 'node:timers/promises'
import { loginChatGPT } from './chatgpt-login.mjs'
import { codexDisabledFeatures, codexLoginConfig } from './providers.mjs'

// Deliberately local JSONL fixture. No real authorization URL is visited.
const params = new URLSearchParams({
  response_type: 'code',
  client_id: 'test',
  redirect_uri: 'http://localhost:1455/auth/callback',
  code_challenge: 'x'.repeat(43),
  code_challenge_method: 'S256',
  state: 'PRIVATE_FIXTURE_STATE_XYZ',
})
const url = 'https://auth.openai.com/oauth/authorize?' + params
const script = String.raw`
const fs=require('node:fs')
const opts = JSON.parse(fs.readFileSync('options','utf8'))
const loginId='7c8c9c17-fdec-4552-8958-06fdbd443527'
fs.writeFileSync('launch',JSON.stringify({env:process.env,args:process.argv.slice(2),pid:process.pid}))
console.error('PRIVATE_DIAGNOSTIC')
const write = data => process.stdout.write(JSON.stringify(data)+'\n')
const result = {type:'chatgpt',loginId,authUrl:opts.url}
require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
  const msg = JSON.parse(line)
  fs.appendFileSync('requests',line+'\n')
  if(msg.method==='initialize'){
    if(opts.phase==='exit')process.exit(1)
    if(opts.phase==='bad-json')return console.log('PRIVATE_BAD_JSON')
    if(opts.phase==='flood')return console.log('x'.repeat(270000))
    if(opts.phase==='error')return write({id:1,error:{message:'PRIVATE_INTERNAL_ERROR'}})
    if(opts.phase==='hang')return
    return write({id:1,result:{codexHome:opts.phase==='wrong-home'?'/other':process.env.CODEX_HOME}})
  }
  if(msg.method!=='account/login/start')return
  if(opts.phase==='tool')return write({id:3,method:'item/tool/requestUserInput'})
  if(opts.phase==='api')result.type='apiKey'
  const output=JSON.stringify({id:2,result})+'\n'
  process.stdout.write(output.slice(0,20))
  setTimeout(()=>{
    process.stdout.write(output.slice(20))
    write({method:'account/updated',params:{authMode:'chatgpt',email:'PRIVATE_ADDRESS'}})
    const method='account/login/completed'
    write({method,params:{loginId:'different',success:true}})
    if(opts.phase==='pending')return
    const success=opts.phase!=='failed'
    setTimeout(()=>write({method,params:{success,loginId,error:success?null:'PRIVATE_PROVIDER_FAILURE'}}),5)
  },2)
})
`

async function setup(t, opts = {}) {
  const home = await mkdtemp(join(tmpdir(), 'rgos-browser-fixture-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const bin = join(home, 'codex')
  const path = join(home, '.codex')
  await mkdir(path, { mode: 0o700 })
  await writeFile(bin, '#!' + process.execPath + '\n' + script, { mode: 0o700 })
  await writeFile(join(home, 'options'), JSON.stringify({ url, ...opts }))
  const env = {
    HOME: home,
    CODEX_HOME: path,
    PATH: '/usr/bin:/bin',
    OPENAI_API_KEY: 'PRIVATE_KEY',
    HTTPS_PROXY: 'PRIVATE_PROXY',
  }
  const profile = { id: 'chatgpt', bin, home, env }
  const calls = []
  const controller = new AbortController()
  t.after(() => controller.abort())
  const run = (callbacks = {}) =>
    loginChatGPT(profile, {
      signal: controller.signal,
      open: async (link) => calls.push(link),
      waiting: () => calls.push('waiting'),
      ...callbacks,
    })
  const read = (name) => readFile(join(home, name), 'utf8')
  return { run, profile, read, calls, controller }
}
const safe = (error) => {
  assert.equal(error.expose, true)
  assert.doesNotMatch(error.stack, /PRIVATE_|oauth\/authorize|client_id|device code/i)
  return true
}
async function stopped(f) {
  const { pid } = JSON.parse(await f.read('launch'))
  for (let i = 0; i < 100; i++) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      assert.equal(error.code, 'ESRCH')
      return
    }
    await pause(10)
  }
  assert.fail('The isolated login client did not stop')
}

for (const port of [1455, 1457]) {
  test('only Codex handles the browser callback on port ' + port + ' and the sign-in secret', async (t) => {
    const target = url.replace('1455', String(port))
    const f = await setup(t, { url: target })
    assert.equal(await f.run(), undefined)
    assert.deepEqual(f.calls, [target, 'waiting'])
    const launch = JSON.parse(await f.read('launch'))
    assert.equal(launch.env.HOME, f.profile.home)
    assert.equal(launch.env.CODEX_HOME, f.profile.env.CODEX_HOME)
    assert(!JSON.stringify(launch).includes('PRIVATE_'))
    assert.deepEqual(launch.args, [
      'app-server',
      '--stdio',
      ...codexLoginConfig,
      '-c',
      'web_search="disabled"',
      ...codexDisabledFeatures.flatMap((k) => ['--disable', k]),
    ])
    const requests = (await f.read('requests')).trim().split('\n').map(JSON.parse)
    assert.deepEqual(
      requests.map((x) => x.method),
      ['initialize', 'initialized', 'account/login/start'],
    )
    assert.deepEqual(requests[2].params, { type: 'chatgpt' })
    await stopped(f)
  })
}

test('first-party origin, path, port, unique parameters, state and S256 PKCE are required', async (t) => {
  for (const target of [
    url.replace('auth.openai.com', 'auth.openai.com.invalid'),
    url.replace('https:', 'http:'),
    url.replace('authorize', 'authorize/../authorize'),
    url + '#fragment',
    url + '\n',
    url.replace('localhost', 'malicious.test'),
    url.replace('1455', '1456'),
    url.replace('S256', 'plain'),
    url.replace('state=', 'other='),
    url + '&redirect_uri=http%3A%2F%2Flocalhost%3A1455%2Fauth%2Fcallback',
  ]) {
    const f = await setup(t, { url: target })
    await assert.rejects(f.run(), safe)
    assert.deepEqual(f.calls, [])
  }
})

test('wrong home, an API key response, a tool request, a failed process and malformed data fail closed', async (t) => {
  for (const phase of ['wrong-home', 'api', 'tool', 'error', 'exit', 'bad-json', 'flood']) {
    const f = await setup(t, { phase })
    await assert.rejects(f.run(), safe)
    assert.deepEqual(f.calls, [])
  }
})

test('failed completion, failed browser opening and callback failure cannot expose private details', async (t) => {
  const f = await setup(t, { phase: 'failed' })
  await assert.rejects(f.run(), safe)
  assert.deepEqual(f.calls, [url, 'waiting'])
  const g = await setup(t)
  await assert.rejects(
    g.run({
      open: async (link) => {
        throw Error('PRIVATE_DIAGNOSTIC ' + link)
      },
    }),
    safe,
  )
  assert.deepEqual(g.calls, [])
  const h = await setup(t)
  await assert.rejects(
    h.run({
      waiting: () => {
        throw Error('PRIVATE_DIAGNOSTIC')
      },
    }),
    safe,
  )
})

test('abort while waiting kills the client even after unrelated success notifications', async (t) => {
  const f = await setup(t, { phase: 'pending' })
  const ready = Promise.withResolvers()
  const done = assert.rejects(
    f.run({ waiting: ready.resolve }),
    (error) => safe(error) && /cancel/i.test(error.message),
  )
  await ready.promise
  await pause(30)
  f.controller.abort()
  await done
  await stopped(f)
  await assert.rejects(f.run(), safe)
  assert.deepEqual(f.calls, [url])
})

test('abort during browser launch prevents a delayed opener from updating the UI', async (t) => {
  const f = await setup(t, { phase: 'pending' })
  const opened = Promise.withResolvers()
  const release = Promise.withResolvers()
  const done = assert.rejects(
    f.run({
      open: async () => {
        opened.resolve()
        await release.promise
      },
    }),
    safe,
  )
  await opened.promise
  f.controller.abort()
  await done
  release.resolve()
  await stopped(f)
  assert.deepEqual(f.calls, [])
})

test('setup and pending callbacks have their own deadlines', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const f = await setup(t, { phase: 'hang' })
  const timeout = (error) => safe(error) && /timed out/.test(error.message)
  const stalled = assert.rejects(f.run(), timeout)
  t.mock.timers.tick(20001)
  await stalled
  const g = await setup(t, { phase: 'pending' })
  const ready = Promise.withResolvers()
  const waiting = assert.rejects(g.run({ waiting: ready.resolve }), timeout)
  await ready.promise
  t.mock.timers.tick(300001)
  await waiting
  await stopped(g)
})
