import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createComputerConnection } from './computer.mjs'
import { guardRestoredComputers } from './bot-computers-schema.mjs'

const bot = randomUUID(),
  other = randomUUID(),
  id = randomUUID(),
  second = randomUUID()
const key = 'sk_only-host-fixture'
const temporary = 'sk_only-session-fixture'
const base = 'https://www.orgo.ai/api/computers/'
const png = Buffer.from('89504e470d0a1a0a00', 'hex')
const visit = { action: 'visit', url: 'https://studio.youtube.com/' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-bot-computers-'))
  const calls = []
  let computer
  const service = {
    directory,
    calls,
    details: {
      os: 'linux',
      name: 'Design',
      status: 'running',
      vnc_password: 'sensitive',
      url: 'https://private.invalid',
    },
    async fetchImpl(url, options) {
      calls.push({ url, options })
      if (service.delay) {
        const pending = service.delay
        service.delay = undefined
        pending.started.resolve()
        await pending.reply.promise
      }
      if (service.offline) throw Object.assign(Error(key), { expose: true })
      assert.equal(options.redirect, 'error')
      assert.ok(url.startsWith(base))
      if (url.includes('/screenshot?')) return new Response(png, { headers: { 'Content-Type': 'image/png' } })
      if (url.endsWith('/screens'))
        return Response.json({ screens: [{ id: 'default' }, { id: 'screen-100', width: 620, height: 550 }] })
      if (url.endsWith('/bash'))
        return (
          service.launch?.() ??
          Response.json({ success: true, action: 'bash', exit_code: 0, output: 'sensitive' })
        )
      return Response.json({ id: url.slice(base.length), ...service.details })
    },
    hold() {
      return (service.delay = { started: Promise.withResolvers(), reply: Promise.withResolvers() })
    },
    open(host = true) {
      computer?.close()
      computer = createComputerConnection({
        directory,
        ...(host && { key, id }),
        fetchImpl: service.fetchImpl,
        hasBot: (value) => [bot, other].includes(value),
      })
      return computer
    },
    status: (which = bot) => computer.botStatus(which),
    act: (state, data) =>
      computer.botAction({ botId: state.botId, revision: state.revision, confirmed: true, ...data }),
    screen: (state, screen = 'default') => computer.botScreenshot(state.botId, state.revision, screen),
  }
  t.after(() => {
    computer?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return service
}

test('restored host keys require a separate explicit shared preview approval for each computer', async (t) => {
  const f = fixture(t)
  guardRestoredComputers(f.directory)
  const allow = { action: 'allowSharedPreview', id, confirmed: true }
  const first = f.open()
  assert.equal((await first.status()).state, 'locked')
  await assert.rejects(first.screenshot())
  for (const action of [
    { ...allow, id: second },
    { ...allow, confirmed: false },
    { ...allow, key },
  ])
    await assert.rejects(first.action(action))
  assert.equal(f.calls.length, 0)
  const assignment = await f.act(await f.status(), { action: 'assign', id })
  assert.deepEqual(await f.screen(assignment), png)
  await assert.rejects(first.action(allow))
  const paused = await f.act(assignment, { action: 'pause' })
  await assert.rejects(first.action(allow))
  await assert.rejects(first.screenshot())
  const active = await f.act(paused, { action: 'resume' })
  await f.act(active, { action: 'unassign' })
  const shared = f.open()
  const before = f.calls.length
  assert.equal((await shared.status()).state, 'locked')
  assert.equal((await shared.action(allow)).state, 'unchecked')
  assert.equal(f.calls.length, before)
  await assert.rejects(shared.action(allow))
  assert.deepEqual(await f.open().screenshot(), png)
  const otherHost = createComputerConnection({
    directory: f.directory,
    key,
    id: second,
    fetchImpl: f.fetchImpl,
  })
  try {
    assert.equal((await otherHost.status()).state, 'locked')
    await assert.rejects(otherHost.screenshot())
  } finally {
    otherHost.close()
  }
})

test('an existing computer belongs to one bot across restarts, with no fallback to the shared viewer', async (t) => {
  const f = fixture(t)
  const shared = f.open()
  const empty = await f.status()
  assert.equal(empty.assigned, false)
  assert.equal(empty.hostAvailable, true)
  await assert.rejects(f.status(randomUUID()))
  await assert.rejects(f.screen(empty))
  assert.equal(f.calls.length, 0)
  const a = await f.act(empty, { action: 'assign', id })
  assert.equal(a.id, id)
  assert.equal(a.source, 'host')
  assert.equal(a.canVisit, true)
  assert.equal(a.name, 'Design')
  assert(!JSON.stringify(a).includes('sensitive'))
  assert(!JSON.stringify(a).includes(key))
  assert.equal((await shared.status()).assigned, true)
  await assert.rejects(shared.screenshot())
  assert.deepEqual(await f.screen(a, 'screen-100'), png)
  assert.match(f.calls.at(-1).url, /screen=screen-100$/)
  const b = await f.status(other)
  const before = f.calls.length
  await assert.rejects(f.act(b, { action: 'assign', id: id.toUpperCase(), key: temporary }), /another bot/)
  await assert.rejects(f.screen({ ...a, botId: other }))
  await assert.rejects(f.act(empty, visit))
  assert.equal(f.calls.length, before)
  const assigned = await f.act(b, { action: 'assign', id: second, key: temporary })
  assert.equal(assigned.source, 'session')
  assert.deepEqual(await f.screen(assigned), png)
  assert.equal(f.calls.at(-1).options.headers.Authorization, 'Bearer ' + temporary)
  assert(f.calls.at(-1).url.startsWith(base + second + '/'))
  f.open()
  const beforeRestart = f.calls.length
  const dormant = await f.status(other)
  assert.equal(dormant.state, 'disconnected')
  assert.equal(dormant.assigned, true)
  assert.equal(dormant.connected, false)
  await assert.rejects(f.screen(dormant))
  await assert.rejects(f.act(dormant, visit))
  await assert.rejects(f.act(a, visit))
  assert.equal(f.calls.length, beforeRestart)
  const live = await f.status()
  assert.equal(live.id, id)
  assert.equal(live.canVisit, true)
  for (const file of readdirSync(f.directory)) {
    const path = join(f.directory, file)
    assert.equal(statSync(path).mode & 0o077, 0)
    assert.doesNotMatch(readFileSync(path, 'utf8'), /sk_only-|sensitive|Design/)
  }
})

test('pause blocks all screenshots and visits until explicit handback, even offline across restart', async (t) => {
  const f = fixture(t)
  f.open()
  const a = await f.act(await f.status(), { action: 'assign', id })
  const delayed = f.hold()
  const preview = f.screen(a)
  await delayed.started.promise
  const paused = await f.act(a, { action: 'pause' })
  assert(f.calls.at(-1).options.signal.aborted)
  delayed.reply.resolve()
  await assert.rejects(preview)
  assert.equal(paused.paused, true)
  f.open()
  const before = f.calls.length
  const locked = await f.status()
  assert.equal(locked.paused, true)
  for (const change of [visit, { action: 'assign', id: second }, { action: 'unassign' }])
    await assert.rejects(f.act(locked, change))
  await assert.rejects(f.screen(locked))
  assert.equal(f.calls.length, before)
  f.offline = true
  const back = await f.act(locked, { action: 'resume' })
  assert.equal(back.paused, false)
  assert.equal(back.state, 'unavailable')
  assert(!JSON.stringify(back).includes(key))
  const empty = await f.act(back, { action: 'unassign' })
  assert.equal(empty.assigned, false)
  f.open()
  assert.equal((await f.status()).assigned, false)
})

test('only confirmed fixed desktop sites on a running Linux computer can launch, never arbitrary input', async (t) => {
  const f = fixture(t)
  f.open()
  const empty = await f.status()
  for (const invalid of [{ id: 'no' }, { id, key: 'wrong' }, { id, confirmed: 1 }, { id, command: 'other' }])
    await assert.rejects(f.act(empty, { action: 'assign', ...invalid }))
  assert.equal(f.calls.length, 0)
  const a = await f.act(empty, { action: 'assign', id })
  assert(a.sites.some((s) => s.url === 'https://www.youtube.com/'))
  assert(a.sites.some((s) => s.url === visit.url))
  const before = f.calls.length
  for (const bad of [
    { url: 'https://example.com/' },
    { url: 'http://localhost/' },
    { url: visit.url + '?token=1' },
    { url: visit.url + 'watch' },
    { url: [visit.url] },
    { url: visit.url + '\n' },
    { confirmed: false },
    { confirmed: 'yes' },
    { screen: 'default' },
    { command: 'ignored' },
    { action: 'start' },
    { action: 'bash' },
    { action: 'stop' },
  ])
    await assert.rejects(f.act(a, { ...visit, ...bad }))
  assert.equal(f.calls.length, before)
  for (const overrides of [
    { os: 'windows' },
    { os: null },
    { status: 'suspended' },
    { status: 'frozen' },
    { asleep: { where: 'host' } },
    { lock: true },
    { id: second },
    { permissions: { canWrite: false } },
  ]) {
    const original = f.details
    f.details = { ...original, ...overrides }
    await assert.rejects(f.act(a, visit))
    f.details = original
  }
  assert.equal(f.calls.filter((c) => c.options.method === 'POST').length, 0)
  const result = await f.act(a, visit)
  assert.notEqual(result.revision, a.revision)
  assert(!JSON.stringify(result).includes('sensitive'))
  await assert.rejects(f.act(a, visit))
  const posts = f.calls.filter((c) => c.options.method === 'POST')
  assert.equal(posts.length, 1)
  assert.equal(posts[0].url, base + id + '/bash')
  const body = JSON.parse(posts[0].options.body)
  assert(body.command.includes(visit.url))
  assert(!body.command.includes(key))
  assert(!body.command.includes('no-sandbox'))
})

test('a new assignment cancels shared reads, and pause or logout during a visit preflight stops it', async (t) => {
  const f = fixture(t)
  const c = f.open()
  const old = f.hold()
  const shared = c.screenshot()
  await old.started.promise
  const a = await f.act(await f.status(), { action: 'assign', id })
  old.reply.resolve()
  await assert.rejects(shared)
  assert.equal(f.calls.filter((c) => c.url.includes('screenshot')).length, 0)
  let valid = true
  const waiting = f.hold()
  const action = c.botAction({ ...visit, botId: bot, revision: a.revision, confirmed: true }, () => valid)
  await waiting.started.promise
  valid = false
  waiting.reply.resolve()
  await assert.rejects(action)
  const slow = f.hold()
  const queued = f.act(a, visit)
  await slow.started.promise
  const paused = await f.act(a, { action: 'pause' })
  slow.reply.resolve()
  await assert.rejects(queued)
  assert(paused.paused)
  assert(!f.calls.some((c) => c.options.method === 'POST'))
})

test('two tabs cannot assign the same computer, replay an uncertain launch or act after handoff', async (t) => {
  const f = fixture(t)
  f.open()
  const a = await f.status(),
    b = await f.status(other)
  const gate = f.hold()
  const pending = f.act(a, { action: 'assign', id })
  await gate.started.promise
  const assigned = await f.act(b, { action: 'assign', id })
  gate.reply.resolve()
  await assert.rejects(pending, /another bot/)
  assert(!(await f.status()).assigned)
  assert.equal(assigned.source, 'host')
  const response = Promise.withResolvers()
  const started = Promise.withResolvers()
  f.launch = () => {
    started.resolve()
    return response.promise
  }
  const request = f.act(assigned, visit)
  await started.promise
  await assert.rejects(f.act(assigned, visit), /changed/)
  await assert.rejects(f.act(await f.status(other), { action: 'pause' }), /finish/)
  response.reject(Error(temporary))
  await assert.rejects(request, /Could not confirm/)
  await assert.rejects(f.act(assigned, visit), /changed/)
  const updated = await f.status(other)
  assert.notEqual(updated.revision, assigned.revision)
  assert.equal(f.calls.filter((c) => c.options.method === 'POST').length, 1)
  f.launch = () => Response.json({ action: 'bash', success: true, exit_code: 1, error: key })
  await assert.rejects(f.act(updated, visit), /Could not confirm/)
  f.launch = () => new Response(temporary, { status: 403 })
  await assert.rejects(f.act(await f.status(other), visit), /Control write/)
})

test('an unreadable assignments file blocks previews without following or overwriting a link', async (t) => {
  const f = fixture(t)
  const protectedFile = join(f.directory, 'private-fixture')
  writeFileSync(protectedFile, 'do not touch')
  symlinkSync(protectedFile, join(f.directory, 'bot-computers.sqlite'))
  const c = f.open()
  await assert.rejects(f.status(), /assignments file/)
  await assert.rejects(c.screenshot())
  assert.equal(f.calls.length, 0)
  assert.equal(readFileSync(protectedFile, 'utf8'), 'do not touch')
})

test('a hand-back references only the request selected at takeover, across worker restarts', async (t) => {
  const f = fixture(t)
  f.open()
  const a = await f.act(await f.status(), { action: 'assign', id })
  for (const invalid of [1, ['task'], 'unexpected text', null])
    await assert.rejects(f.act(a, { action: 'pause', taskId: invalid }))
  const taskId = randomUUID()
  const p = await f.act(a, { action: 'pause', taskId })
  assert.equal(p.taskId, taskId)
  assert.equal((await f.status(other)).taskId, undefined)
  f.open()
  const same = await f.status()
  assert.equal(same.taskId, taskId)
  await assert.rejects(f.act(same, { action: 'resume', taskId: randomUUID() }))
  const back = await f.act(same, { action: 'resume' })
  assert.equal(back.taskId, undefined)
  const next = await f.act(back, { action: 'pause' })
  assert.equal(next.taskId, undefined)
  f.open()
  assert.equal((await f.status()).taskId, undefined)
})

test('the original direct request is eligible for a handoff, not another bot or a generated answer', async (t) => {
  const { createRuntime } = await import('./runtime.mjs')
  const app = createRuntime({
    path: ':memory:',
    memoryOptions: { env: {} },
    availability: async () => ({}),
    runWithFallback: async () => ({ provider: 'chatgpt', text: 'Please sign in.' }),
  })
  t.after(() => app.close())
  const { botId, threadId } = await app.action({ type: 'createBot', name: 'Support', order: ['chatgpt'] })
  const second = await app.action({ type: 'createBot', name: 'Marketing', order: ['chatgpt'] })
  const { runId } = await app.action({
    type: 'send',
    threadId,
    text: 'Check YouTube',
    requestId: randomUUID(),
  })
  for (let i = 0; i < 100 && (await app.snapshot()).runs[0]?.status !== 'done'; i++)
    await new Promise((r) => setTimeout(r, 10))
  const { messages } = await app.snapshot()
  const request = messages.find((m) => m.runId === runId && !m.botId)
  const answer = messages.find((m) => m.runId === runId && m.botId)
  assert.ok(request && answer)
  assert.equal(app.computerTask(botId, request.id), true)
  assert.equal(app.computerTask(second.botId, request.id), false)
  assert.equal(app.computerTask(botId, answer.id), false)
  assert.equal(app.computerTask(botId, [request.id]), false)
  assert.equal(app.computerTask(botId, null), false)
})
