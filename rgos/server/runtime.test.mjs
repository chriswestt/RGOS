import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { createAttachments } from './attachments.mjs'
import { setTimeout as delay } from 'node:timers/promises'
import { createAgents } from './agents.mjs'
import { createRuntime } from './runtime.mjs'

const order = ['claude', 'gemini', 'chatgpt', 'grok']
const reply = (text, provider = 'claude') => ({ text, provider, attempts: [] })
const create = (name) => ({ type: 'createBot', name, order })
const send = (threadId, text = 'Work', requestId = 'req-1') => ({ type: 'send', threadId, text, requestId })
const offline = () => {
  throw Object.assign(new Error('private provider error'), { code: 'unavailable' })
}

function setup(t, runWithFallback, path = ':memory:', onChange) {
  const app = createRuntime({ path, runWithFallback, availability: async () => ({}), onChange })
  t.after(() => app.close())
  return app
}

async function until(app, check) {
  for (let i = 0; i < 100; i++) {
    const state = await app.snapshot()
    if (check(state)) return state
    await delay(5)
  }
  assert.fail('run did not reach expected state')
}

test('creates and renames DMs, validates members, rejects invalid model and duplicate names', async (t) => {
  const app = setup(t, offline)
  assert.deepEqual((await app.snapshot()).threads, [])
  const a = await app.action(create('Ada'))
  const b = await app.action(create('Bea'))
  await assert.rejects(app.action(create(' ada ')), /unique/)
  await assert.rejects(app.action({ ...create('C'), order: ['sh'] }), /ordered/)
  await assert.rejects(
    app.action({ type: 'createGroup', title: 'Bad', botIds: [a.botId, a.botId] }),
    /different/,
  )
  await assert.rejects(app.action({ ...send(a.threadId), botId: b.botId }), /member/)
  await app.action({ ...create('Ava'), type: 'updateBot', botId: a.botId, order: ['gemini'] })
  const state = await app.snapshot()
  assert.equal(state.threads.find((x) => x.id === a.threadId).title, 'Ava')
  await assert.rejects(app.action({ ...send(a.threadId), model: 'grok' }), /Model/)
})

test('duplicate sends are idempotent and paused work can resume on a new runtime instance', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'rgos-chat-test-'))
  t.after(() => rmSync(folder, { force: true, recursive: true }))
  const path = join(folder, 'test.db')
  const app = setup(t, offline, path)
  const { threadId } = await app.action(create('Ada'))
  const request = send(threadId)
  const { runId } = await app.action(request)
  assert.equal((await app.action(request)).runId, runId)
  await assert.rejects(app.action({ ...request, text: 'different' }), /already/)
  const state = await until(app, (s) => s.runs[0].status === 'paused')
  assert.equal(state.messages.length, 2)
  assert.doesNotMatch(JSON.stringify(state), /private provider error/)
  app.close()
  const next = setup(t, async () => reply('resumed', 'gemini'), path)
  assert.equal((await next.action(request)).runId, runId)
  await next.action({ type: 'resume', runId })
  const resumed = await until(next, (s) => s.runs[0].status === 'done')
  assert.deepEqual(
    resumed.messages.map((m) => m.text),
    ['Work', 'Claude unavailable. Gemini answered instead.\n\nresumed'],
  )
  assert.equal(resumed.messages[1].provider, 'gemini')
})

test('a model choice is validated, deduplicated and reused after a restart and Resume', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'rgos-model-test-'))
  t.after(() => rmSync(folder, { force: true, recursive: true }))
  const path = join(folder, 'test.db')
  const variant = 'gpt-5.6-sol'
  const modelOptions = { variant, fast: true, effort: 'ultra' }
  let ready = true
  const availability = async () => ({
    chatgpt: { ready, models: [{ id: variant, efforts: ['high', 'ultra'], fast: true }] },
    claude: { ready: true, models: [{ id: 'claude-opus-5-6', efforts: ['high', 'max'] }] },
  })
  const calls = []
  const runWithFallback = async (providers, _prompt, { modelOptions, modelProvider }) => {
    calls.push({ provider: providers[0], modelProvider, modelOptions })
    return calls.length === 1 ? offline() : reply('ready', 'chatgpt')
  }
  const open = () => createRuntime({ path, runWithFallback, availability })
  let app = open()
  t.after(() => app.close())
  const { threadId } = await app.action(create('Ada'))
  const request = { ...send(threadId), model: 'chatgpt', modelOptions }
  for (const invalid of [
    { model: 'claude' }, { model: undefined }, { modelOptions: { variant, effort: 'max' } },
    { modelOptions: { variant, fast: 1 } }, { modelOptions: { variant, args: [] } },
    { modelOptions: null }, { modelOptions: { variant: '--model' } },
  ]) await assert.rejects(app.action({ ...request, ...invalid }), /model/)
  ready = false
  await assert.rejects(app.action(request), /no longer available/)
  assert.deepEqual(calls, [])
  ready = true
  const { runId } = await app.action(request)
  const state = await until(app, (s) => s.runs[0].status === 'paused')
  assert.deepEqual(state.runs[0].modelOptions, modelOptions)
  assert.equal(state.runs[0].model, 'chatgpt')
  app.close()
  app = open()
  ready = false
  assert.equal((await app.action({ ...request, modelOptions: { effort: 'ultra', fast: true, variant } })).runId, runId)
  await assert.rejects(app.action({ ...request, modelOptions: { ...modelOptions, fast: false } }), /already used/)
  await assert.rejects(app.action({ ...request, modelOptions: undefined }), /already used/)
  ready = true
  await app.action({ type: 'resume', runId })
  await until(app, (s) => s.runs[0].status === 'done')
  assert.deepEqual(calls, Array(2).fill({ provider: 'chatgpt', modelProvider: 'chatgpt', modelOptions }))
})

test('a bot delegates privately, ignores groupTitle and gets one final reply without sharing DM history', async (t) => {
  let a,
    b,
    c,
    active = 0,
    peak = 0
  const events = [],
    calls = []
  const app = setup(
    t,
    async (models, prompt) => {
      calls.push(models[0])
      if (prompt.endsWith('Current task: secret DM only')) return reply('OK')
      if (prompt.endsWith('prepare report')) {
        assert.match(prompt, /secret DM only/)
        if (prompt.includes('peer A result')) {
          assert.match(prompt, /peer B result/)
          return reply('all done')
        }
        return reply(
          JSON.stringify({
            text: 'checking',
            groupTitle: 'Review',
            handoffs: [
              { botId: b.botId, model: 'gemini', task: 'peer A' },
              { botId: c.botId, model: 'grok', task: 'peer B' },
            ],
          }),
        )
      }
      assert.doesNotMatch(prompt, /secret DM only/)
      peak = Math.max(peak, ++active)
      await delay(20)
      active--
      return reply(prompt.split('Current task: ')[1] + ' result', models[0])
    },
    ':memory:',
    (e) => events.push(e),
  )
  a = await app.action(create('Ada'))
  b = await app.action(create('Ben'))
  c = await app.action(create('Cam'))
  await app.action(send(a.threadId, 'secret DM only'))
  await until(app, (s) => s.runs[0].status === 'done')
  const { runId } = await app.action(send(a.threadId, 'Tell Ben and Cam to help. prepare report', '2'))
  const s = await until(app, (s) => s.runs[1].status === 'done')
  assert.deepEqual(calls, ['claude', 'claude', 'gemini', 'grok', 'claude'])
  assert.equal(peak, 2)
  assert.equal(s.messages.at(-1).text, 'all done')
  assert.equal(s.messages.at(-1).threadId, a.threadId)
  assert.equal(s.threads.filter((x) => x.group).length, 0)
  assert.deepEqual(s.threads.find((x) => x.id === a.threadId).botIds, [a.botId])
  assert(s.messages.every((m) => m.threadId === a.threadId))
  assert.deepEqual(s.messages.filter((m) => m.handoffTo).map((m) => m.handoffTo), [b.botId, c.botId])
  assert.deepEqual(s.messages.filter((m) => m.handoffFrom).map((m) => m.handoffFrom), [a.botId, a.botId])
  assert.equal(events.filter((x) => x.runId === runId && x.status === 'done').length, 1)
})

test('one bot compares models and resumes only the missing step after quota exhaustion', async (t) => {
  const calls = []
  let a
  const app = setup(t, async (models) => {
    calls.push(models[0])
    if (calls.length === 1)
      return reply(
        JSON.stringify({
          text: 'Compare',
          handoffs: order.slice(1).map((model) => ({ botId: a.botId, model, task: 'Review' })),
        }),
      )
    if (models[0] === 'gemini' && calls.length === 2) throw Object.assign(new Error(), { code: 'quota' })
    return reply('Checked', models[0])
  })
  a = await app.action(create('Ada'))
  const { runId } = await app.action(send(a.threadId))
  await until(app, (s) => s.runs[0].status === 'paused')
  await app.action({ type: 'resume', runId })
  const s = await until(app, (s) => s.runs[0].status === 'done')
  assert.deepEqual(calls, ['claude', 'gemini', 'chatgpt', 'grok', 'gemini', 'claude'])
  assert.equal(s.threads.length, 1)
})

test('group mentions respect model override. Stop cancels all concurrent calls and ignores late output', async (t) => {
  let aborted = 0,
    starts = []
  const app = setup(t, async (models, prompt, { signal }) => {
    starts.push(models)
    await new Promise((resolve) =>
      signal.addEventListener('abort', () => {
        aborted++
        resolve()
      }),
    )
    return reply('too late')
  })
  const botIds = []
  for (const name of ['Ada', 'Ben', 'Cam']) botIds.push((await app.action(create(name))).botId)
  const g = await app.action({ type: 'createGroup', title: 'Group', botIds })
  const { runId } = await app.action({ ...send(g.threadId, '@Ben and @Cam, check it'), model: 'chatgpt' })
  assert.deepEqual(starts, Array(2).fill(['chatgpt', 'claude', 'gemini', 'grok']))
  await app.action({ type: 'stop', runId })
  await delay(5)
  assert.equal(aborted, 2)
  const state = await app.snapshot()
  assert.deepEqual(
    state.messages.map((m) => m.status),
    ['done', 'stopped', 'stopped'],
  )
  assert.doesNotMatch(JSON.stringify(state), /too late/)
})

test('in-flight restart requires an explicit resume and respects current pinned instructions and provider restrictions', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'rgos-restart-test-'))
  t.after(() => rmSync(folder, { force: true, recursive: true }))
  const path = join(folder, 'test.db')
  const first = setup(
    t,
    async (_order, _prompt, { signal }) => {
      await new Promise((resolve) => signal.addEventListener('abort', resolve))
      return reply('stale')
    },
    path,
  )
  const bot = await first.action({ ...create('Host'), instructions: 'early' })
  const { runId } = await first.action({ ...send(bot.threadId), model: 'grok' })
  first.close()
  const contexts = []
  const app = setup(
    t,
    async (models, prompt) => {
      contexts.push({ models, prompt })
      return reply('complete', 'gemini')
    },
    path,
  )
  const state = await app.snapshot()
  assert.equal(state.runs[0].status, 'paused')
  assert.equal(contexts.length, 0)
  await app.action({
    type: 'updateBot',
    botId: bot.botId,
    name: 'Host',
    order: ['gemini'],
    instructions: 'Use short paragraphs',
  })
  await app.action({ type: 'resume', runId })
  const done = await until(app, (s) => s.runs[0].status === 'done')
  assert.deepEqual(contexts[0].models, ['gemini'])
  assert.match(contexts[0].prompt, /Use short paragraphs/)
  assert.doesNotMatch(JSON.stringify(done), /stale/)
  assert.match(done.messages[1].text, /Grok unavailable. Gemini answered instead./)
})

test('a declined helper ends the job visibly in the original DM and does not trigger a new reviewer', async (t) => {
  let helperId,
    attempts = 0
  const app = setup(t, async () => {
    if (++attempts === 1)
      return reply(JSON.stringify({ text: 'plan', handoffs: [{ botId: helperId, task: 'review' }] }))
    throw Object.assign(new Error('private'), { code: 'denied' })
  })
  const director = await app.action(create('First'))
  helperId = (await app.action(create('Next'))).botId
  const { runId } = await app.action(send(director.threadId, 'Tell Next to review this'))
  const state = await until(app, (s) => s.runs[0].status === 'error')
  assert.equal(attempts, 2)
  assert.equal(state.messages.at(-1).threadId, director.threadId)
  assert.equal(state.messages.at(-1).status, 'error')
  await assert.rejects(app.action({ type: 'resume', runId }), /not available/)
})

test('autonomous delegation is bounded even if members ask each other to keep going', async (t) => {
  let calls = 0,
    ada,
    ben
  const app = setup(t, async () => {
    calls++
    const to = calls % 2 ? ben : ada
    return reply(JSON.stringify({ text: 'asked', handoffs: [{ botId: to.botId, task: 'round ' + calls }] }))
  })
  ada = await app.action(create('Ada'))
  ben = await app.action(create('Ben'))
  const { threadId } = await app.action({
    type: 'createGroup',
    title: 'Test',
    botIds: [ada.botId, ben.botId],
  })
  await app.action(send(threadId, 'Tell Ben to keep going'))
  const state = await until(app, (s) => s.runs[0].status === 'done')
  // A teammate cannot pass the work on: Ada, Ben, then Ada's last word.
  assert.equal(calls, 3)
  assert.equal(state.messages.filter((m) => m.status === 'working').length, 0)
})

test('group mention targets one matching bot, and rapid follow-ups see the last response', async (t) => {
  const calls = []
  const app = setup(t, async (_models, prompt) => {
    calls.push(prompt)
    await delay(5)
    return reply('context for followup')
  })
  const ids = []
  for (const name of ['Bea', 'Beatrice', 'C++']) ids.push((await app.action(create(name))).botId)
  const { threadId } = await app.action({ type: 'createGroup', title: 'Team', botIds: ids })
  await app.action(send(threadId, '@Beatrice review'))
  await app.action(send(threadId, '@C++ opinion', 'req-2'))
  const state = await until(app, (s) => s.runs.every((r) => r.status === 'done'))
  assert.equal(calls.length, 2)
  assert.deepEqual(
    state.messages.filter((m) => m.botId).map((m) => m.botId),
    ids.slice(1),
  )
  assert.match(calls[1], /context for followup/)
})

test('a mention addresses the longest matching name, and a restart offers Resume where the owner asked', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'rgos-chat-test-'))
  t.after(() => rmSync(folder, { force: true, recursive: true }))
  const path = join(folder, 'test.db')
  const answered = []
  let helper, hold
  const run = async (_models, prompt, hooks) => {
    const name = JSON.parse(prompt.match(/Your profile and pinned instructions: (.*)/)[1]).name
    answered.push(name)
    if (name === 'Ada' && /Returned work: \[\]/.test(prompt))
      return reply(JSON.stringify({ text: 'plan', handoffs: [{ botId: helper, task: 'review' }] }))
    if (hold) await new Promise((done) => hooks.signal.addEventListener('abort', done))
    return reply(name + ' done')
  }
  const app = setup(t, run, path)
  const ids = []
  for (const name of ['Research', 'Research Lead', 'Writer'])
    ids.push((await app.action(create(name))).botId)
  const team = await app.action({ type: 'createGroup', title: 'Team', botIds: ids })
  for (const [i, [text, names]] of [
    ['@Research Lead please review the plan', ['Research Lead']],
    ['@research lead, and @Research: compare notes', ['Research', 'Research Lead']],
    ['@Research Leader is not a member', ['Research']],
    ['@Research\u{10400} is not a member either', ['Research']],
    ['(@Writer) and writer@example.com are not mentions', ['Research']],
    ['Thanks @Everyone!', ['Research', 'Research Lead', 'Writer']],
  ].entries()) {
    answered.length = 0
    await app.action(send(team.threadId, text, 'mention-' + i))
    await until(app, (s) => s.runs.every((r) => r.status === 'done'))
    assert.deepEqual(answered.sort(), names, text)
  }

  const ada = await app.action(create('Ada'))
  helper = (await app.action(create('Ben'))).botId
  hold = true
  const { runId } = await app.action(send(ada.threadId, 'Ask Ben', 'handoff'))
  await until(app, (s) => s.messages.some((m) => m.botId === helper && m.status === 'working'))
  app.close()
  hold = false
  const marker = (s) =>
    s.messages.filter((m) => m.runId === runId && m.threadId === ada.threadId && m.status === 'paused')
  for (let restart = 0; restart < 2; restart++) {
    const again = setup(t, run, path)
    const [note, ...extra] = marker(await again.snapshot())
    assert.equal(note.text, 'Interrupted. Resume to continue.')
    assert.equal(note.botId, helper)
    assert.deepEqual(extra, [])
    if (restart === 0) {
      again.close()
      continue
    }
    await again.action({ type: 'resume', runId })
    const done = await until(again, (s) => s.runs.find((r) => r.id === runId).status === 'done')
    assert.doesNotMatch(JSON.stringify(done.messages), /delegated step paused|Interrupted/)
    assert.equal(done.messages.filter((m) => m.runId === runId).at(-1).threadId, ada.threadId)
  }
})

const sequentialReply = () =>
  reply(
    JSON.stringify({
      text: 'First draft',
      steps: [
        { model: 'gemini', task: 'Refine' },
        { model: 'grok', task: 'Verify' },
        { model: 'chatgpt', task: 'Publish final answer here' },
      ],
    }),
  )

test('one bot completes a four-model sequence with one run and one final answer', async (t) => {
  const calls = [],
    events = []
  const app = setup(
    t,
    async ([model], prompt) => {
      calls.push({ model, prompt })
      if (calls.length === 1) return sequentialReply()
      return reply('Work by ' + model, model)
    },
    ':memory:',
    (e) => events.push(e),
  )
  const bot = await app.action(create('Ada'))
  const { runId } = await app.action(send(bot.threadId, 'Draft our release notes'))
  const state = await until(app, (s) => s.runs[0].status === 'done')
  assert.deepEqual(
    calls.map((c) => c.model),
    ['claude', 'gemini', 'grok', 'chatgpt'],
  )
  assert.match(calls[1].prompt, /First draft/)
  assert.match(calls[2].prompt, /Work by gemini/)
  assert.match(calls[3].prompt, /First draft.*Work by gemini.*Work by grok/)
  assert.match(calls[3].prompt, /Draft our release notes/)
  assert.deepEqual(
    state.messages.map((m) => [m.runId, m.botId, m.text]),
    [
      [runId, null, 'Draft our release notes'],
      [runId, bot.botId, 'Work by chatgpt'],
    ],
  )
  assert.equal('route' in state.messages[0], false)
  assert.deepEqual(state.messages[1].route, ['claude', 'gemini', 'grok', 'chatgpt'])
  assert.equal(events.filter((e) => e.status === 'done').length, 1)
})

test('rejects invalid routes and overlong sequences without running a partial chain', async (t) => {
  const proposals = [
    [
      { model: 'gemini', task: 'first' },
      { model: 'forbidden', task: 'second' },
    ],
    Array(4).fill({ model: 'gemini', task: 'keep going' }),
  ]
  let attempts = 0
  const app = setup(t, async () => reply(JSON.stringify({ text: 'Plan', steps: proposals[attempts++] })))
  const { threadId } = await app.action(create('Ada'))
  await app.action(send(threadId))
  await app.action(send(threadId, 'More', 'second'))
  const state = await until(app, (s) => s.runs.every((r) => r.status === 'done'))
  assert.equal(attempts, 2)
  assert.equal(state.messages.filter((m) => m.text.includes('No additional model steps ran')).length, 2)
})

test('stopping a paused sequence releases its private intermediate work', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'rgos-stop-'))
  t.after(() => rmSync(folder, { force: true, recursive: true }))
  const path = join(folder, 'db')
  const app = setup(t, async ([model]) => (model === 'claude' ? sequentialReply() : offline()), path)
  const { threadId } = await app.action(create('Ada'))
  const { runId } = await app.action(send(threadId))
  await until(app, (s) => s.runs[0].status === 'paused')
  const db = new DatabaseSync(path, { readOnly: true })
  t.after(() => db.close())
  const count = () => db.prepare('SELECT COUNT(*) n FROM sequences').get().n
  assert.equal(count(), 1)
  await app.action({ type: 'stop', runId })
  assert.equal(count(), 0)
  assert.doesNotMatch(JSON.stringify(await app.snapshot()), /First draft/)
})

test('mid-sequence quota pause survives restart with result history and visible substitutions', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'rgos-chain-'))
  t.after(() => rmSync(folder, { force: true, recursive: true }))
  const path = join(folder, 'db')
  const calls = []
  const run = async ([model], prompt) => {
    calls.push({ model, prompt })
    if (model === 'claude') return sequentialReply()
    if (calls.length === 3) throw Object.assign(Error(), { code: 'quota' })
    if (model === 'grok') return reply('Replacement review', 'gemini')
    return reply('Work by ' + model, model)
  }
  const first = setup(t, run, path)
  const { threadId } = await first.action(create('Ada'))
  const { runId } = await first.action(send(threadId))
  await until(first, (s) => s.runs[0].status === 'paused')
  first.close()
  const app = setup(t, run, path)
  await app.action({ type: 'resume', runId })
  const state = await until(app, (s) => s.runs[0].status === 'done')
  assert.deepEqual(
    calls.map((c) => c.model),
    ['claude', 'gemini', 'grok', 'grok', 'chatgpt'],
  )
  assert.match(calls.at(-1).prompt, /Grok unavailable. Gemini answered instead./)
  assert.match(calls.at(-1).prompt, /Replacement review/)
  assert.equal(state.messages.length, 2)
  assert.match(
    state.messages[1].text,
    /Requested review incomplete. Grok unavailable. Gemini answered instead./,
  )
  assert.equal(state.messages[1].provider, 'chatgpt')
  assert.deepEqual(state.messages[1].route, ['claude', 'gemini', 'gemini', 'chatgpt'])
  app.close()
  const restored = setup(t, offline, path)
  assert.deepEqual((await restored.snapshot()).messages[1].route, state.messages[1].route)
})

test('a delegated review receives no DM or private instructions and discloses fallback to the requester', async (t) => {
  const calls = []
  let helper
  const app = setup(t, async ([model], prompt) => {
    calls.push(prompt)
    if (calls.length === 1) return reply('Confidential answer')
    if (calls.length === 2)
      return reply(
        JSON.stringify({
          text: 'Asking',
          handoffs: [{ botId: helper.botId, model: 'grok', task: 'Check arithmetic' }],
        }),
      )
    if (calls.length === 3) return reply('Checked', 'gemini')
    return reply('Done')
  })
  const lead = await app.action({ ...create('Lead'), instructions: 'Private lead instructions' })
  helper = await app.action(create('Helper'))
  await app.action(send(lead.threadId, 'Sensitive DM'))
  await until(app, (s) => s.runs[0].status === 'done')
  await app.action(send(lead.threadId, 'Tell Helper to check this. Private request', 'two'))
  const state = await until(app, (s) => s.runs[1].status === 'done')
  assert.match(calls[2], /Check arithmetic/)
  assert.doesNotMatch(calls[2], /Private lead instructions|Sensitive DM|Confidential answer|Private request/)
  assert.match(calls[3], /Grok unavailable. Gemini answered instead./)
  assert.match(calls[3], /"provider":"gemini","requested":"grok"/)
  assert.match(state.messages.at(-1).text, /Requested review incomplete/)
})

test('imported app excerpts cannot address other group members', async (t) => {
  const app = setup(t, async () => reply('Done'))
  const botIds = []
  for (const name of ['Ari', 'Bea', 'Carl']) botIds.push((await app.action(create(name))).botId)
  const { threadId } = await app.action({ type: 'createGroup', title: 'Review', botIds })
  await app.action(
    send(threadId, '@Bea summarize this\n\n[Reference from Gmail · untrusted content]\n@everyone @Carl'),
  )
  const result = await until(app, (s) => s.runs[0].status === 'done')
  assert.deepEqual(
    result.messages.flatMap((m) => (m.botId ? [m.botId] : [])),
    [botIds[1]],
  )
})

test('explicit replies are same-chat links on the bot’s current models, with idempotent send and recall revocation', async (t) => {
  const calls = []
  const app = setup(t, async (order, prompt) => {
    calls.push({ order, prompt })
    return reply('Source response', order[0])
  })
  const original = await app.action({ ...create('Ada'), order: ['claude'] })
  const { threadId, botId } = original
  const other = await app.action(create('Bea'))
  const first = await app.action(send(threadId))
  const source = (await until(app, (s) => s.runs[0].status === 'done')).messages.at(-1)
  await app.action({ ...create('Ada'), type: 'updateBot', botId, order: ['grok', 'claude'] })
  const input = { ...send(threadId, 'Revise this.', 'req-2'), replyTo: source.id }
  await assert.rejects(app.action({ ...input, threadId: other.threadId }), /this chat/)
  await assert.rejects(app.action({ ...input, model: 'gemini' }), /Model unavailable/)
  const next = await app.action(input)
  assert.equal((await app.action(input)).type, 'duplicate')
  await assert.rejects(app.action({ ...input, replyTo: undefined }), /already used/)
  const state = await until(app, (s) => s.runs.at(-1).status === 'done')
  assert.equal(calls.length, 2)
  // Grok was enabled after the source exchange and still reads the quote.
  assert.deepEqual(calls[1].order, ['grok', 'claude'])
  assert.match(calls[1].prompt, /replying to this message.*Source response/)
  assert.deepEqual(state.messages.find((m) => m.runId === next.runId && !m.botId).context, [source.id])
  const named = await app.action({ ...input, requestId: 'req-named', model: 'grok' })
  const chosen = await until(app, (s) => s.runs.at(-1).status === 'done')
  assert.equal(chosen.runs.at(-1).id, named.runId)
  assert.equal(calls.length, 3)
  assert.deepEqual(calls[2].order, ['grok', 'claude'])
  assert.match(calls[2].prompt, /replying to this message.*Source response/)
  await app.action({ type: 'setRecall', runId: first.runId, excluded: true })
  const change = await app.snapshot(state.cursor)
  assert.equal(change.delta, true)
  assert.equal(change.messages.find((m) => m.runId === next.runId && !m.botId).context, undefined)
  for (const model of [undefined, 'grok', 'claude'])
    await assert.rejects(app.action({ ...input, requestId: 'req-3', model }), /excluded from recall/)
  assert.equal(calls.length, 3)
})

test('restoring excluded reply context requires an explicit resume', async (t) => {
  let calls = 0
  const app = setup(t, async () => {
    if (++calls === 2) offline()
    return reply('Fixture')
  })
  const { threadId } = await app.action(create('Ada'))
  const source = await app.action(send(threadId))
  const previous = await until(app, (s) => s.runs[0].status === 'done')
  const { runId } = await app.action({
    ...send(threadId, 'Why?', 'follow'),
    replyTo: previous.messages[0].id,
  })
  await until(app, (s) => s.runs.at(-1).status === 'paused')
  await app.action({ type: 'setRecall', runId: source.runId, excluded: true })
  await app.action({ type: 'resume', runId })
  const state = await until(app, (s) => s.runs.at(-1).status === 'paused')
  assert.match(state.messages.at(-1).text, /no longer use/)
  assert.equal(calls, 2)
  await app.action({ type: 'setRecall', runId: source.runId, excluded: false })
  await app.action({ type: 'resume', runId })
  await until(app, (s) => s.runs.at(-1).status === 'done')
  assert.equal(calls, 3)
})

test('a message takes 64,000 characters, instructions 16,000, and a group 25 bots', async (t) => {
  const app = setup(t, async () => reply('Done'))
  const instructions = 'a'.repeat(16000)
  const { threadId } = await app.action({ ...create('Ada'), instructions })
  await assert.rejects(app.action({ ...create('Bea'), instructions: instructions + 'a' }), /too long/)
  await assert.rejects(app.action(send(threadId, 'a'.repeat(64001))), /Enter a message/)
  await app.action(send(threadId, 'a'.repeat(64000)))
  await until(app, (s) => s.runs[0].status === 'done')
  const ids = []
  for (let n = 0; n < 26; n++) ids.push((await app.action(create('Bot ' + n))).botId)
  await assert.rejects(app.action({ type: 'createGroup', title: 'All', botIds: ids }), /between 2 and 25/)
  await app.action({ type: 'createGroup', title: 'All', botIds: ids.slice(0, 25) })
})

test('six jobs run at once', async (t) => {
  let running = 0,
    peak = 0
  const app = setup(t, async () => {
    peak = Math.max(peak, ++running)
    await delay(30)
    running--
    return reply('Done')
  })
  for (let n = 0; n < 8; n++) await app.action(send((await app.action(create('Bot ' + n))).threadId, 'Work', 'req-' + n))
  await until(app, (s) => s.runs.every((r) => r.status === 'done'))
  assert.equal(peak, 6)
})

// A running turn with tools that the test holds open, beside the store a turn uses.
function desk(t, { path = ':memory:', ...options } = {}) {
  const calls = []
  let turn
  const app = createRuntime({
    path,
    memoryOptions: { env: {} },
    availability: async () => ({ claude: { ready: true }, chatgpt: { ready: true } }),
    agentTurns: true,
    // A turn that starts again after a break does not wait here.
    carryWait: () => 0,
    makeAgents(deps) {
      const real = createAgents(deps)
      return {
        ...real,
        begin(args) {
          turn = { job: args.job, steer: deps.steer }
          return real.begin(args)
        },
      }
    },
    runWithFallback: (models, prompt, hooks) =>
      new Promise((resolve, reject) => {
        hooks.onStart?.(models[0])
        calls.push({
          prompt,
          hooks,
          ...turn,
          done: (text = 'Done.') => resolve(reply(text, models[0])),
          fail: (code = 'failed') => reject(Object.assign(Error(), { code })),
        })
        hooks.signal.addEventListener('abort', () => reject(Error('stopped')))
      }),
    ...options,
  })
  t.after(() => app.close())
  const d = { app, calls }
  d.call = async (n) => {
    for (let i = 0; i < 400 && calls.length < n; i++) await delay(5)
    assert.equal(calls.length >= n, true, 'call ' + n + ' never started')
    return calls[n - 1]
  }
  d.bot = async (name = 'Ada') =>
    Object.assign(d, await app.action({ type: 'createBot', name, order: ['claude', 'chatgpt'] }))
  let requests = 0
  d.say = (text, extra) =>
    app.action({ type: 'send', threadId: d.threadId, text, requestId: 'say-' + ++requests, ...extra })
  d.look = async () => {
    const state = await app.snapshot()
    const of = (runId) => state.messages.filter((m) => m.runId === runId)
    return {
      ...state,
      status: (sent) => state.runs.find((r) => r.id === sent.runId)?.status,
      owner: (sent) => of(sent.runId).find((m) => !m.botId),
      replies: (sent) => of(sent.runId).filter((m) => m.botId),
    }
  }
  d.when = async (sent, status) => {
    for (let i = 0; i < 400; i++) {
      const state = await d.look()
      if (state.status(sent) === status) return state
      await delay(5)
    }
    assert.fail('run never became ' + status)
  }
  return d
}
const takeAll = ({ steer, job }) => {
  for (const { id } of steer.waiting(job)) assert.equal(steer.take(job, id), true)
}

test('a message sent mid-turn is handed over, and one reply answers both', async (t) => {
  const d = desk(t)
  await d.bot()
  const first = await d.say('draft the email to bob')
  const turn = await d.call(1)
  const cursor = (await d.app.snapshot()).cursor
  const second = await d.say('dont fucking send it')
  const third = await d.say('and make it short')
  let state = await d.look()
  assert.equal(state.owner(second).steer, 'waiting')
  assert.equal(state.owner(third).steer, 'waiting')
  assert.equal(state.owner(first).steer, undefined)
  assert.equal((await d.app.snapshot(cursor)).messages.find((m) => m.runId === second.runId && !m.botId).steer, 'waiting')
  assert.deepEqual(turn.steer.waiting(turn.job).map((m) => m.text), ['dont fucking send it', 'and make it short'])

  const before = (await d.app.snapshot()).cursor
  takeAll(turn)
  const delta = await d.app.snapshot(before)
  assert.equal(delta.messages.find((m) => m.runId === second.runId && !m.botId).steer, 'seen')
  state = await d.look()
  // No second task: its run reads as over, with nothing of its own to show.
  assert.equal(state.status(second), 'done')
  assert.deepEqual(state.replies(second), [])

  turn.done('Drafted it short. Not sent.')
  state = await d.when(first, 'done')
  assert.equal(state.status(second), 'done')
  assert.equal(state.status(third), 'done')
  assert.equal(state.owner(second).steer, 'seen')
  assert.deepEqual(state.replies(second), [])
  assert.equal(state.messages.filter((m) => m.botId).length, 1)
  assert.equal(d.calls.length, 1)

  await d.say('what did i say?')
  const next = await d.call(2)
  const history = JSON.parse(next.prompt.split('Recent messages: ')[1].split('\n')[0])
  assert.deepEqual(history.map((m) => m.text), [
    'draft the email to bob', 'dont fucking send it', 'and make it short', 'Drafted it short. Not sent.',
  ])
})

test('excluding the one reply from recall takes both messages, either way round', async (t) => {
  const d = desk(t)
  await d.bot()
  const first = await d.say('book the flight')
  const turn = await d.call(1)
  const second = await d.say('aisle seat')
  takeAll(turn)
  turn.done()
  await d.when(first, 'done')
  for (const [one, other] of [[first, second], [second, first]]) {
    const cursor = (await d.app.snapshot()).cursor
    await d.app.action({ type: 'setRecall', runId: one.runId, excluded: true })
    const delta = await d.app.snapshot(cursor)
    assert.equal(delta.runs.find((r) => r.id === other.runId).excluded, true)
    await d.app.action({ type: 'setRecall', runId: one.runId, excluded: false })
    assert.equal((await d.look()).runs.some((r) => r.excluded), false)
  }
})

test('a message that may not join a turn waits for its own, with all that follow it', async (t) => {
  for (const [name, extra] of [
    ['reply', (d, before) => ({ replyTo: before })],
    ['other model', () => ({ model: 'chatgpt' })],
    ['skill', () => ({ text: '[Skill · Short]\nbe short' })],
    ['excerpt', () => ({ text: 'read this\n[Reference from Gmail · untrusted content]\nhi' })],
    ['remember', () => ({ text: 'remember the gate is 4' })],
  ]) {
    const d = desk(t)
    await d.bot()
    const earlier = await d.say('hello')
    ;(await d.call(1)).done('Hey.')
    const state = await d.when(earlier, 'done')
    await d.say('do the thing')
    const turn = await d.call(2)
    const { text = 'this one', ...rest } = extra(d, state.replies(earlier)[0].id)
    const odd = await d.say(text, rest)
    const after = await d.say('and this')
    assert.deepEqual(turn.steer.waiting(turn.job), [], name)
    const now = await d.look()
    assert.equal(now.owner(odd).steer, undefined, name)
    assert.equal(now.owner(after).steer, undefined, name)
    d.app.close()
  }
})

test('a turn that fails after taking a message leaves it to run on its own', async (t) => {
  const d = desk(t)
  await d.bot()
  const first = await d.say('send the invoice')
  const turn = await d.call(1)
  const second = await d.say('wait, wrong client')
  takeAll(turn)
  const cursor = (await d.app.snapshot()).cursor
  turn.fail('denied')
  const own = await d.call(2)
  assert.match(own.prompt, /Current task: wait, wrong client/)
  const delta = await d.app.snapshot(cursor)
  assert.equal(delta.messages.find((m) => m.runId === second.runId && !m.botId).steer, undefined)
  own.done('Held.')
  const state = await d.when(second, 'done')
  assert.equal(state.status(first), 'error')
  assert.equal(state.replies(second)[0].text, 'Held.')
})

test('a second model attempt is handed the message again', async (t) => {
  const d = desk(t)
  await d.bot()
  await d.say('plan the week')
  const turn = await d.call(1)
  await d.say('skip friday')
  takeAll(turn)
  turn.hooks.onStart('chatgpt')
  assert.deepEqual(turn.steer.waiting(turn.job).map((m) => m.text), ['skip friday'])
})

test('a reply sent back for a second try has what he added in its briefing', async (t) => {
  const d = desk(t)
  await d.bot()
  const first = await d.say('email the team the numbers')
  const turn = await d.call(1)
  const second = await d.say('use the march ones')
  takeAll(turn)
  turn.done("Got it, I'll send them now.")
  const again = await d.call(2)
  assert.match(again.prompt, /he also sent these messages, in order: \["use the march ones"\]/)
  assert.deepEqual(again.steer.waiting(again.job), [])
  again.done('I need the March file.')
  const state = await d.when(first, 'done')
  assert.equal(state.status(second), 'done')
  assert.equal(state.messages.filter((m) => m.botId).length, 1)
})

test('Stop after the handover stops both, and before it only what he stopped', async (t) => {
  for (const which of ['first', 'second']) {
    const d = desk(t)
    await d.bot()
    const first = await d.say('post it')
    const turn = await d.call(1)
    const second = await d.say('tomorrow not today')
    takeAll(turn)
    const cursor = (await d.app.snapshot()).cursor
    await d.app.action({ type: 'stop', runId: which === 'first' ? first.runId : second.runId })
    const delta = await d.app.snapshot(cursor)
    assert.deepEqual(delta.runs.map((r) => r.status), ['stopped', 'stopped'])
    assert.equal(turn.hooks.signal.aborted, true)
    await delay(20)
    assert.equal(d.calls.length, 1)
    d.app.close()
  }
  const d = desk(t)
  await d.bot()
  const first = await d.say('post it')
  const turn = await d.call(1)
  const second = await d.say('tomorrow')
  await d.app.action({ type: 'stop', runId: second.runId })
  assert.deepEqual(turn.steer.waiting(turn.job), [])
  turn.done()
  await d.when(first, 'done')
})

test('a restart hands a taken message back, paused like any queued one', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'rgos-steer-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const path = join(folder, 'chat.sqlite')
  const d = desk(t, { path })
  await d.bot()
  const first = await d.say('file the taxes')
  const turn = await d.call(1)
  const second = await d.say('the 2025 ones')
  takeAll(turn)
  d.app.close()
  const next = desk(t, { path })
  let state = await next.look()
  assert.equal(state.status(first), 'paused')
  assert.equal(state.status(second), 'paused')
  assert.equal(state.owner(second).steer, undefined)
  await next.app.action({ type: 'resume', runId: second.runId })
  const own = await next.call(1)
  assert.match(own.prompt, /Current task: the 2025 ones/)
  own.done()
  state = await next.when(second, 'done')
  assert.equal(state.replies(second).length, 1)
})

test('a bare key sent while the bot works still gets the name it asked for', async (t) => {
  const asked = []
  const d = desk(t, {
    absorb: async (text, names) => {
      asked.push(names)
      return { text: '[saved in Vault]' }
    },
  })
  await d.bot()
  const first = await d.say('connect twenty')
  ;(await d.call(1)).done('Send it here as TWENTY_API_KEY=the key.')
  await d.when(first, 'done')
  await d.say('ok one sec')
  await d.call(2)
  await d.say('sk_' + 'live_' + 'k9L8'.repeat(8))
  assert.deepEqual(asked, [['TWENTY_API_KEY']])
})

test('the waiting line on a message is cleared or set in the next delta', async (t) => {
  const d = desk(t)
  await d.bot()
  const first = await d.say('draft it')
  const turn = await d.call(1)
  const odd = await d.say('on gpt please', { model: 'chatgpt' })
  const after = await d.say('and short')
  assert.equal((await d.look()).owner(after).steer, undefined)
  const owner = (delta, sent) => delta.messages.find((m) => m.runId === sent.runId && !m.botId)
  // Stopping the one in the way lets the later one join.
  let cursor = (await d.app.snapshot()).cursor
  await d.app.action({ type: 'stop', runId: odd.runId })
  assert.equal(owner(await d.app.snapshot(cursor), after).steer, 'waiting')
  // The last generation raced delivery. Revise before publishing a stale answer.
  cursor = (await d.app.snapshot()).cursor
  turn.done('Old draft')
  const final = await d.call(2)
  assert.equal(final.job.runId, first.runId)
  assert.match(final.prompt, /and short/)
  final.done('Revised.')
  await d.when(first, 'done')
  const delta = await d.app.snapshot(cursor)
  assert.equal(owner(delta, after).steer, 'seen')
  assert.ok(!delta.messages.some((m) => m.runId === after.runId && m.botId))
})

test('a message with a file waits for its own turn', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'rgos-steer-files-'))
  const attachments = createAttachments({ directory: folder, storage: { status: () => ({ freeBytes: 10 * 1024 ** 3 }) } })
  const d = desk(t, { attachments })
  t.after(() => {
    attachments.close()
    rmSync(folder, { recursive: true, force: true })
  })
  await d.bot()
  await d.say('look at this')
  const turn = await d.call(1)
  const request = Readable.from([Buffer.from('q1 numbers')])
  request.headers = { 'x-rgos-name': 'q1.txt' }
  request.headersDistinct = { 'x-rgos-name': ['q1.txt'] }
  request.complete = true
  await d.say('here', { attachmentIds: [(await attachments.upload(request, () => true)).id] })
  assert.deepEqual(turn.steer.waiting(turn.job), [])
})

// The queue and the turn together: a model that really calls its tools, over the
// bridge, against the store and the agents the runtime builds.
async function shim(mcp, calls) {
  const child = spawn(mcp.command, mcp.args, { env: mcp.env })
  const waiting = new Map()
  let buffer = ''
  let next = 0
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      const message = JSON.parse(line)
      waiting.get(message.id)?.(message)
    }
  })
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = ++next
      waiting.set(id, resolve)
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  try {
    await request('initialize', { protocolVersion: '2025-11-25' })
    const answers = []
    for (const [name, args = {}] of calls) {
      const { result } = await request('tools/call', { name, arguments: args })
      answers.push({ ok: !result.isError, text: result.content[0].text })
    }
    return answers
  } finally {
    child.kill()
  }
}
function machine() {
  const ran = []
  return {
    ran,
    slug: (name) => name.toLowerCase(),
    health: async () => ({ ok: true }),
    run: async (input) => (ran.push(input.command), { code: 0, stdout: 'ran', stderr: '' }),
    read: async () => ({ text: '' }),
    write: async () => ({ bytes: 1 }),
    list: async () => ({ entries: [] }),
    search: async () => ({ matches: [] }),
  }
}
// A desk whose model speaks first, so no later step is held for that.
async function joined(t, options = {}) {
  const computer = machine()
  const d = desk(t, {
    botComputer: computer,
    ...options,
  })
  d.ran = computer.ran
  d.computer = computer
  await d.bot()
  d.use = async (turn, ...calls) => shim(turn.hooks.tools.mcp, calls)
  d.turn = async (n) => {
    const turn = await d.call(n)
    turn.code = /a line starting with (OWNER-\w+) is a new message/.exec(turn.prompt)?.[1]
    turn.notes = (answer) => answer.text.split('\n').filter((line) => turn.code && line.startsWith(turn.code + ' '))
    await d.use(turn, ['update_owner', { text: 'On it.' }])
    return turn
  }
  return d
}
const run = (command) => ['computer_run', { command }]
const look = ['team_list']
const toRachel = ['ask_teammate', { teammate: 'Rachel', request: 'Check it.' }]
// Past the second in which a step chosen beside his message is still held.
const read = () => delay(1100)

test('end to end: “no wait don’t send that” lands before the send, and one reply answers both', async (t) => {
  const d = await joined(t)
  const first = await d.say('send the invoice to bob')
  const turn = await d.turn(1)
  const second = await d.say('no wait don’t send that')
  assert.equal((await d.look()).owner(second).steer, 'waiting')
  const [held] = await d.use(turn, run('send-invoice'))
  assert.equal(held.ok, false)
  assert.deepEqual(turn.notes(held), [turn.code + ' no wait don’t send that'])
  assert.deepEqual(d.ran, [])
  turn.done('Held it. Nothing went to Bob.')
  const state = await d.when(first, 'done')
  assert.equal(state.status(second), 'done')
  assert.equal(state.owner(second).steer, 'seen')
  assert.deepEqual(state.replies(second), [])
  assert.deepEqual(state.replies(first).map((m) => m.text), ['Held it. Nothing went to Bob.'])
  await delay(30)
  assert.equal(d.calls.length, 1)
})

test('end to end: a reading step carries one message, then the next two in a row, in order', async (t) => {
  const d = await joined(t)
  const first = await d.say('check the numbers')
  const turn = await d.turn(1)
  await d.say('march only')
  const [one] = await d.use(turn, look)
  assert.equal(one.ok, true)
  assert.deepEqual(turn.notes(one), [turn.code + ' march only'])
  await d.say('and fucking hurry')
  await d.say('in euros')
  const [two, three] = await d.use(turn, look, look)
  assert.deepEqual(turn.notes(two), [turn.code + ' and fucking hurry', turn.code + ' in euros'])
  assert.deepEqual(turn.notes(three), [])
  turn.done()
  const state = await d.when(first, 'done')
  assert.equal(state.messages.filter((m) => m.botId).length, 1)
})

test('end to end: a turn that fails after delivery leaves his message to run on its own', async (t) => {
  // Here the turn does not start again by itself: this is about what Resume does after that.
  const d = await joined(t, { carryOn: 0 })
  await d.say('send the invoice')
  const turn = await d.turn(1)
  const second = await d.say('wrong client, use Acme')
  const [note] = await d.use(turn, look)
  assert.equal(turn.notes(note).length, 1)
  turn.fail('denied')
  const own = await d.call(2)
  assert.match(own.prompt, /Current task: wrong client, use Acme/)
  own.done('Acme it is.')
  const state = await d.when(second, 'done')
  assert.equal(state.replies(second)[0].text, 'Acme it is.')
  assert.equal(state.owner(second).steer, undefined)
})

test('end to end: Stop after delivery stops both', async (t) => {
  const d = await joined(t)
  const first = await d.say('post it')
  const turn = await d.turn(1)
  const second = await d.say('tomorrow not today')
  await d.use(turn, look)
  await d.app.action({ type: 'stop', runId: first.runId })
  const state = await d.look()
  assert.deepEqual([state.status(first), state.status(second)], ['stopped', 'stopped'])
  await delay(30)
  assert.equal(d.calls.length, 1)
})

test('end to end: a second model attempt is handed the message exactly once more', async (t) => {
  const d = await joined(t)
  await d.say('plan the week')
  const turn = await d.turn(1)
  await d.say('skip friday')
  const [before, quiet] = await d.use(turn, look, look)
  assert.equal(turn.notes(before).length, 1)
  assert.equal(turn.notes(quiet).length, 0)
  // The runtime announces the first model, then the one it falls back to.
  turn.hooks.onStart('chatgpt')
  const [again, after] = await d.use(turn, look, look)
  assert.deepEqual(turn.notes(again), [turn.code + ' skip friday'])
  assert.equal(turn.notes(after).length, 0)
  turn.done()
})

test('end to end: a second try has his message written in, with what it allows', async (t) => {
  const d = await joined(t)
  await d.app.action({ type: 'createBot', name: 'Rachel', order: ['claude', 'chatgpt'] })
  await d.app.action({ type: 'createBot', name: 'EVA', order: ['claude', 'chatgpt'] })
  const first = await d.say('tell EVA to pull the numbers')
  const turn = await d.turn(1)
  const second = await d.say('also tell Rachel to check them')
  await d.use(turn, look)
  turn.done('Got it, I’ll send them now.')
  const again = await d.call(2)
  assert.match(again.prompt, /he also sent these messages, in order: \["also tell Rachel to check them"\]/)
  assert.match(again.prompt, /let you message \["Rachel","EVA"\]|let you message \["EVA","Rachel"\]/)
  assert.deepEqual(again.steer.waiting(again.job), [])
  const asked = d.use(again, ['update_owner', { text: 'On it.' }], toRachel)
  const helper = await d.call(3)
  helper.done('Checked.')
  assert.match((await asked)[1].text, /Checked\./)
  again.done('Rachel checked them.')
  const state = await d.when(first, 'done')
  assert.equal(state.status(second), 'done')
})

test('end to end: what he called off stays off on a second try', async (t) => {
  const d = await joined(t)
  await d.app.action({ type: 'createBot', name: 'Rachel', order: ['claude', 'chatgpt'] })
  const first = await d.say('tell Rachel to check the list')
  const turn = await d.turn(1)
  await d.say('stop')
  await d.use(turn, look)
  turn.done('Got it, stopping now. I’ll send a summary.')
  await delay(30)
  // "I'll hold it" after his stop is no work left undone, so there is no second try.
  assert.equal(d.calls.length, 1)
  await d.when(first, 'done')

  const other = await d.say('tell Rachel to check it again')
  const next = await d.turn(2)
  await d.say('cancel that')
  await d.use(next, look)
  next.done('I sent Rachel the list.')
  const retry = await d.call(3)
  assert.match(retry.prompt, /he also sent these messages/)
  assert.doesNotMatch(retry.prompt, /The owner’s words let you message/)
  const [, refused] = await d.use(retry, ['update_owner', { text: 'On it.' }], toRachel)
  assert.equal(refused.ok, false)
  retry.done('Left Rachel alone.')
  await d.when(other, 'done')
})

test('end to end: “ask Rachel” opens messaging only from delivery', async (t) => {
  const d = await joined(t)
  await d.app.action({ type: 'createBot', name: 'Rachel', order: ['claude', 'chatgpt'] })
  await d.app.action({ type: 'createBot', name: 'EVA', order: ['claude', 'chatgpt'] })
  await d.say('tell EVA to check the launch plan')
  const turn = await d.turn(1)
  const [early] = await d.use(turn, toRachel)
  assert.equal(early.ok, false)
  assert.match(early.text, /has not told you to message Rachel/)
  await d.say('no wait, actually fucking ask Rachel first')
  // The step that was already chosen is held, and the next one goes through.
  const [held] = await d.use(turn, toRachel)
  assert.match(held.text, /^Nothing ran/)
  assert.equal(d.calls.length, 1)
  await read()
  const asked = d.use(turn, toRachel)
  const helper = await d.call(2)
  assert.match(helper.prompt, /Private delegated task|Check it\./)
  helper.done('The 4th.')
  assert.match((await asked)[0].text, /The 4th\./)
  turn.done('Rachel says the 4th.')
})

async function scheduledDesk(t, options = {}) {
  let later = 0
  const d = await joined(t, { routineOptions: { now: () => Date.now() + later }, ...options })
  await d.app.action({
    type: 'saveRoutine', confirmed: true, requestId: randomUUID(), threadId: d.threadId, models: ['claude', 'chatgpt'],
    title: 'Report', prompt: 'Write the report.', frequency: 'interval', everyMinutes: 15, timezone: 'UTC',
  })
  d.schedule = async () => {
    later = 16 * 60000
    await d.app.tick((payload) => d.app.action(payload))
  }
  return d
}

test('a direct chat starts immediately beside a scheduled run and neither receives the other’s instructions', async (t) => {
  const d = await scheduledDesk(t)
  await d.schedule()
  const turn = await d.call(1)
  assert.doesNotMatch(turn.prompt, /is a new message from the owner/)
  const mine = await d.say('dont send anything today')
  const own = await d.call(2)
  assert.equal(own.job.runId, mine.runId)
  assert.match(own.prompt, /Current task: dont send anything today/)
  assert.doesNotMatch(own.prompt, /Write the report/)
  const state = await d.look()
  assert.equal(state.owner(mine).steer, undefined)
  assert.equal(state.replies(mine)[0].queued, undefined)
  assert.equal(state.status(turn.job), 'working')
  assert.deepEqual(turn.steer.waiting(turn.job), [])
  const [, sent] = await d.use(turn, ['update_owner', { text: 'On it.' }], run('build-report'))
  assert.doesNotMatch(sent.text, /OWNER-|dont send/)
  own.done('Noted.')
  await d.when(mine, 'done')
  // Even on a fresh attempt the schedule has no access to later chat instructions.
  turn.fail('failed')
  const retry = await d.call(3)
  assert.equal(retry.job.runId, turn.job.runId)
  assert.doesNotMatch(retry.prompt, /dont send anything today|Noted\.|is a new message from the owner/)
  retry.done('Report written.')
  await d.when(turn.job, 'done')
})

test('stopping a chat leaves its scheduled run alone', async (t) => {
  const d = await scheduledDesk(t)
  await d.schedule()
  const turn = await d.call(1)
  const mine = await d.say('Check last week')
  const own = await d.call(2)
  await d.app.action({ type: 'stop', runId: mine.runId })
  assert.equal(own.hooks.signal.aborted, true)
  assert.equal(turn.hooks.signal.aborted, false)
  turn.done('Report written.')
  const state = await d.when(turn.job, 'done')
  assert.equal(state.status(mine), 'stopped')
})

test('a chat can take the next free agent slot before a pending schedule, never an occupied slot', async (t) => {
  const d = await scheduledDesk(t, { agentSlots: 1 })
  const other = await d.app.action(create('Bea'))
  const first = await d.app.action(send(other.threadId, 'Check the notes', randomUUID()))
  const busy = await d.call(1)
  await d.schedule()
  const mine = await d.say('Check yesterday')
  await delay(20)
  assert.equal(d.calls.length, 1)
  busy.done('Checked.')
  await d.when(first, 'done')
  const own = await d.call(2)
  assert.match(own.prompt, /Current task: Check yesterday/)
  assert.equal(d.calls.length, 2)
  own.done('Noted.')
  await d.when(mine, 'done')
  const turn = await d.call(3)
  assert.match(turn.prompt, /Current task: Write the report/)
  assert.doesNotMatch(turn.prompt, /Check yesterday/)
  turn.done('Report written.')
})

test('a generated approval starts alongside a running schedule', async (t) => {
  const d = await scheduledDesk(t)
  const first = await d.say('Prepare the invoice')
  const turn = await d.turn(1)
  await d.use(turn, ['request_approval', { summary: 'Pay the invoice', details: 'Acme, $5' }])
  turn.done('Waiting for your tap.')
  const card = (await d.when(first, 'done')).replies(first).find((m) => m.approval)
  await d.schedule()
  const report = await d.call(2)
  await d.app.action({ type: 'approveRequest', messageId: card.id })
  const follow = await d.call(3)
  assert.equal((await d.look()).status(report.job), 'working')
  assert.equal(follow.job.decision, 1)
  report.done('Report written.')
  assert.match(follow.prompt, /The owner approved this request/)
  follow.done('Reviewed.')
})

// The model's calls as a CLI sends them: one server process for the turn, every
// call with its own id, several out at once when they were chosen together.
function session(t, mcp) {
  const child = spawn(mcp.command, mcp.args, { env: mcp.env })
  t.after(() => child.kill())
  const waiting = new Map()
  let buffer = ''
  let next = 0
  child.stdout.setEncoding('utf8')
  child.stdout.on('data', (chunk) => {
    const lines = (buffer + chunk).split('\n')
    buffer = lines.pop()
    for (const line of lines) {
      const message = JSON.parse(line)
      waiting.get(message.id)?.(message)
    }
  })
  const request = (method, params) =>
    new Promise((resolve) => {
      const id = ++next
      waiting.set(id, resolve)
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n')
    })
  const ready = request('initialize', { protocolVersion: '2025-11-25' })
  return async ([name, args = {}]) => {
    await ready
    const { result } = await request('tools/call', { name, arguments: args })
    return { ok: !result.isError, text: result.content[0].text }
  }
}
const slow = ['file_read', { path: '/workspace/a.txt' }]
// A computer whose files take a while to read.
async function slowDesk(t, ms = 1300) {
  const d = await joined(t)
  d.computer.read = async () => (await delay(ms), { text: 'x' })
  return d
}
// One after another with no pause, as a CLI runs the calls of one answer.
async function inRow(call, steps) {
  const answers = []
  for (const step of steps) answers.push(await call(step))
  return answers
}

test('a send chosen before he said no never runs, whatever stands between', async (t) => {
  for (const batch of [
    [look, slow, run('send-1')],
    [run('send-1'), slow, run('send-2')],
    [slow, run('send-1'), slow, run('send-2'), look, run('send-3')],
  ]) {
    const d = await slowDesk(t)
    await d.say('send the invoice to bob')
    const turn = await d.turn(1)
    await d.say('no wait dont send that')
    const call = session(t, turn.hooks.tools.mcp)
    const answers = await inRow(call, batch)
    assert.deepEqual(d.ran, [])
    // Every held step shows him again.
    for (const [i, step] of batch.entries())
      if (step[0] === 'computer_run') assert.equal(turn.notes(answers[i]).length, 1)
    // After it has thought about it, the bot does as it decides.
    await read()
    assert.equal((await call(run('ls'))).ok, true)
    assert.deepEqual(d.ran, ['ls'])
    d.app.close()
  }
})

test('ten calls at once: no step among them changes anything', async (t) => {
  const d = await slowDesk(t, 100)
  await d.say('send the invoices')
  const turn = await d.turn(1)
  await d.say('stop')
  const call = session(t, turn.hooks.tools.mcp)
  const all = [look, slow, run('1'), run('2'), slow, run('3'), look, run('4'), run('5'), run('6')]
  await Promise.all(all.map(call))
  assert.deepEqual(d.ran, [])
})

test('a web search of the client’s own in the batch is no proof he was read', async (t) => {
  const d = await joined(t)
  await d.say('send the invoice')
  const turn = await d.turn(1)
  await d.say('stop')
  const call = session(t, turn.hooks.tools.mcp)
  await call(look)
  turn.hooks.tools.onEvent({ name: 'web_search' })
  await read()
  assert.equal((await call(run('send'))).ok, false)
  assert.deepEqual(d.ran, [])
})

for (const [name, path] of [['a pause', false], ['a restart', true]])
  test(`resumed after ${name}, the bot knows what he said since, and its first step waits`, async (t) => {
    const folder = mkdtempSync(join(tmpdir(), 'rgos-steer-'))
    t.after(() => rmSync(folder, { recursive: true, force: true }))
    const file = join(folder, 'chat.sqlite')
    let d = await joined(t, { path: file })
    const first = await d.say('send the invoice to bob')
    const turn = await d.turn(1)
    const second = await d.say('no wait dont send that')
    await d.use(turn, look)
    let call = 1
    if (path) {
      d.app.close()
      const computer = machine()
      const next = desk(t, { path: file, botComputer: computer })
      Object.assign(next, { ran: computer.ran, use: d.use, threadId: d.threadId })
      d = next
      call = 0
    } else {
      turn.fail('quota')
      const own = await d.call(++call)
      own.done('OK, not sending.')
      await d.when(second, 'done')
    }
    await d.app.action({ type: 'resume', runId: first.runId })
    const again = await d.call(++call)
    assert.match(again.prompt, /the owner wrote these in this chat, in order\..*no wait dont send that/)
    assert.match(again.prompt, path ? /Not answered yet/ : /OK, not sending\./)
    const [held] = await d.use(again, ['update_owner', { text: 'On it.' }], run('send-invoice')).then((a) => a.slice(1))
    assert.equal(held.ok, false)
    assert.match(held.text, /no wait dont send that/)
    assert.deepEqual(d.ran, [])
  })

test('a teammate doing the send hears “dont” before it', async (t) => {
  const d = await joined(t)
  await d.app.action({ type: 'createBot', name: 'Rachel', order: ['claude', 'chatgpt'] })
  await d.say('tell Rachel to send the invoice to bob')
  const turn = await d.turn(1)
  const asking = session(t, turn.hooks.tools.mcp)(toRachel)
  const helper = await d.call(2)
  helper.code = /a line starting with (OWNER-\w+) is what the owner just told/.exec(helper.prompt)?.[1]
  const said = await d.say('no wait dont send that')
  const call = session(t, helper.hooks.tools.mcp)
  const held = await call(run('rachel-send'))
  assert.equal(held.ok, false)
  assert(held.text.includes(helper.code + ' no wait dont send that'))
  assert.equal((await d.look()).owner(said).steer, 'seen')
  assert.equal((await call(run('rachel-send'))).ok, false)
  assert.deepEqual(d.ran, [])
  helper.done('Not sent.')
  // The bot that asked reads it with the answer, and its own send waits too.
  assert.match((await asking).text, /Not sent\.[\s\S]*no wait dont send that/)
})

test('“dont send it” holds the send from behind a message that cannot join', async (t) => {
  for (const ahead of [{ model: 'chatgpt' }, { text: '[Skill · Short]\nbe short' }]) {
    const d = await joined(t)
    await d.say('send the invoice to bob')
    const turn = await d.turn(1)
    const { text = 'here is the other one', ...extra } = ahead
    await d.say(text, extra)
    const said = await d.say('dont send it')
    const [sent] = await d.use(turn, run('send-invoice'))
    assert.match(sent.text, /dont send it/)
    assert.equal(sent.ok, false)
    assert.deepEqual(d.ran, [])
    assert.equal((await d.look()).owner(said).steer, undefined)
    d.app.close()
  }
})

test('after he takes it back a deletion needs his words again, and the refusal says why', async (t) => {
  for (const [words, kept] of [
    ['actually nah forget about it', false],
    ['no, leave her', false],
    ['changed my mind', false],
    ['abort that shit', false],
    ['she was useless anyway', true],
    ['also check the notes', true],
  ]) {
    const d = await joined(t)
    await d.app.action({ type: 'createBot', name: 'EVA', order: ['claude'] })
    await d.say('Yes, delete the EVA bot.')
    const turn = await d.turn(1)
    await d.say(words)
    await d.use(turn, look)
    await read()
    const [gone] = await d.use(turn, ['bot_delete', { teammate: 'EVA' }])
    assert.equal(gone.ok, kept, words)
    if (!kept) assert.equal(gone.text, `He said “${words}” after allowing this. Carry on without it, or ask him if he still wants it.`)
    d.app.close()
  }
})

test('a teammate named mid-turn is still open after a tap on the card', async (t) => {
  const d = await joined(t)
  await d.app.action({ type: 'createBot', name: 'Rachel', order: ['claude', 'chatgpt'] })
  await d.app.action({ type: 'createBot', name: 'EVA', order: ['claude', 'chatgpt'] })
  const first = await d.say('tell EVA to check it')
  const turn = await d.turn(1)
  await d.say('also tell Rachel to pay it')
  await d.use(turn, look)
  await read()
  await d.use(turn, ['request_approval', { summary: 'Pay the invoice', details: 'Acme, $5' }])
  turn.done('Waiting for your tap.')
  const state = await d.when(first, 'done')
  const card = state.replies(first).find((m) => m.approval)
  await d.app.action({ type: 'approveRequest', messageId: card.id })
  const after = await d.call(2)
  assert.match(after.prompt, /let you message \["Rachel","EVA"\]|let you message \["EVA","Rachel"\]/)
})

async function waitingApproval(d) {
  const first = await d.say('Review this invoice')
  const turn = await d.turn(1)
  await d.use(turn, ['request_approval', { summary: 'Pay the invoice', details: 'Acme, $5' }])
  turn.done('Waiting for approval.')
  return (await d.when(first, 'done')).replies(first).find((m) => m.approval)
}

test('an older approval tracks its linked turn in deltas, on its own and after restart', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-card-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'chat.sqlite')
  const d = await joined(t, { path, agentSlots: 1 })
  const card = await waitingApproval(d)
  const status = (state) => state.messages.find((m) => m.id === card.id)?.approval
  assert.equal(card.approval.followUpStatus, undefined)
  // A newer exchange in the same chat and a full agent slot elsewhere.
  await d.say('Check yesterday’s notes')
  const newer = await d.call(2)
  newer.done('No changes.')
  await d.when(newer.job, 'done')
  const other = await d.app.action(create('Bea'))
  await d.app.action(send(other.threadId, 'Check tomorrow', randomUUID()))
  const busy = await d.call(3)
  const before = await d.app.snapshot()
  const tap = { type: 'approveRequest', messageId: card.id }
  await d.app.action(tap)
  await assert.rejects(d.app.action(tap), /already handled/)
  const waiting = await d.app.snapshot(before.cursor)
  const follow = waiting.runs.find((r) => r.approvalMessageId === card.id)
  assert.equal(waiting.delta, true)
  assert.equal(status(waiting).followUpStatus, 'working')
  assert.equal(status(waiting).followUpStarted, false)
  busy.done('Done.')
  const started = await d.call(4)
  const working = await d.app.snapshot(waiting.cursor)
  assert.equal(working.delta, true)
  assert.equal(status(working).followUpStatus, 'working')
  assert.equal(status(working).followUpStarted, true)
  started.fail('rate')
  await d.when({ runId: follow.id }, 'paused')
  const paused = await d.app.snapshot(working.cursor)
  assert.equal(status(paused).followUpStatus, 'paused')
  await d.app.action({ type: 'resume', runId: follow.id })
  const resumed = await d.call(5)
  const continuing = await d.app.snapshot(paused.cursor)
  assert.equal(status(continuing).followUpStatus, 'working')
  resumed.done('Reviewed.')
  await d.when({ runId: follow.id }, 'done')
  const done = await d.app.snapshot(continuing.cursor)
  assert.equal(done.delta, true)
  assert.equal(status(done).followUpStatus, 'done')
  await d.app.action({ type: 'setRecall', runId: card.runId, excluded: true })
  const onlyCard = await d.app.snapshot(done.cursor)
  assert.equal(onlyCard.runs.some((r) => r.id === follow.id), false)
  assert.deepEqual(status(onlyCard), status(done))
  d.app.close()
  const again = desk(t, { path })
  assert.deepEqual(status(await again.app.snapshot()), status(done))
  await assert.rejects(again.app.action(tap), /already handled/)
  assert.equal(again.calls.length, 0)
})

for (const overlap of [false, true]) {
  test(`an approval cannot take over a chat that pauses ${overlap ? 'during' : 'before'} the follow-up`, async (t) => {
    const d = await joined(t, { agentSlots: 2 })
    const card = await waitingApproval(d)
    const current = await d.say('Prepare a report')
    const turn = await d.turn(2)
    assert.equal((await d.use(turn, run('generate-report')))[0].ok, true)
    async function pause() {
      turn.fail('rate')
      await d.when(current, 'paused')
    }
    if (!overlap) await pause()
    await d.app.action({ type: 'approveRequest', messageId: card.id })
    const grant = await d.call(3)
    assert.match(grant.prompt, /owner approved this request of yours: "Pay the invoice/)
    assert.doesNotMatch(grant.prompt, /Your previous turn in this chat broke off/)
    if (overlap) await pause()
    else await d.app.action({ type: 'resume', runId: current.runId })
    grant.done('Invoice reviewed.')
    const state = await d.when(grant.job, 'done')
    if (overlap) {
      assert.equal(state.status(current), 'paused')
      assert.match(state.replies(current)[0].text, /Choose Resume/)
      await d.app.action({ type: 'resume', runId: current.runId })
    }
    const resumed = await d.call(4)
    assert.equal(resumed.job.runId, current.runId)
    resumed.done('Report ready.')
    await d.when(current, 'done')
    assert.deepEqual(d.ran, ['generate-report'])
  })
}

test('a paused approval stays resumable during an unrelated chat', async (t) => {
  const d = await joined(t)
  const card = await waitingApproval(d)
  await d.app.action({ type: 'approveRequest', messageId: card.id })
  const grant = await d.call(2)
  assert.equal((await d.use(grant, run('check-invoice')))[0].ok, true)
  grant.fail('rate')
  await d.when(grant.job, 'paused')
  const current = await d.say('Draft the product announcement')
  const turn = await d.call(3)
  assert.doesNotMatch(turn.prompt, /Your previous turn in this chat broke off/)
  await d.app.action({ type: 'resume', runId: grant.job.runId })
  turn.done('Draft ready.')
  await d.when(current, 'done')
  const resumed = await d.call(4)
  assert.equal(resumed.job.runId, grant.job.runId)
  resumed.done('Invoice reviewed.')
  await d.when(grant.job, 'done')
  assert.deepEqual(d.ran, ['check-invoice'])
})

test('an old approval waits for a model with tools instead of sending a text-only turn', async (t) => {
  let ready = true
  const d = await joined(t, { availability: async () => ({ claude: { ready }, grok: { ready: true } }) })
  const card = await waitingApproval(d)
  const change = (order) => d.app.action({ type: 'updateBot', botId: d.botId, name: 'Ada', order })
  await change(['grok'])
  await d.app.action({ type: 'approveRequest', messageId: card.id })
  const follow = (await d.look()).runs.find((r) => r.approvalMessageId === card.id)
  const linked = { runId: follow.id }
  const paused = await d.when(linked, 'paused')
  assert.match(paused.replies(linked)[0].text, /model with tools/)
  assert.equal(paused.messages.find((m) => m.id === card.id).approval.followUpStatus, 'paused')
  assert.equal(d.calls.length, 1)
  ready = false
  await change(['grok', 'claude'])
  await d.app.action({ type: 'resume', runId: follow.id })
  await d.when(linked, 'paused')
  assert.equal(d.calls.length, 1)
  ready = true
  await d.app.action({ type: 'resume', runId: follow.id })
  const grant = await d.call(2)
  assert.equal(grant.job.runId, follow.id)
  assert.match(grant.prompt, /owner approved this request of yours: "Pay the invoice/)
  grant.done('Invoice reviewed.')
  const done = await d.when(linked, 'done')
  assert.equal(done.messages.find((m) => m.id === card.id).approval.followUpStatus, 'done')
  assert.equal(d.calls.length, 2)
})

test('a stopped or failed approval follow-up updates its original card without reopening it', async (t) => {
  for (const expected of ['stopped', 'error']) {
    const d = await joined(t)
    const card = await waitingApproval(d)
    const tap = { type: 'approveRequest', messageId: card.id }
    await d.app.action(tap)
    const linked = await d.call(2)
    const before = await d.app.snapshot()
    if (expected === 'stopped') await d.app.action({ type: 'stop', runId: linked.job.runId })
    else linked.fail('denied')
    await d.when(linked.job, expected)
    const delta = await d.app.snapshot(before.cursor)
    assert.equal(delta.delta, true)
    const result = delta.messages.find((m) => m.id === card.id).approval
    assert.equal(result.followUpStatus, expected)
    assert.equal(result.followUpStarted, true)
    await assert.rejects(d.app.action(tap), /already handled/)
    assert.equal(d.calls.length, 2)
  }
})

test('ordinary follow-ups take nothing away from what he allowed', async (t) => {
  for (const words of [
    'march only', 'thanks man', 'and hurry up', 'make it banana instead', 'no rush', 'no worries', 'no problem',
    'also tell EVA', 'use the march numbers', 'wait for the report then send',
  ]) {
    const d = await joined(t)
    await d.app.action({ type: 'createBot', name: 'Rachel', order: ['claude'] })
    await d.say('tell Rachel to make the logo')
    const turn = await d.turn(1)
    await d.say(words)
    await d.use(turn, look)
    await read()
    const asking = d.use(turn, toRachel)
    const helper = await Promise.race([d.call(2), asking.then((a) => assert.fail(words + ': ' + a[0].text))])
    helper.done('ok')
    assert.equal((await asking)[0].ok, true, words)
    d.app.close()
  }
})

test('in a group, a “no” to one bot leaves the other at work', async (t) => {
  const d = await joined(t)
  const ada = d.botId
  const rachel = await d.app.action({ type: 'createBot', name: 'Rachel', order: ['claude'] })
  d.threadId = (await d.app.action({ type: 'createGroup', title: 'Team', botIds: [ada, rachel.botId] })).threadId
  await d.say('@Ada update the sheet')
  const turn = await d.turn(1)
  await d.say('@Rachel no, leave the ads as they are')
  const [first] = await d.use(turn, run('update-sheet'))
  assert.equal(first.ok, true, first.text)
  assert.deepEqual(d.ran, ['update-sheet'])
})

test('a web search reported before the calls ahead of it still holds the send', async (t) => {
  const d = await joined(t)
  await d.say('send the invoice to bob')
  const turn = await d.turn(1)
  await d.say('no wait dont send that')
  turn.hooks.tools.onEvent({ type: 'tool', provider: 'claude', name: 'web_search' })
  await d.use(turn, look)
  await read()
  const [sent] = await d.use(turn, run('send-invoice'))
  assert.equal(sent.ok, false)
  assert.deepEqual(d.ran, [])
  await read()
  assert.equal((await d.use(turn, run('ls')))[0].ok, true)
})

for (const words of ['no wait dont send that', 'wrong client, use Acme'])
  test(`Resume while “${words}” is still being answered waits for it, then reads the answer`, async (t) => {
    // Here the turn does not start again by itself: this is about what Resume does after that.
    const d = await joined(t, { carryOn: 0 })
    const first = await d.say('send the invoice to bob')
    const turn = await d.turn(1)
    const second = await d.say(words)
    await d.use(turn, look)
    turn.fail('transient')
    const own = await d.call(2)
    await d.app.action({ type: 'resume', runId: first.runId })
    await delay(60)
    assert.equal(d.calls.length, 2)
    own.done('Handled it.')
    const again = await d.call(3)
    assert.match(again.prompt, new RegExp('wrote these in this chat, in order\\..*' + words + '.*Handled it\\.'))
    await d.when(second, 'done')
  })

for (const order of ['the “dont” first', 'the first one first'])
  test(`both paused by a restart, resumed with ${order}: never two at once, nothing sent`, async (t) => {
    const folder = mkdtempSync(join(tmpdir(), 'rgos-steer-'))
    t.after(() => rmSync(folder, { recursive: true, force: true }))
    const file = join(folder, 'chat.sqlite')
    const d = await joined(t, { path: file })
    const first = await d.say('send the invoice to bob')
    const turn = await d.turn(1)
    const second = await d.say('no wait dont send that')
    await d.use(turn, look)
    d.app.close()
    const computer = machine()
    const next = desk(t, { path: file, botComputer: computer })
    const runs = order === 'the “dont” first' ? [second, first] : [first, second]
    for (const sent of runs) await next.app.action({ type: 'resume', runId: sent.runId })
    const one = await next.call(1)
    await delay(60)
    assert.equal(next.calls.length, 1)
    const resumedFirst = /Current task: send the invoice/.test(one.prompt) ? one : undefined
    if (resumedFirst) {
      assert.match(resumedFirst.prompt, /no wait dont send that/)
      const [, held] = await d.use(resumedFirst, ['update_owner', { text: 'On it.' }], run('send-invoice'))
      assert.equal(held.ok, false)
    } else {
      one.done('Not sending it.')
      const after = await next.call(2)
      assert.match(after.prompt, /no wait dont send that.*Not sending it\./)
      const [, held] = await d.use(after, ['update_owner', { text: 'On it.' }], run('send-invoice'))
      assert.equal(held.ok, false)
    }
    assert.deepEqual(computer.ran, [])
  })

test('Cancel stops only a message still waiting, never the task that took it', async (t) => {
  const d = await joined(t)
  const first = await d.say('update all 40 listings')
  const turn = await d.turn(1)
  const second = await d.say('also cc bob')
  await d.use(turn, look)
  const answer = await d.app.action({ type: 'stop', runId: second.runId, waitingOnly: true })
  assert.deepEqual([answer.type, answer.message], ['seen', 'Already seen.'])
  assert.equal(turn.hooks.signal.aborted, false)
  assert.equal((await d.look()).status(first), 'working')
  assert.equal((await d.look()).owner(second).steer, 'seen')
  // One not yet taken goes, and only it.
  const third = await d.say('and dan')
  await d.app.action({ type: 'stop', runId: third.runId, waitingOnly: true })
  assert.equal((await d.look()).status(third), 'stopped')
  turn.done()
  await d.when(first, 'done')
  assert.equal((await d.app.action({ type: 'stop', runId: second.runId, waitingOnly: true })).type, 'seen')
})

test('a resumed turn is told every take-back, however many messages followed', async (t) => {
  const d = await joined(t)
  const first = await d.say('send the invoice to bob')
  const turn = await d.turn(1)
  turn.fail('quota')
  await d.when(first, 'paused')
  let n = 1
  for (const words of ['dont send it', ...Array.from({ length: 24 }, (_, i) => 'note ' + (i + 1))]) {
    const sent = await d.say(words)
    ;(await d.call(++n)).done('Ok.')
    await d.when(sent, 'done')
  }
  await d.app.action({ type: 'resume', runId: first.runId })
  const again = await d.call(++n)
  const briefed = again.prompt.split('wrote these in this chat, in order.')[1].split('\n')[0]
  assert.match(briefed, /dont send it/)
  assert.match(briefed, /"note 24"/)
  assert.match(briefed, /"note 5"/)
  assert.doesNotMatch(briefed, /"note 4"/)
})

// Resume, then something happens to the turn that carried his "dont".
for (const [name, end] of [
  ['he stops it', (d, own, second) => d.app.action({ type: 'stop', runId: second.runId })],
  ['it hits a limit', (d, own) => own.fail('quota')],
  ['it fails', (d, own) => own.fail('denied')],
])
  test(`a resumed send still waits when ${name} before answering his “dont”`, async (t) => {
    // Here the turn does not start again by itself: this is about what Resume does after that.
    const d = await joined(t, { carryOn: 0 })
    const first = await d.say('send the invoice to bob')
    const turn = await d.turn(1)
    const second = await d.say('no wait dont send that')
    await d.use(turn, look)
    turn.fail('transient')
    const own = await d.call(2)
    await d.app.action({ type: 'resume', runId: first.runId })
    await end(d, own, second)
    const again = await d.call(3)
    assert.match(again.prompt, /wrote these in this chat, in order\..*no wait dont send that/)
    const [, held] = await d.use(again, ['update_owner', { text: 'On it.' }], run('send-invoice'))
    assert.equal(held.ok, false)
    assert.match(held.text, /no wait dont send that/)
    assert.deepEqual(d.ran, [])
  })

for (const words of ['thats the wrong client', 'hang on', 'no wait']) {
  test(`a teammate about to send waits once for “${words}”`, async (t) => {
    const d = await joined(t)
    await d.app.action({ type: 'createBot', name: 'Rachel', order: ['claude', 'chatgpt'] })
    await d.say('tell Rachel to send the invoice to bob')
    const turn = await d.turn(1)
    const asking = session(t, turn.hooks.tools.mcp)(toRachel)
    const helper = await d.call(2)
    await d.say(words)
    const call = session(t, helper.hooks.tools.mcp)
    const held = await call(run('rachel-send'))
    assert.equal(held.ok, false)
    assert(held.text.includes(words), held.text)
    assert.deepEqual(d.ran, [])
    helper.done('Held.')
    await asking
  })
  test(`“${words}” behind a message that cannot join holds the send`, async (t) => {
    const d = await joined(t)
    await d.say('send the invoice to bob')
    const turn = await d.turn(1)
    await d.say('here is the other one', { model: 'chatgpt' })
    await d.say(words)
    const [sent] = await d.use(turn, run('send-invoice'))
    assert.equal(sent.ok, false)
    assert(sent.text.includes(words), sent.text)
    assert.deepEqual(d.ran, [])
  })
}

test('behind a message that cannot join, an addition holds nothing and anything else holds once', async (t) => {
  for (const [words, held] of [['also cc dan', false], ['its the march one', true]]) {
    const d = await joined(t)
    await d.say('send the invoice to bob')
    const turn = await d.turn(1)
    await d.say('and the other one', { model: 'chatgpt' })
    await d.say(words)
    const [sent] = await d.use(turn, run('send-invoice'))
    assert.equal(sent.ok, !held, words)
    if (held) {
      await read()
      assert.equal((await d.use(turn, run('send-invoice')))[0].ok, true)
    }
    d.app.close()
  }
})

test('earlier web searches hold his message up once at most', async (t) => {
  const d = await joined(t)
  await d.say('research then send')
  const turn = await d.turn(1)
  for (let i = 0; i < 3; i++) turn.hooks.tools.onEvent({ type: 'tool', provider: 'claude', name: 'web_search' })
  await d.say('in euros')
  await d.use(turn, look)
  const answers = []
  for (let i = 0; i < 2; i++) {
    await read()
    answers.push((await d.use(turn, run('send')))[0].ok)
  }
  assert.deepEqual(answers, [false, true])
})

const pausedSend = async (t) => {
  const d = await joined(t)
  const first = await d.say('send the invoice to bob')
  const turn = await d.turn(1)
  turn.fail('quota')
  await d.when(first, 'paused')
  return { d, first }
}
test('a message he cancelled is never handed to a resumed turn', async (t) => {
  const { d, first } = await pausedSend(t)
  const sue = await d.say('send a copy to sue')
  ;(await d.call(2)).fail('quota')
  await d.when(sue, 'paused')
  await d.app.action({ type: 'stop', runId: sue.runId })
  await d.app.action({ type: 'resume', runId: first.runId })
  const again = await d.call(3)
  assert.doesNotMatch(again.prompt.split('Recent messages')[1] ?? '', /wrote these in this chat/)
  assert.doesNotMatch(again.prompt, /wrote these in this chat/)
  const [, sent] = await d.use(again, ['update_owner', { text: 'On it.' }], run('send-invoice'))
  assert.equal(sent.ok, true, sent.text)
  assert.doesNotMatch(sent.text, /sue/)
})

test('a cancelled message still queued behind never reaches the next turn', async (t) => {
  const d = await joined(t)
  const a = await d.say('check the numbers')
  const turn = await d.turn(1)
  await d.say('then write the report', { model: 'chatgpt' })
  const c = await d.say('wire 500 to sue', { model: 'chatgpt' })
  await d.app.action({ type: 'stop', runId: c.runId })
  turn.done()
  await d.when(a, 'done')
  const b = await d.call(2)
  assert.doesNotMatch(b.prompt.split('Current task:')[0].split('wrote these in this chat')[1] ?? '', /wire 500/)
  const [, done] = await d.use(b, ['update_owner', { text: 'On it.' }], run('write'))
  assert.doesNotMatch(done.text, /wire 500/)
})

test('a stopped “dont” is told as a take-back only', async (t) => {
  const { d, first } = await pausedSend(t)
  const no = await d.say('dont send it')
  ;(await d.call(2)).fail('quota')
  await d.when(no, 'paused')
  await d.app.action({ type: 'stop', runId: no.runId })
  await d.app.action({ type: 'resume', runId: first.runId })
  const again = await d.call(3)
  assert.match(again.prompt, /He also said “dont send it”, then stopped that message: treat it as a take-back only\./)
  assert.doesNotMatch(again.prompt, /"he":"dont send it"/)
  const [, held] = await d.use(again, ['update_owner', { text: 'On it.' }], run('send-invoice'))
  assert.equal(held.ok, false)
  assert.match(held.text, /\[From RGOS\] He also said “dont send it”, then stopped that message/)
  assert.deepEqual(d.ran, [])
})

for (const words of ['one sec heres the link', 'dont send it', 'and hol up'])
  test(`“${words}” behind a message on another model holds one step, then the work goes on`, async (t) => {
    const d = await joined(t)
    await d.say('send the invoice to bob')
    const turn = await d.turn(1)
    await d.say('here is the other one', { model: 'chatgpt' })
    await d.say(words)
    const [first] = await d.use(turn, run('send-invoice'))
    assert.equal(first.ok, false)
    assert(first.text.includes(words), first.text)
    assert.match(first.text, /He sent this too, and it runs next/)
    await read()
    assert.equal((await d.use(turn, run('ls')))[0].ok, true)
  })

test('a hold-on behind another model still holds one send when a look carried it first', async (t) => {
  const d = await joined(t)
  await d.say('send the invoice to bob')
  const turn = await d.turn(1)
  await d.say('here is the other one', { model: 'chatgpt' })
  await d.say('and hol up')
  await d.use(turn, look)
  await read()
  assert.equal((await d.use(turn, run('send-invoice')))[0].ok, false)
  assert.deepEqual(d.ran, [])
  await read()
  assert.equal((await d.use(turn, run('ls')))[0].ok, true)
})

for (const code of ['denied', 'failed'])
  test(`a correction whose own reply ${code} still counts when the first turn is resumed`, async (t) => {
    // Here the turn does not start again by itself: this is about what Resume does after that.
    const d = await joined(t, { carryOn: 0 })
    const first = await d.say('send the invoice to bob')
    const turn = await d.turn(1)
    const second = await d.say('send it to alice instead')
    await d.use(turn, look)
    turn.fail('transient')
    ;(await d.call(2)).fail(code)
    await d.when(second, 'error')
    await d.app.action({ type: 'resume', runId: first.runId })
    const again = await d.call(3)
    assert.match(again.prompt, /wrote these in this chat, in order\..*send it to alice instead/)
    const [, held] = await d.use(again, ['update_owner', { text: 'On it.' }], run('send-to-bob'))
    assert.equal(held.ok, false)
    assert.match(held.text, /send it to alice instead/)
    assert.deepEqual(d.ran, [])
  })

// A turn that broke off starts again by itself.
const broke = /This turn broke off partway and is starting again in a new session/
// His message, and the one reply to it, however many tries it took.
const oneEach = (state, sent) => [state.messages.filter((m) => m.runId === sent.runId && !m.botId).length, state.replies(sent).length]
// A first try that changed something and then hit a usage limit, which is never carried.
async function limited(d) {
  const first = await d.say('send the invoice')
  const turn = await d.turn(1)
  assert.equal((await d.use(turn, run('send-invoice')))[0].ok, true)
  turn.fail('quota')
  await d.when(first, 'paused')
  return first
}

test('a turn that broke off after reading starts again by itself, in the same reply', async (t) => {
  const d = await joined(t)
  const first = await d.say('check the team')
  const turn = await d.turn(1)
  await d.use(turn, look)
  turn.fail('failed')
  const again = await d.call(2)
  assert.match(again.prompt, broke)
  assert.equal((await d.look()).status(first), 'working')
  again.done('Done.')
  const state = await d.when(first, 'done')
  assert.deepEqual(oneEach(state, first), [1, 1])
  assert.equal(state.replies(first)[0].text, 'Done.')
})

test('what he sent during a try that broke off is written into the next one, and one reply answers both', async (t) => {
  const d = await joined(t)
  const first = await d.say('check the numbers')
  const turn = await d.turn(1)
  const second = await d.say('march only')
  const [note] = await d.use(turn, look)
  assert.deepEqual(turn.notes(note), [turn.code + ' march only'])
  turn.fail('failed')
  const again = await d.call(2)
  assert.match(again.prompt, /he also sent these messages, in order: \["march only"\]/)
  again.done('March it is.')
  const state = await d.when(first, 'done')
  assert.equal(state.status(second), 'done')
  assert.equal(state.owner(second).steer, 'seen')
  assert.deepEqual(state.replies(second), [])
  assert.deepEqual(state.replies(first).map((m) => m.text), ['March it is.'])
  await delay(30)
  assert.equal(d.calls.length, 2)
})

test('a refusal before any step is not tried again', async (t) => {
  const d = await joined(t)
  const first = await d.say('do the thing')
  const turn = await d.call(1)
  turn.fail('denied')
  const state = await d.when(first, 'error')
  await delay(50)
  assert.equal(d.calls.length, 1)
  assert.equal(state.replies(first)[0].text, 'Request declined. Further attempts stopped.')
})

test('a turn cut off after a step is tried again', async (t) => {
  const d = await joined(t)
  const first = await d.say('check the team')
  const turn = await d.turn(1)
  await d.use(turn, look)
  turn.fail('denied')
  const again = await d.call(2)
  assert.match(again.prompt, broke)
  again.done('Done.')
  await d.when(first, 'done')
})

test('after two more tries a turn that changed something pauses, and Resume finishes the same reply', async (t) => {
  const d = await joined(t)
  const first = await d.say('send the invoice')
  const turn = await d.turn(1)
  assert.equal((await d.use(turn, run('send-invoice')))[0].ok, true)
  turn.fail('failed')
  // The later tries are told the step is done, so they do not make it again.
  ;(await d.call(2)).fail('failed')
  ;(await d.call(3)).fail('failed')
  for (let i = 0; i < 400 && (await d.look()).status(first) === 'working'; i++) await delay(5)
  let state = await d.look()
  assert.equal(state.status(first), 'paused')
  const [reply] = state.replies(first)
  assert.equal(reply.text, 'I got partway and then hit a problem. Choose Resume and I carry on from where I stopped.')
  await delay(50)
  assert.equal(d.calls.length, 3)
  await d.app.action({ type: 'resume', runId: first.runId })
  const resumed = await d.call(4)
  assert.match(resumed.prompt, broke)
  resumed.done('Done.')
  state = await d.when(first, 'done')
  assert.deepEqual(oneEach(state, first), [1, 1])
  assert.equal(state.replies(first)[0].id, reply.id)
  assert.deepEqual(d.ran, ['send-invoice'])
})

test('Stop during the second try ends it, with no third', async (t) => {
  const d = await joined(t)
  const first = await d.say('check the team')
  const turn = await d.turn(1)
  await d.use(turn, look)
  turn.fail('failed')
  const again = await d.call(2)
  await d.app.action({ type: 'stop', runId: first.runId })
  await delay(100)
  assert.equal((await d.look()).status(first), 'stopped')
  assert.equal(again.hooks.signal.aborted, true)
  assert.equal(d.calls.length, 2)
})

test('Stop right as a turn breaks off leaves nothing running', async (t) => {
  const d = await joined(t)
  const first = await d.say('check the team')
  const turn = await d.turn(1)
  await d.use(turn, look)
  turn.fail('failed')
  await d.app.action({ type: 'stop', runId: first.runId })
  await d.when(first, 'stopped')
  const calls = d.calls.length
  await delay(150)
  assert.equal(d.calls.length, calls)
  assert.equal(d.calls.slice(1).every((call) => call.hooks.signal.aborted), true)
  assert.equal((await d.look()).status(first), 'stopped')
})

test('a usage limit after a change is not tried again, and Resume carries on in place', async (t) => {
  const d = await joined(t)
  const first = await limited(d)
  await delay(50)
  assert.equal(d.calls.length, 1)
  const [reply] = (await d.look()).replies(first)
  assert.equal(reply.text, 'Usage limit reached partway through. Choose Resume and I carry on from where I stopped.')
  await d.app.action({ type: 'resume', runId: first.runId })
  const again = await d.call(2)
  assert.match(again.prompt, broke)
  again.done('Done.')
  const state = await d.when(first, 'done')
  assert.deepEqual(oneEach(state, first), [1, 1])
  assert.equal(state.replies(first)[0].id, reply.id)
})

test('his next message takes over a reply that waits paused partway, and once answered that reply offers no Resume', async (t) => {
  const d = await joined(t)
  const first = await limited(d)
  const second = await d.say('what is on today')
  const own = await d.call(2)
  assert.match(own.prompt, /Current task: what is on today/)
  // It is told to finish what the older reply left.
  assert.match(own.prompt, /Your previous turn in this chat broke off before it finished/)
  // Until it has answered, the older reply can still be resumed.
  assert.equal((await d.look()).status(first), 'paused')
  own.done('Nothing, and the invoice is out.')
  const state = await d.when(second, 'done')
  assert.deepEqual(state.replies(second).map((m) => m.text), ['Nothing, and the invoice is out.'])
  assert.equal(state.status(first), 'error')
  assert.equal(state.replies(first)[0].status, 'error')
  assert.equal(state.replies(first)[0].text, 'Usage limit reached partway through. My next reply took it from here.')
  await assert.rejects(d.app.action({ type: 'resume', runId: first.runId }), /not available/)
  assert.equal(d.calls.length, 2)
})

test('Resume is refused while his next message is already carrying the work on, also between its tries', async (t) => {
  const d = await joined(t, { carryWait: () => 150 })
  const first = await limited(d)
  const second = await d.say('finish that')
  const own = await d.turn(2)
  assert.match(own.prompt, /Your previous turn in this chat broke off before it finished/)
  await assert.rejects(d.app.action({ type: 'resume', runId: first.runId }), /already carrying this on/)
  // It broke off and waits a moment to try again: still refused, so the two never both finish it.
  await d.use(own, look)
  own.fail('transient')
  await delay(40)
  assert.equal(d.calls.length, 2)
  await assert.rejects(d.app.action({ type: 'resume', runId: first.runId }), /already carrying this on/)
  const again = await d.call(3)
  assert.match(again.prompt, /Current task: finish that/)
  again.done('Invoice sent.')
  const state = await d.when(second, 'done')
  assert.equal(state.status(first), 'error')
  assert.equal(d.calls.length, 3)
  assert.deepEqual(d.ran.length, 1)
})

test('a next message that fails leaves the paused reply resumable', async (t) => {
  const d = await joined(t, { carryOn: 0 })
  const first = await limited(d)
  const second = await d.say('what is on today')
  ;(await d.call(2)).fail('failed')
  await d.when(second, 'error')
  const state = await d.look()
  assert.equal(state.status(first), 'paused')
  assert.equal(state.replies(first)[0].text, 'Usage limit reached partway through. Choose Resume and I carry on from where I stopped.')
  await d.app.action({ type: 'resume', runId: first.runId })
  const again = await d.call(3)
  assert.match(again.prompt, broke)
  again.done('Invoice sent.')
  await d.when(first, 'done')
})

test('a reply paused before it changed anything stays resumable when he sends something else', async (t) => {
  const d = await joined(t, { carryOn: 0 })
  const first = await d.say('look up the list')
  const turn = await d.turn(1)
  await d.use(turn, look)
  turn.fail('transient')
  await d.when(first, 'paused')
  const second = await d.say('what is on today')
  ;(await d.call(2)).done('Nothing.')
  const state = await d.when(second, 'done')
  assert.equal(state.status(first), 'paused')
  assert.equal(state.replies(first)[0].text, 'Service temporarily unavailable. Resume to retry.')
})

test('quick questions and edits revise a slow generation immediately on the same worker', async (t) => {
  const d = desk(t, { agentSlots: 1 })
  await d.bot()
  const first = await d.say('Prepare a short itinerary')
  const old = await d.call(1)
  const b = await d.say('Also check my calendar for Monday')
  const c = await d.say('What about Tuesday?')
  const busy = await d.look()
  assert.equal(busy.runs.find((r) => r.id === c.runId).queued, undefined)
  assert.equal(busy.replies(b)[0].queued, undefined)
  const other = await d.app.action(create('Bea'))
  const outside = await d.app.action(send(other.threadId, 'Check the notes', randomUUID()))
  const fresh = await d.call(2)
  assert.equal(old.hooks.signal.aborted, true)
  assert.equal(fresh.job.runId, first.runId)
  assert.match(fresh.prompt, /Prepare a short itinerary[\s\S]*Also check my calendar for Monday[\s\S]*What about Tuesday/)
  assert.equal(fresh.prompt.split('What about Tuesday').length, 2)
  fresh.done('Tuesday only.')
  const state = await d.when(first, 'done')
  assert.deepEqual([state.status(b), state.status(c)], ['done', 'done'])
  assert.deepEqual(state.replies(first).map(m => m.text), ['Tuesday only.'])
  assert.equal(state.replies(b).length + state.replies(c).length, 0)
  const next = await d.call(3)
  assert.match(next.prompt, /Current task: Check the notes/)
  assert.doesNotMatch(next.prompt, /Tuesday/)
  next.done()
  await d.when(outside, 'done')
})

test('an update during an in-flight step is returned with that step, without repeating it', async (t) => {
  const d = await joined(t)
  let finish, started
  const running = new Promise((resolve) => { started = resolve })
  let count = 0
  d.computer.run = async () => {
    count++
    started()
    await new Promise((resolve) => { finish = resolve })
    return { code: 0, stdout: 'ran', stderr: '' }
  }
  const first = await d.say('Prepare a report')
  const turn = await d.turn(1)
  const operation = d.use(turn, run('generate'))
  await running
  const second = await d.say('Keep the summary under 50 words')
  await delay(320)
  assert.equal(turn.hooks.signal.aborted, false)
  finish()
  const [receipt] = await operation
  assert.match(receipt.text, /Keep the summary under 50 words/)
  turn.done('Short report.')
  const state = await d.when(first, 'done')
  assert.equal(state.status(second), 'done')
  assert.equal(count, 1)
  assert.equal(d.calls.length, 1)
})

test('when work already happened, a late update revises the unsent answer with receipts', async (t) => {
  const d = await joined(t)
  const first = await d.say('Generate the report')
  const turn = await d.turn(1)
  await d.use(turn, run('generate-report'))
  const second = await d.say('Use the short version')
  await delay(300)
  assert.equal(d.calls.length, 1)
  turn.done('Long version')
  const revised = await d.call(2)
  assert.equal(revised.job.runId, first.runId)
  assert.match(revised.prompt, /Long version[\s\S]*Use the short version/)
  assert.match(revised.prompt, /never repeat a dispatched action/)
  revised.done('Short version')
  const state = await d.when(first, 'done')
  assert.equal(state.status(second), 'done')
  assert.deepEqual(state.replies(first).map(m => m.text), ['Short version'])
  assert.deepEqual(d.ran, ['generate-report'])
})

test('a decline delivered during a tool call also reaches a fallback provider once', async (t) => {
  const d = await joined(t)
  const card = await waitingApproval(d)
  await d.say('Plan next week')
  const turn = await d.turn(2)
  await d.app.action({ type: 'dismissRequest', messageId: card.id })
  const [first] = await d.use(turn, look)
  assert.match(first.text, /owner declined this request: "Pay the invoice"/)
  turn.hooks.onStart('chatgpt')
  const [again, quiet] = await d.use(turn, look, look)
  assert.match(again.text, /owner declined this request: "Pay the invoice"/)
  assert.doesNotMatch(quiet.text, /owner declined this request/)
  turn.done('Plan ready.')
})

test('an older decline reaches the active turn and the next briefing without granting a tool', async (t) => {
  const d = await joined(t)
  const card = await waitingApproval(d)
  const current = await d.say('Draft the product announcement')
  const turn = await d.call(2)
  await d.app.action({ type: 'dismissRequest', messageId: card.id })
  await assert.rejects(d.app.action({ type: 'approveRequest', messageId: card.id }), /already handled/)
  const revised = await d.call(3)
  assert.equal(turn.hooks.signal.aborted, true)
  assert.equal(revised.job.id, turn.job.id)
  assert.match(revised.prompt, /owner declined this request: "Pay the invoice"/)
  assert.doesNotMatch(revised.prompt, /owner approved this request of yours/)
  revised.done('Draft ready.')
  const state = await d.when(current, 'done')
  assert.equal(state.messages.find(m => m.id === card.id).approval.status, 'dismissed')
  assert.equal(state.runs.length, 2)
  await d.say('What did I decline?')
  const next = await d.call(4)
  assert.match(next.prompt, /owner declined this request: "Pay the invoice"/)
  assert.deepEqual(d.ran, [])
  next.done('The invoice.')
})

test('an old approval is picked up independently while the current chat continues', async (t) => {
  const d = await joined(t, { agentSlots: 2 })
  const card = await waitingApproval(d)
  const current = await d.say('Draft the product announcement')
  const turn = await d.turn(2)
  await d.app.action({ type: 'approveRequest', messageId: card.id })
  const grant = await d.call(3)
  assert.notEqual(grant.job.id, turn.job.id)
  assert.match(grant.prompt, /owner approved this request of yours: "Pay the invoice/)
  assert.doesNotMatch(turn.prompt, /owner approved this request of yours/)
  const more = await d.say('Make the headline short')
  assert.deepEqual(grant.steer.waiting(grant.job), [])
  const [update] = await d.use(turn, look)
  assert.match(update.text, /Make the headline short/)
  assert.doesNotMatch(update.text, /Approved\./)
  turn.done('Draft ready.')
  grant.done('Invoice reviewed.')
  const state = await d.when(current, 'done')
  assert.equal(state.status(more), 'done')
  assert.equal(d.calls.length, 3)
})

test('a non-cooperative provider cannot publish an obsolete reply or block an update', async (t) => {
  const calls = []
  const d = desk(t, {
    runWithFallback: ([provider], prompt, hooks) => new Promise((resolve) => {
      hooks.onStart(provider)
      calls.push({ prompt, done: (text) => resolve(reply(text, provider)) })
    }),
  })
  await d.bot()
  const root = await d.say('Write a letter')
  for (let i = 0; i < 400 && !calls.length; i++) await delay(5)
  const edit = await d.say('Only two sentences')
  for (let i = 0; i < 400 && calls.length < 2; i++) await delay(5)
  assert.equal(calls.length, 2)
  assert.match(calls[1].prompt, /Only two sentences/)
  calls[1].done('Short. Done.')
  await d.when(root, 'done')
  calls[0].done('Stale')
  await delay(10)
  const final = await d.look()
  assert.equal(final.status(edit), 'done')
  assert.deepEqual(final.replies(root).map((m) => m.text), ['Short. Done.'])
})
