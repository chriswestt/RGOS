import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as pause } from 'node:timers/promises'
import { createSubscriptions } from './subscriptions.mjs'

// Status-only fixture. No Terminal, browser, real sign-in or model call.
const fake = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const home = path.dirname(process.env.CODEX_HOME || process.env.CLAUDE_CONFIG_DIR)
const args = process.argv.slice(2)
const id = process.env.CODEX_HOME ? 'chatgpt' : 'claude'
fs.appendFileSync(home+'/probes', JSON.stringify(args)+'\n')
if (args[0] !== (id==='claude'?'auth':'login') || !args.includes('status')) process.exit(2)
const result = fs.existsSync(home+'/result') ? fs.readFileSync(home+'/result','utf8') : 'no'
if (result==='no') {console.error('DO_NOT_EXPOSE');process.exit(1)}
if (id==='chatgpt') {
  console.error(result==='ok' ? 'Logged in using ChatGPT' : 'Logged in using API key DO_NOT_EXPOSE')
} else {
  console.log(JSON.stringify({loggedIn:true,authMethod:'claude.ai',apiProvider:'firstParty',
    subscriptionType:result==='ok'?'pro':'free',email:'DO_NOT_EXPOSE'}))
}
`
const connect = (provider = 'chatgpt') => ({
  provider,
  action: 'connect',
  confirmed: true,
})
const cancel = ({ provider, ticket }) => ({
  provider,
  action: 'cancelSignIn',
  ticket,
})
const enabled = (result, id) => result.providers.find((p) => p.id === id).enabled
function safe(result) {
  assert.doesNotMatch(JSON.stringify(result), /DO_NOT_EXPOSE|authUrl|client_id|errorStack|auth\.openai\.com/)
  return result
}
async function setup(t, options = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'rgos-host-login-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const bin = join(directory, 'status')
  await writeFile(bin, '#!' + process.execPath + '\n' + fake, { mode: 0o700 })
  const saved = join(directory, 'subscriptions.json')
  const logins = []
  const changes = []
  const opened = []
  const host = { RGOS_CHATGPT_BIN: bin, RGOS_CLAUDE_BIN: bin, ...options.host }
  const home = (id) => join(directory, 'profiles', id)
  async function mark(id, result) {
    await mkdir(home(id), { recursive: true, mode: 0o700 })
    await writeFile(join(home(id), 'result'), result)
  }
  const attempts = async (id) =>
    (await readFile(join(home(id), 'probes'), 'utf8')).trim().split('\n').map(JSON.parse)
  async function login(profile, { signal, open, waiting }) {
    const request = Promise.withResolvers()
    logins.push({ ...request, signal, id: profile.id, home: profile.home })
    if (profile.id === 'chatgpt') await open('https://auth.openai.com/oauth/authorize?state=DO_NOT_EXPOSE')
    waiting()
    // Simulate an external client that can return late even after cancellation.
    await request.promise
  }
  const settings = {
    directory,
    platform: 'darwin',
    onAccountChange: (id) => changes.push(id),
    signInClients: { chatgpt: login, claude: login },
    open: async (url) => opened.push(url),
    ...options,
    host,
  }
  let service = createSubscriptions(settings)
  t.after(() => service.close())
  const action = async (request) => safe(await service.action(request))
  const status = async () => safe(await service.status())
  async function until(phase) {
    const deadline = Date.now() + 6000
    let result
    while (Date.now() < deadline) {
      result = await status()
      if (result.signIn?.phase === phase) return result
      await pause(10)
    }
    assert.fail('Expected ' + phase + ', observed ' + JSON.stringify(result?.signIn))
  }
  const noSave = () => assert.rejects(stat(saved), { code: 'ENOENT' })
  return {
    saved,
    logins,
    changes,
    opened,
    home,
    mark,
    attempts,
    get service() {
      return service
    },
    restart() {
      service.close()
      service = createSubscriptions(settings)
    },
    action,
    status,
    until,
    noSave,
  }
}

for (const id of ['chatgpt', 'claude']) {
  test(
    id + ' keeps a requested account switch across worker restarts without reusing the old login',
    async (t) => {
      const f = await setup(t)
      await f.mark(id, 'ok')
      await f.action(connect(id))
      await f.until('connected')
      await f.action({ action: 'disable', provider: id })
      f.restart()
      assert.equal(enabled(await f.status(), id), false)
      await f.action(connect(id))
      assert.equal(f.logins.length, 1, 'must open fresh sign-in even if the old profile is still valid')
      await f.action(cancel((await f.until('browser')).signIn))
      f.restart()
      await f.action(connect(id))
      assert.equal(enabled(await f.until('browser'), id), false)
      assert.equal((await f.attempts(id)).length, 1)
      assert.deepEqual(JSON.parse(await readFile(f.saved, 'utf8')), { [id]: { enabled: false } })
      assert.equal((await stat(f.saved)).mode & 0o777, 0o600)
      f.logins[1].resolve()
      await f.until('connected')
      f.restart()
      assert.equal(enabled(await f.status(), id), true)
      assert.equal((await f.attempts(id)).length, 2)
      assert.deepEqual(f.changes, [id, id, id])
    },
  )

  test(id + ' host sign-in checks, waits, verifies and persists only once', async (t) => {
    const f = await setup(t)
    const start = await f.action(connect(id))
    assert.equal(start.signIn.phase, 'checking')
    const result = await f.until('browser')
    assert.equal(enabled(result, id), false)
    assert.equal(f.logins[0].home, f.home(id))
    assert.equal(f.opened.length, id === 'chatgpt' ? 1 : 0)
    assert.deepEqual((await f.action(connect(id))).signIn, result.signIn)
    await assert.rejects(f.action(connect(id === 'chatgpt' ? 'claude' : 'chatgpt')), /cancel/)
    await assert.rejects(f.action({ action: 'disable', provider: id }), /cancel/)
    await f.noSave()
    assert.equal(f.logins.length, 1)
    await f.mark(id, 'ok')
    f.logins[0].resolve('DO_NOT_EXPOSE')
    const complete = await f.until('connected')
    assert.equal(enabled(complete, id), true)
    assert.deepEqual(f.changes, [id])
    const calls = await f.attempts(id)
    assert.equal(calls.length, 2)
    assert(calls.every((args) => args.includes('status')))
    const file = await stat(f.saved)
    assert.equal(file.mode & 0o777, 0o600)
    assert.deepEqual(JSON.parse(await readFile(f.saved, 'utf8')), {
      [id]: { enabled: true, model: '' },
    })
    await assert.rejects(f.action(connect(id)), /enabled/)
    await assert.rejects(f.action(cancel(result.signIn)), /ended/)
    assert.equal((await stat(f.saved)).ino, file.ino)
    assert.deepEqual(f.changes, [id])
  })
}

test('a completed earlier ChatGPT login is reused after confirmation without launching a second flow', async (t) => {
  const f = await setup(t)
  await f.mark('chatgpt', 'ok')
  await f.action(connect())
  await f.until('connected')
  assert.equal((await f.attempts('chatgpt')).length, 1)
  assert.deepEqual(f.logins, [])
  assert.deepEqual(f.opened, [])
  assert.deepEqual(f.changes, ['chatgpt'])
})

test('cancel binds to one ticket and a late response cannot approve or override a retry', async (t) => {
  const f = await setup(t)
  await f.action(connect())
  const first = (await f.until('browser')).signIn
  await assert.rejects(f.action({ ...cancel(first), ticket: 'other' }), /ended/)
  await assert.rejects(f.action({ ...cancel(first), provider: 'claude' }), /ended/)
  assert(!f.logins[0].signal.aborted)
  assert.equal((await f.action(cancel(first))).signIn.phase, 'cancelled')
  assert(f.logins[0].signal.aborted)
  await f.action(connect())
  const second = (await f.until('browser')).signIn
  assert.notEqual(first.ticket, second.ticket)
  await assert.rejects(f.action(cancel(first)), /ended/)
  f.logins[0].resolve()
  await pause(15)
  assert.deepEqual((await f.status()).signIn, second)
  await f.noSave()
  f.service.close()
  assert(f.logins[1].signal.aborted)
  f.logins[1].resolve()
  await pause(15)
  assert.equal((await f.status()).signIn.phase, 'cancelled')
  assert.deepEqual(f.changes, [])
  await f.noSave()
})

test('browser failure, non-subscription status and retries do not leak diagnostics or approve early', async (t) => {
  const f = await setup(t)
  await f.action(connect())
  await f.until('browser')
  f.logins[0].reject(Error('DO_NOT_EXPOSE'))
  await f.until('failed')
  await f.noSave()
  await f.action(connect())
  await f.until('browser')
  await f.mark('chatgpt', 'api')
  f.logins[1].resolve()
  const failure = await f.until('failed')
  assert.match(failure.signIn.error, /subscription/i)
  assert(!enabled(failure, 'chatgpt'))
  assert.deepEqual(f.changes, [])
  await f.noSave()
  await f.action(connect())
  await f.until('browser')
  await f.mark('chatgpt', 'ok')
  f.logins[2].resolve()
  await f.until('connected')
  assert.deepEqual(f.changes, ['chatgpt'])
})

test('unverified Claude plan cannot be enabled before or after browser sign-in', async (t) => {
  const f = await setup(t)
  await f.action(connect('claude'))
  await f.until('browser')
  await f.mark('claude', 'free')
  f.logins[0].resolve()
  for (let i = 0; i < 2; i++) {
    if (i) await f.action(connect('claude'))
    const result = await f.until('failed')
    assert.match(result.signIn.error, /plan|Pro/)
    assert(!enabled(result, 'claude'))
  }
  assert.equal(f.logins.length, 1)
  assert.deepEqual(f.changes, [])
  await f.noSave()
})

for (const id of ['chatgpt', 'claude']) {
  test(
    id + ' can replace stale sign-in after disconnect or a plan failure and must verify again',
    async (t) => {
      const f = await setup(t)
      await f.mark(id, id === 'claude' ? 'free' : 'ok')
      await f.action(connect(id))
      if (id === 'claude') await f.until('failed')
      else {
        await f.until('connected')
        await f.action({ action: 'disable', provider: id })
      }
      await f.action({ ...connect(id), fresh: true })
      assert.equal(enabled(await f.until('browser'), id), false)
      assert.equal((await f.attempts(id)).length, 1)
      await f.mark(id, 'no')
      f.logins[0].resolve()
      assert.equal(enabled(await f.until('failed'), id), false)
      await f.action({ ...connect(id), fresh: true })
      await f.until('browser')
      await f.mark(id, 'ok')
      f.logins[1].resolve()
      assert.equal(enabled(await f.until('connected'), id), true)
      assert.equal((await f.attempts(id)).length, 3)
    },
  )
}

test('reopening after disconnect and cancelling preserves the browser account switch', async (t) => {
  const f = await setup(t)
  await f.mark('chatgpt', 'ok')
  await f.action(connect())
  await f.until('connected')
  await f.action({ action: 'disable', provider: 'chatgpt' })
  await f.action(connect())
  await f.action(cancel((await f.until('browser')).signIn))
  await f.action(connect())
  assert.equal(enabled(await f.until('browser'), 'chatgpt'), false)
  assert.equal(f.logins.length, 2)
  assert.equal((await f.attempts('chatgpt')).length, 1)
  f.logins[1].resolve()
  await f.until('connected')
  assert.equal((await f.attempts('chatgpt')).length, 2)
})

test('host-only connection rejects unsupported providers, remote, managed and malformed requests', async (t) => {
  const f = await setup(t)
  for (const request of [
    connect('grok'),
    connect('gemini'),
    { action: 'connect', provider: 'chatgpt' },
    { ...connect(), confirmed: 1 },
    { ...connect(), fresh: 'true' },
    { ...connect(), fresh: true, model: '' },
    { ...connect(), fresh: true, confirmed: false },
    { action: 'disable', provider: 'claude', fresh: true },
    { ...connect(), method: 'browser' },
    { ...connect(), ticket: 'x' },
    { ...connect(), model: '' },
    { ...connect(), url: 'DO_NOT_EXPOSE' },
    { provider: 'chatgpt', action: 'cancelSignIn', ticket: 1 },
  ])
    await assert.rejects(f.action(request), (e) => e.expose === true && !e.message.includes('DO_NOT_EXPOSE'))
  assert.deepEqual(f.logins, [])
  await f.noSave()
  for (const options of [
    { remote: true },
    { platform: 'linux' },
    { host: { RGOS_CHATGPT_SUBSCRIPTION_VERIFIED: '0' } },
  ]) {
    const other = await setup(t, options)
    await assert.rejects(other.action(connect()), /Mac|host/)
    assert.deepEqual(other.logins, [])
    await other.noSave()
  }
})
