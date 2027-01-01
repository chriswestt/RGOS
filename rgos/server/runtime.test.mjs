import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as delay } from 'node:timers/promises'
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
