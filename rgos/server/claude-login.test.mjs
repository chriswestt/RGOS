import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { loginClaude } from './claude-login.mjs'
import { createSubscriptions } from './subscriptions.mjs'

// Test clients stand in for the CLI. No browser, Keychain or account access.
async function fixture(t, behavior = '') {
  const home = await mkdtemp(join(tmpdir(), "rgos-'claude-client-"))
  t.after(() => rm(home, { recursive: true, force: true }))
  const bin = join(home, 'test client')
  await writeFile(
    bin,
    '#!' +
      process.execPath +
      '\n' +
      String.raw`
const fs = require('node:fs')
const cwd = process.cwd()
const path = require('node:path').dirname(process.env.CLAUDE_CONFIG_DIR)
fs.writeFileSync(path+'/trace', JSON.stringify({
  args:process.argv.slice(2), cwd, mode:fs.statSync(cwd).mode & 0o777, files:fs.readdirSync(cwd),
  envKeys:Object.keys(process.env), dir:process.env.CLAUDE_CONFIG_DIR, stdin:fs.readFileSync(0, 'utf8')
}))
console.log("Opening browser to sign in…")
console.log("If the browser didn't open, visit: https://example.invalid/fake-sensitive-url")
console.error("fake-sensitive-diagnostic")
` +
      behavior,
    { mode: 0o700 },
  )
  return { id: 'claude', bin, home, env: { HOME: home, CLAUDE_CONFIG_DIR: join(home, '.claude') } }
}

const safe = (pattern) => (error) =>
  error.expose === true && pattern.test(error.message) && !/sensitive|https:|private/.test(error.message)

test('sign-in starts only the official subscription flow with a clean workspace and no app OAuth handling', async (t) => {
  const profile = await fixture(t)
  const changes = []
  const value = await loginClaude(profile, {
    waiting: (...args) => changes.push(args),
    open: () => changes.push('unexpected app browser request'),
  })
  assert.equal(value, undefined)
  assert.deepEqual(changes, [[]])
  const trace = JSON.parse(await readFile(join(profile.home, 'trace')))
  assert.deepEqual(trace.args, [
    '--safe-mode',
    '--restricted',
    '--strict-mcp-config',
    'auth',
    'login',
    '--claudeai',
  ])
  assert.equal(trace.mode, 0o700)
  assert.deepEqual(trace.files, [])
  assert.equal(trace.stdin, '')
  assert.equal(trace.dir, profile.env.CLAUDE_CONFIG_DIR)
  // macOS and Node may inject text encoding or test coverage metadata.
  assert.deepEqual(
    trace.envKeys.filter((key) => !['__CF_USER_TEXT_ENCODING', 'NODE_V8_COVERAGE'].includes(key)).sort(),
    ['CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'CLAUDE_CONFIG_DIR', 'DISABLE_AUTOUPDATER', 'HOME'],
  )
  await assert.rejects(stat(trace.cwd), { code: 'ENOENT' })
})

test('login errors and browser launch failures are specific without exposing CLI diagnostics or links', async (t) => {
  const profile = await fixture(t, 'process.exitCode = 1')
  const waiting = () => {}
  await assert.rejects(loginClaude(profile, { waiting }), safe(/did not finish/))
  const blocked = await fixture(t, 'console.error("Failed to open browser: fake-sensitive-url")')
  await assert.rejects(loginClaude(blocked, { waiting }), safe(/default browser/))
  await assert.rejects(
    loginClaude({ ...profile, bin: profile.bin + '-missing' }, { waiting }),
    safe(/installation/),
  )
  await assert.rejects(loginClaude({ ...profile, env: {} }, { waiting }), safe(/installation/))
})

test('cancellation before or during sign-in does not leak the cause and terminates the active login', async (t) => {
  const profile = await fixture(t, 'setInterval(() => {}, 60_000)')
  const controller = new AbortController()
  const options = { signal: controller.signal, waiting: () => controller.abort(Error('private reason')) }
  await assert.rejects(loginClaude(profile, options), safe(/cancelled/))
  await assert.rejects(loginClaude(profile, { ...options, waiting: assert.fail }), safe(/cancelled/))
})

test('an unanswered sign-in is stopped after three minutes even when the CLI has no diagnostics', async (t) => {
  const profile = await fixture(t, 'setInterval(() => {}, 60_000)')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const waiting = () => t.mock.timers.tick(180_000)
  await assert.rejects(loginClaude(profile, { waiting }), safe(/timed out/))
})

test('Mac connect, subscription check and inference use the same isolated Claude Code profile', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'rgos-fake-claude-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const bin = join(directory, 'client')
  await writeFile(
    bin,
    '#!' +
      process.execPath +
      '\n' +
      String.raw`
const fs = require('node:fs')
const args = process.argv.slice(2)
const configDirectory = process.env.CLAUDE_CONFIG_DIR
const path = require('node:path')
if (path.basename(configDirectory)!=='.claude' || fs.realpathSync(path.dirname(configDirectory))!==__dirname+'/profiles/claude') process.exit(1)
const log = action => fs.appendFileSync(__dirname+'/actions', action+'\n')
const flag = configDirectory+'/fixture'
const loggedIn = fs.existsSync(flag)
if (args.includes('status')) {
  log('status')
  console.log(JSON.stringify({loggedIn, configDirectory, authMethod:loggedIn?'claude.ai':'none', apiProvider:'firstParty',subscriptionType:loggedIn?'max':null}))
  if (!loggedIn) process.exitCode=1
} else if (args.includes('login')) {
  log('login')
  fs.mkdirSync(configDirectory, {recursive:true,mode:0o700})
  fs.writeFileSync(flag, 'yes')
  console.log('If the browser did not open: https://example.invalid/fake-sensitive-url')
} else if (args.includes('-p') && loggedIn && args.includes('--safe-mode') && args.includes('--restricted') && args[args.indexOf('--tools')+1] === '') {
  log('prompt')
  console.log(JSON.stringify({type:'result',subtype:'success',result:fs.readFileSync(0,'utf8')}))
} else process.exit(2)
`,
    { mode: 0o700 },
  )
  const host = { RGOS_CLAUDE_BIN: bin }
  const service = createSubscriptions({
    directory,
    host,
    platform: 'darwin',
    open: assert.fail,
    launch: assert.fail,
  })
  t.after(() => service.close())
  await service.action({ provider: 'claude', action: 'connect', confirmed: true })
  let status
  const deadline = Date.now() + 12_000
  do {
    await sleep(20)
    status = await service.status()
    assert.doesNotMatch(JSON.stringify(status), /fake-sensitive/)
  } while (!['connected', 'failed'].includes(status.signIn?.phase) && Date.now() < deadline)
  assert.equal(status.signIn?.phase, 'connected', status.signIn?.error)
  assert.equal(status.providers.find((row) => row.id === 'claude').enabled, true)
  const actions = async () => (await readFile(join(directory, 'actions'), 'utf8')).trim().split('\n')
  assert.deepEqual(await actions(), ['status', 'login', 'status'])
  const reply = await service.runWithFallback(['claude'], 'synthetic local draft')
  assert.equal(reply.provider, 'claude')
  assert.equal(reply.text, 'synthetic local draft')
  assert.deepEqual(await actions(), ['status', 'login', 'status', 'status', 'prompt'])
})
