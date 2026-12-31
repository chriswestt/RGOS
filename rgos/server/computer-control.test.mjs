import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { crc32, deflateSync } from 'node:zlib'
import { createComputerConnection } from './computer.mjs'
import { controlScreen } from './computer-screen.mjs'
import { validateVisionPng } from './vision.mjs'

function png(width = 340, pixel = 0) {
  function chunk(name, payload) {
    const data = Buffer.concat([Buffer.alloc(4), Buffer.from(name), payload, Buffer.alloc(4)])
    data.writeUInt32BE(payload.length)
    data.writeUInt32BE(crc32(data.subarray(4, -4)), data.length - 4)
    return data
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(5, 4)
  header[8] = 8
  header[9] = 2
  const raw = Buffer.alloc((3 * width + 1) * 5)
  raw[3 * pixel + 1] = 44
  for (let i = 1; i < 5; i++) raw[i * (3 * width + 1)] = i
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', header),
    chunk('tEXt', Buffer.from('must-not-share')),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

test('review strips metadata, maps oversized screen pixels, rejects corrupt and out-of-bounds screenshots', () => {
  const screen = controlScreen(png(3072))
  assert(validateVisionPng(screen.png))
  assert(!screen.png.includes('must-not-share'))
  assert.equal(screen.width, 1536)
  assert.deepEqual(screen.target(20, 1, png(3072)), { x: 41, y: 2 })
  assert.equal(screen.target(20, 1, png(3072, 41)), undefined)
  assert.equal(screen.target(20, 1, png(768)), undefined)
  assert.throws(() => controlScreen(png(4097)))
  const damaged = png()
  damaged[44] ^= 17
  assert.throws(() => controlScreen(damaged))
  screen.clear()
  assert(screen.png.every((value) => value === 0))
})

const execute = { action: 'execute', x: 3, y: 1, input: 'click' }
const ask = { action: 'suggest', goal: 'Find the navigation menu.' }
async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-step-'))
  const botId = randomUUID(),
    taskId = randomUUID(),
    id = randomUUID()
  const f = {
    data: png(),
    valid: true,
    allowed: true,
    included: true,
    record: { id, status: 'running', os: 'linux' },
    calls: [],
    prompts: [],
    proposal: { input: 'click', x: 3, y: 1, reason: 'Open the menu.' },
  }
  const computer = createComputerConnection({
    directory,
    key: 'sk_fixture_only',
    id,
    hasBot: (key) => key === botId,
    async fetchImpl(url, options) {
      assert.equal(options.redirect, 'error')
      const root = 'https://www.orgo.ai/api/computers/' + id
      if (url === root) return Response.json(f.record)
      if (url === root + '/screens') return Response.json({ screens: [] })
      if (url === root + '/screenshot?response_format=binary&format=png')
        return new Response(f.data, { headers: { 'Content-Type': 'image/png' } })
      assert([root + '/click', root + '/scroll'].includes(url))
      assert.equal(options.method, 'POST')
      const action = url.split('/').at(-1)
      f.calls.push({ action, ...JSON.parse(options.body) })
      if (f.fail) throw Error('sk_fixture_only')
      return Response.json({ success: true, action, private: 'must-not-share' })
    },
  })
  t.after(() => {
    computer.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const runtime = {
    computerTask: (bot, task) => f.included && task === taskId && bot === botId,
    computerReviewGate: () => () => f.allowed,
    async runEditor(order, prompt, hooks) {
      const id = f.expected ?? 'chatgpt'
      assert.deepEqual(order, [id])
      assert(hooks.permitted(id))
      assert(!hooks.permitted(id === 'claude' ? 'chatgpt' : 'claude'))
      if (id === 'claude') {
        assert.equal(hooks.image, undefined)
        assert.equal(hooks.images.length, 1)
      } else assert.equal(hooks.images, undefined)
      f.upload = hooks.image ?? hooks.images[0]
      f.prompts.push({ prompt, image: Buffer.from(f.upload) })
      await f.wait?.(hooks)
      return { provider: f.provider ?? id, text: f.raw ?? JSON.stringify(f.proposal) }
    },
  }
  const status = await computer.botStatus(botId)
  const { revision } = await computer.botAction({
    botId,
    action: 'assign',
    id,
    confirmed: true,
    revision: status.revision,
  })
  const base = { botId, revision, taskId, confirmed: true }
  f.revokeReview = computer.revokeReview
  f.control = (data, scope) => computer.botControl({ ...base, ...data }, () => f.valid, runtime, scope)
  f.capture = (extra = {}) => f.control({ action: 'frame', ...extra })
  f.pause = () => computer.botAction({ ...base, action: 'pause' })
  return f
}

test('one allowed review is bound to the exact frame, direct task, owner approval and model proposal', async (t) => {
  const f = await fixture(t)
  const { frame, bytes, reviewers } = await f.capture()
  assert.deepEqual(reviewers, ['chatgpt', 'claude'])
  assert.equal(f.prompts.length, 0)
  await assert.rejects(f.control({ ...ask, frame, confirmed: false }))
  await assert.rejects(f.control({ ...ask, frame, goal: 'password = no' }))
  await assert.rejects(f.control({ ...ask, frame, taskId: randomUUID() }))
  await assert.rejects(f.control({ ...ask, frame, revision: randomUUID() }))
  await assert.rejects(f.control({ ...ask, frame, botId: randomUUID() }))
  assert.deepEqual(await f.control({ ...ask, frame }), f.proposal)
  await assert.rejects(f.control({ ...ask, frame }))
  assert.equal(f.prompts.length, 1)
  assert.deepEqual(f.prompts[0].image, bytes)
  assert(!bytes.includes('must-not-share'))
  assert.match(f.prompts[0].prompt, /Find the navigation menu/)
  assert.doesNotMatch(f.prompts[0].prompt, /sk_fixture_only/)
  for (const issue of [
    { x: 4 },
    { y: 2 },
    { input: 'up' },
    { input: 'bash' },
    { x: 340 },
    { x: 2.1 },
    { confirmed: false },
    { double: true },
    { taskId: null },
  ]) {
    await assert.rejects(f.control({ ...execute, frame, ...issue }))
  }
  assert.equal(f.calls.length, 0)
  const result = await Promise.allSettled([
    f.control({ ...execute, frame }),
    f.control({ ...execute, frame }),
  ])
  assert.equal(result.filter((r) => r.status === 'fulfilled').length, 1)
  assert.deepEqual(f.calls, [{ action: 'click', x: 3, y: 1 }])
  await assert.rejects(f.control({ ...execute, frame }))
})

test('manual steps require a current screen and a running accessible machine, no replay on a lost response', async (t) => {
  const f = await fixture(t)
  const first = await f.capture()
  const { frame } = await f.capture()
  await assert.rejects(f.control({ ...execute, frame: first.frame }))
  f.data = png(340, 3)
  await assert.rejects(f.control({ ...execute, frame }), /changed/)
  const readonly = await f.capture()
  f.record.permissions = { canWrite: false }
  await assert.rejects(f.control({ ...execute, frame: readonly.frame }), /Control write/)
  f.record.permissions = { canWrite: true }
  const offline = await f.capture()
  f.record.asleep = true
  await assert.rejects(f.control({ ...execute, frame: offline.frame }))
  f.record.asleep = false
  const manual = await f.capture({ taskId: null })
  await assert.rejects(f.control({ ...ask, frame: manual.frame, taskId: null }))
  assert.equal(f.calls.length, 0)
  f.fail = true
  const data = { ...execute, input: 'down', frame: manual.frame, taskId: null }
  await assert.rejects(f.control(data), /Could not confirm/)
  await assert.rejects(f.control(data), /changed/)
  assert.deepEqual(f.calls, [{ action: 'scroll', x: 3, y: 1, direction: 'down', amount: 3 }])
  assert.deepEqual(f.prompts, [])
})

test('malformed or extra provider output, revocation and excluded tasks cannot execute', async (t) => {
  const f = await fixture(t)
  for (const bad of [
    { command: 'bash' },
    { input: 'type' },
    { x: -1 },
    { y: 5 },
    { reason: 'API key = no' },
  ]) {
    const { frame } = await f.capture()
    f.proposal = { input: 'click', x: 3, y: 1, reason: 'Open the menu.', ...bad }
    await assert.rejects(f.control({ ...ask, frame }), /No usable/)
    await assert.rejects(f.control({ ...execute, frame }))
  }
  f.proposal = { input: 'stop', reason: 'Sign in privately.' }
  const stopped = await f.capture()
  assert.deepEqual(await f.control({ ...ask, frame: stopped.frame }), f.proposal)
  await assert.rejects(f.control({ ...execute, frame: stopped.frame }))
  f.proposal = { input: 'click', x: 3, y: 1, reason: 'Inspect.' }
  const { frame } = await f.capture()
  await f.control({ ...ask, frame })
  f.allowed = false
  await assert.rejects(f.control({ ...execute, frame }))
  f.allowed = true
  f.included = false
  await assert.rejects(f.control({ ...execute, frame }))
  assert.equal(f.calls.length, 0)
})

test('taking over interrupts model work, blocks fresh screenshots and invalidates the old approval', async (t) => {
  const f = await fixture(t)
  const { frame } = await f.capture()
  const started = Promise.withResolvers()
  f.wait = ({ signal }) =>
    new Promise((resolve) => {
      signal.addEventListener('abort', resolve, { once: true })
      started.resolve()
    })
  const result = f.control({ ...ask, frame })
  await started.promise
  const paused = await f.pause()
  await assert.rejects(result, /Check this task/)
  await assert.rejects(f.capture({ revision: paused.revision }), /paused/)
  await assert.rejects(f.control({ ...execute, frame }))
  assert.equal(f.calls.length, 0)
})

test('step controls require local origin and CSRF even with authenticated remote owner access', async (t) => {
  const { createApp } = await import('./http.mjs')
  const { once } = await import('node:events')
  const { request } = await import('node:http')
  let calls = 0
  for (const external of [false, true]) {
    const secret = 'test-only-owner-key-long-enough-for-loopback'
    const server = createApp({
      ...(external && { origin: 'https://rgos.test', secret }),
      runtime: {},
      computer: {
        botControl() {
          calls++
          return { ok: true }
        },
      },
    })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      server.closeAllConnections()
      server.close()
    })
    const port = server.address().port
    const origin = external ? 'https://rgos.test' : 'http://127.0.0.1:' + port
    let cookie = ''
    const send = (path, body, headers = {}) =>
      new Promise((resolve, reject) => {
        const req = request(
          {
            hostname: '127.0.0.1',
            port,
            path,
            method: body ? 'POST' : 'GET',
            headers: {
              host: new URL(origin).host,
              origin,
              cookie,
              'content-type': 'application/json',
              ...headers,
            },
          },
          async (res) => {
            const chunks = []
            for await (const chunk of res) chunks.push(chunk)
            resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString(), headers: res.headers })
          },
        )
        req.on('error', reject)
        req.end(body && JSON.stringify(body))
      })
    if (external) {
      const login = await send('/api/login', { key: secret })
      assert.equal(login.status, 200)
      cookie = login.headers['set-cookie'][0].split(';')[0]
    }
    const { csrf_token } = JSON.parse((await send('/api/v1/auth/csrf')).body)
    assert(csrf_token)
    const path = '/api/computer/bot/control'
    const headers = { 'x-csrf-token': csrf_token }
    assert.equal((await send(path, { action: 'frame' })).status, 403)
    assert.equal(
      (await send(path, { action: 'frame' }, { ...headers, origin: 'https://other.test' })).status,
      403,
    )
    assert.equal((await send(path + '?other=1', { action: 'frame' }, headers)).status, 403)
    assert.equal((await send(path, { action: 'frame' }, headers)).status, external ? 403 : 200)
  }
  assert.equal(calls, 1)
})

test('a hosted review cannot be reused from another sign-in or after logout', async (t) => {
  const f = await fixture(t)
  const { frame } = await f.control({ action: 'frame' }, 'owner-a')
  await assert.rejects(f.control({ ...execute, frame }, 'owner-b'))
  await assert.rejects(f.control({ ...ask, frame }, 'owner-b'))
  f.revokeReview('owner-b')
  assert.deepEqual(await f.control({ ...ask, frame }, 'owner-a'), f.proposal)
  f.revokeReview('owner-a')
  await assert.rejects(f.control({ ...execute, frame }, 'owner-a'))
  assert.equal(f.calls.length, 0)
})

test('guided reviews share one screen and a bounded list of actions only with the selected subscription', async (t) => {
  const f = await fixture(t)
  const history = ['click', 'handback', 'up', 'down']
  for (const provider of ['claude', 'chatgpt']) {
    f.expected = provider
    const { frame, bytes } = await f.capture()
    assert.deepEqual(await f.control({ ...ask, frame, provider, history }), f.proposal)
    const sent = f.prompts.at(-1)
    assert.deepEqual(sent.image, bytes)
    assert.ok(sent.prompt.includes(JSON.stringify(history)))
    assert.match(sent.prompt, /take over to sign in/)
    assert.doesNotMatch(sent.prompt, /sk_fixture_only/)
    assert(f.upload.every((n) => n === 0))
    assert.equal(f.calls.length, f.prompts.length - 1)
    await assert.rejects(f.control({ ...execute, frame, provider }))
    await f.control({ ...execute, frame })
    await assert.rejects(f.control({ ...execute, frame }))
  }
  assert.equal(f.calls.length, 2)
})

test('guided login, done and stop consume the frame and cannot authorize a computer action', async (t) => {
  const f = await fixture(t)
  for (const input of ['login', 'done', 'stop']) {
    f.proposal = { input, reason: 'Review the current screen.' }
    const { frame } = await f.capture()
    const guided = { ...ask, frame, provider: 'chatgpt', history: [] }
    assert.deepEqual(await f.control(guided), f.proposal)
    await assert.rejects(f.control({ ...execute, frame }))
    await assert.rejects(f.control(guided))
    if (input !== 'stop')
      await assert.rejects(f.control({ ...ask, frame: (await f.capture()).frame }), /No usable/)
  }
  assert.deepEqual(f.calls, [])
})

test('untrusted history, provider changes, sensitive goals and malformed outcomes fail closed', async (t) => {
  const f = await fixture(t)
  const { frame } = await f.capture()
  const request = { ...ask, frame, provider: 'claude', history: [] }
  for (const invalid of [
    { provider: 'gemini' },
    { provider: ['claude'] },
    { history: null },
    { history: ['click', 'email'] },
    { history: ['type'] },
    { history: [{ text: 'token = secret' }] },
    { history: Array(13).fill('click') },
    { goal: 'Use code 123456' },
    { goal: '123 456' },
    { goal: 'API key = value' },
    { confirmed: false },
    { image: 'upload' },
  ])
    await assert.rejects(f.control({ ...request, ...invalid }))
  await assert.rejects(f.control({ ...ask, frame, provider: 'claude' }))
  await assert.rejects(f.control({ ...ask, frame, history: [] }))
  assert.equal(f.prompts.length, 0)
  f.expected = 'claude'
  f.provider = 'chatgpt'
  await assert.rejects(f.control(request), /Claude access/)
  await assert.rejects(f.control({ ...execute, frame }))
  delete f.provider
  for (const raw of [
    '{"input":"type","input":"click","x":3,"y":1,"reason":"Inspect"}',
    '{"input":"login","reason":"Code 123456"}',
    '{"input":"login","reason":"Enter PIN 1234"}',
    '{"input":"done","reason":"https://example.test"}',
    '{"input":"done","reason":"Visit.","x":3,"y":1}',
  ]) {
    f.raw = raw
    const { frame } = await f.capture()
    await assert.rejects(f.control({ ...request, frame }), /No usable/)
    await assert.rejects(f.control({ ...execute, frame }))
  }
  assert.deepEqual(f.calls, [])
})

test('computer review follows the bot’s models, recall lineage, provider changes and uninterrupted model access', async (t) => {
  const { createRuntime } = await import('./runtime.mjs')
  const app = createRuntime({
    path: ':memory:',
    memoryOptions: { env: {} },
    availability: async () => ({}),
    runWithFallback: async ([provider]) => ({ provider, text: 'Check the screen.' }),
  })
  t.after(() => app.close())
  const bot = { name: 'Support', order: ['chatgpt'] }
  const { botId, threadId } = await app.action({ type: 'createBot', ...bot })
  async function submit(replyTo) {
    const { runId } = await app.action({
      type: 'send',
      threadId,
      text: 'Look for the menu',
      requestId: randomUUID(),
      replyTo,
    })
    for (let i = 0; i < 100; i++) {
      const s = await app.snapshot()
      if (s.runs.find((r) => r.id === runId)?.status === 'done')
        return s.messages.find((m) => m.runId === runId && !m.botId)
      await new Promise((r) => setTimeout(r, 5))
    }
    assert.fail('Task did not complete')
  }
  const first = await submit()
  const set = (order) => app.action({ ...bot, type: 'updateBot', botId, order })
  const both = ['chatgpt', 'claude']
  const controller = new AbortController()
  const gate = (m) => app.computerReviewGate(botId, m.id, controller.signal)
  // A screen is only offered to a model the bot has.
  assert.equal(gate(first)('claude'), false)
  assert.equal(gate(first)('chatgpt'), true)
  // A model enabled after the task was sent can review a new frame for it.
  await set(both)
  assert.equal(gate(first)('claude'), true)
  assert.equal(gate(first)('chatgpt'), true)
  const next = await submit()
  const initial = gate(next)
  assert(initial('claude'))
  await set(['chatgpt'])
  await set(both)
  assert(!initial('claude'))
  assert(initial('chatgpt'))
  const account = gate(next)
  app.subscriptionChanged('claude')
  assert(!account('claude'))
  assert(account('chatgpt'))
  const reply = await submit(next.id)
  const stale = gate(reply)
  assert(stale('chatgpt'))
  await app.action({ type: 'setRecall', runId: next.runId, excluded: true })
  await app.action({ type: 'setRecall', runId: next.runId, excluded: false })
  assert(!stale('chatgpt'))
  const restored = gate(reply)
  assert(restored('chatgpt'))
  controller.abort()
  assert(!restored('chatgpt'))
})

test('a guided quota hold or revoked reviewer cannot leave a usable approval', async (t) => {
  const f = await fixture(t)
  f.expected = 'claude'
  const request = { ...ask, provider: 'claude', history: ['click'] }
  const { frame } = await f.capture()
  f.wait = async () => {
    f.allowed = false
    throw Object.assign(Error('fixture'), { code: 'quota' })
  }
  await assert.rejects(f.control({ ...request, frame }), { status: 429, message: /Claude limit/ })
  f.allowed = true
  await assert.rejects(f.control({ ...execute, frame }))
  f.wait = undefined
  const next = await f.capture()
  await f.control({ ...request, frame: next.frame })
  f.allowed = false
  await assert.rejects(f.control({ ...execute, frame: next.frame }))
  assert.deepEqual(f.calls, [])
  assert(f.upload.every((n) => n === 0))
})
