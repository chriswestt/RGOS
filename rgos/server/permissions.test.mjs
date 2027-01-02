import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'
import { PROVIDERS, runWithFallback } from './providers.mjs'

const assign = (bot, model, task = 'Review the draft') =>
  JSON.stringify({ text: 'Checking', handoffs: [{ botId: bot.botId, model, task }] })
const quota = () => {
  throw Object.assign(Error(), { code: 'quota' })
}

// Real scheduling and fallback, synthetic provider responses. Make assertions
// outside the runner because the runtime intentionally catches worker errors.
function fixture(t, respond, path = ':memory:') {
  const calls = []
  const app = createRuntime({
    path,
    memoryOptions: { env: {} },
    availability: async () => ({}),
    runWithFallback(order, prompt, options) {
      const attempts = []
      const index = calls.push({ order, prompt, attempts }) - 1
      return runWithFallback(order, prompt, {
        ...options,
        run: async (provider) => {
          attempts.push(provider)
          return respond(index, provider) ?? 'Finished'
        },
      })
    },
  })
  t.after(() => app.close())
  let id = 0
  async function dispatch(action) {
    await app.action(action)
    // All mock responses and their follow-ups settle in the microtask queue.
    await setImmediate()
    const state = await app.snapshot()
    assert.notEqual(state.runs.at(-1).status, 'working')
    return state
  }
  return {
    app,
    calls,
    bot: (name, order) => app.action({ type: 'createBot', name, order }),
    change: (bot, name, order) => app.action({ type: 'updateBot', botId: bot.botId, name, order }),
    send: (thread, text = 'Tell Helper to check this', botId) =>
      dispatch({ type: 'send', requestId: String(++id), threadId: thread.threadId, text, botId }),
    resume: (runId) => dispatch({ type: 'resume', runId }),
  }
}

const sets = Array.from({ length: (1 << PROVIDERS.length) - 1 }, (_, i) =>
  PROVIDERS.filter((_, bit) => (i + 1) & (1 << bit)),
)
const blocked = /review incomplete.*unavailable bot or model/i

test('a helper works with its own models for every pair of provider sets, and the lead reviews with its own', async (t) => {
  for (const origin of sets) {
    for (const target of sets) {
      const recipient = [...target].reverse()
      const scope = origin.join(',') + ' -> ' + recipient.join(',')
      const f = fixture(t, (step) => (step === 0 ? assign(helper) : 'Done'))
      const lead = await f.bot('Lead', origin)
      const helper = await f.bot('Helper', recipient)
      const state = await f.send(lead)
      f.app.close()
      assert.deepEqual(
        f.calls.map((call) => call.order),
        [origin, recipient, origin],
        scope,
      )
      assert.equal(state.runs[0].status, 'done', scope)
    }
  }
})

test('a review that names a model the helper does not have is flagged', async (t) => {
  for (const [target, model, calls] of [
    [['grok'], 'grok', 3],
    [['claude', 'grok'], 'grok', 3],
    [['claude'], 'grok', 1],
  ]) {
    const f = fixture(t, (step) => (step === 0 ? assign(helper, model) : 'Done'))
    const lead = await f.bot('Lead', ['claude'])
    const helper = await f.bot('Helper', target)
    const state = await f.send(lead)
    assert.equal(f.calls.length, calls)
    if (calls === 1) assert.match(state.messages.at(-1).text, blocked)
    else assert.deepEqual(f.calls[1].attempts, ['grok'])
  }
})

test('nested handoffs use each bot’s own models and preserve requested-first fallback', async (t) => {
  const f = fixture(t, (step, provider) => {
    if (step === 0) return assign(helper)
    // A helper cannot pass work to a teammate, only to another of its own models.
    if (step === 1) return assign(helper, 'chatgpt')
    if (step === 2 && provider === 'chatgpt') quota()
    return 'Reviewed'
  })
  const lead = await f.bot('Lead', ['claude', 'gemini', 'chatgpt'])
  const helper = await f.bot('Helper', ['grok', 'gemini', 'chatgpt'])
  const state = await f.send(lead)
  assert.deepEqual(
    f.calls.map((call) => call.attempts),
    [['claude'], ['grok'], ['chatgpt', 'grok'], ['grok'], ['claude']],
  )
  assert.equal(state.runs[0].status, 'done')
})

test('revoking a helper’s provider during its attempt prevents a retry there', async (t) => {
  const f = fixture(t, async (step, provider) => {
    if (step === 0) return assign(helper)
    if (step === 1 && provider === 'claude') {
      await f.change(helper, 'Helper', ['claude'])
      quota()
    }
    return 'Done'
  })
  const lead = await f.bot('Lead', ['claude', 'gemini'])
  const helper = await f.bot('Helper', ['claude', 'gemini'])
  const state = await f.send(lead)
  assert.deepEqual(
    f.calls.flatMap((c) => c.attempts),
    ['claude', 'claude'],
  )
  assert.equal(state.runs[0].status, 'paused')
})

test('after a restart, Resume uses the models the bot has now, including one enabled later', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-permissions-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'chat.sqlite')
  const respond = (_step, provider) => (provider === 'claude' ? quota() : 'Finished on ' + provider)
  const first = fixture(t, respond, path)
  const lead = await first.bot('Lead', ['claude'])
  const {
    runs: [run],
  } = await first.send(lead)
  assert.equal(run.status, 'paused')
  first.app.close()

  const next = fixture(t, respond, path)
  const paused = await next.resume(run.id)
  assert.equal(paused.runs[0].status, 'paused')
  await next.change(lead, 'Lead', ['claude', 'chatgpt'])
  const done = await next.resume(run.id)
  assert.equal(done.runs[0].status, 'done')
  assert.match(done.messages.at(-1).text, /Finished on chatgpt/)
  assert.deepEqual(
    next.calls.map((call) => call.attempts),
    [['claude'], ['claude', 'chatgpt']],
  )
  // A removed model is not used again, even for a request that started on it.
  await next.change(lead, 'Lead', ['gemini'])
  await next.app.action({ type: 'send', requestId: 'later', threadId: lead.threadId, text: 'Next' })
  await setImmediate()
  assert.deepEqual(next.calls.at(-1).attempts, ['gemini'])
})

test('one Resume finishes a paused helper and its waiting lead on the models each bot has now', async (t) => {
  let held = true
  const f = fixture(t, (step, provider) => {
    if (step === 0) return assign(helper)
    if (held && provider === 'claude') quota()
    return 'Finished on ' + provider
  })
  const lead = await f.bot('Lead', ['claude'])
  const helper = await f.bot('Helper', ['claude'])
  const {
    runs: [run],
  } = await f.send(lead)
  assert.equal(run.status, 'paused')
  held = false
  await f.change(lead, 'Lead', ['gemini'])
  const done = await f.resume(run.id)
  assert.equal(done.runs[0].status, 'done')
  assert.deepEqual(
    f.calls.slice(2).map((call) => call.attempts),
    [['claude'], ['gemini']],
  )
})

test('separate owner-addressed roots in one group keep independent provider choices', async (t) => {
  const f = fixture(t, () => 'Acknowledged')
  const a = await f.bot('A', ['claude'])
  const b = await f.bot('B', ['grok'])
  const group = await f.app.action({ type: 'createGroup', title: 'Team', botIds: [a.botId, b.botId] })
  await f.send(group, '@everyone report')
  assert.deepEqual(
    f.calls.map((call) => call.order),
    [['claude'], ['grok']],
  )
})

test('reviewers with no model in common work independently and the lead merges their results', async (t) => {
  const f = fixture(t, (step, provider) =>
    step === 0
      ? JSON.stringify({
          text: 'Checking',
          handoffs: [
            { botId: a.botId, task: 'Review A' },
            { botId: b.botId, task: 'Review B' },
          ],
        })
      : 'Review by ' + provider,
  )
  const lead = await f.bot('Lead', ['claude', 'grok'])
  const a = await f.bot('A', ['claude'])
  const b = await f.bot('B', ['grok'])
  const state = await f.send(lead, 'Tell A and B to check this')
  assert.deepEqual(
    f.calls.flatMap((call) => call.attempts),
    ['claude', 'claude', 'grok', 'claude'],
  )
  assert.match(f.calls.at(-1).prompt, /Review by claude/)
  assert.match(f.calls.at(-1).prompt, /Review by grok/)
  assert.equal(state.runs[0].status, 'done')
  assert.equal(state.messages.at(-1).threadId, lead.threadId)
})

test('changing a bot’s models keeps its earlier chat history, and an excluded exchange stays out', async (t) => {
  const f = fixture(t, (step) => (step === 0 ? 'reply-marker' : 'Done'))
  const lead = await f.bot('Lead', ['claude'])
  const first = await f.send(lead, 'Aster budget owner-marker')
  await f.change(lead, 'Lead', ['grok'])
  await f.send(lead, 'Aster budget?')
  assert.deepEqual(f.calls.at(-1).attempts, ['grok'])
  assert.match(f.calls.at(-1).prompt, /owner-marker/)
  assert.match(f.calls.at(-1).prompt, /reply-marker/)
  await f.app.action({ type: 'setRecall', runId: first.runs[0].id, excluded: true })
  await f.send(lead, 'Aster budget?')
  assert.doesNotMatch(f.calls.at(-1).prompt, /owner-marker|reply-marker/)
})

test('group members with different models read the same group history and earlier owner recall', async (t) => {
  const f = fixture(t, (step) => {
    if (step === 0) return assign(helper, undefined, 'Check handoff-marker')
    if (step === 1) return 'result-marker'
    return 'Done'
  })
  const lead = await f.bot('Lead', ['claude'])
  const helper = await f.bot('Helper', ['claude', 'gemini'])
  const third = await f.bot('Third', ['grok'])
  const group = await f.app.action({
    type: 'createGroup',
    title: 'Team',
    botIds: [lead.botId, helper.botId, third.botId],
  })
  // The lead can hand off an unaddressed assignment. A fixed recipient
  // would deliberately confine this request to just that member.
  const first = await f.send(group, 'Tell Helper to check. Aster budget owner-marker')
  assert.equal(first.messages.find(m => m.botId)?.botId, lead.botId)
  await f.send(group, 'Aster budget?', third.botId)
  assert.deepEqual(f.calls.at(-1).attempts, ['grok'])
  for (const marker of [/owner-marker/, /handoff-marker/, /result-marker/])
    assert.match(f.calls.at(-1).prompt, marker)
  for (let i = 0; i < 101; i++) await f.send(group, 'Unrelated ' + i, lead.botId)
  await f.send(group, 'Aster budget?', third.botId)
  assert.match(f.calls.at(-1).prompt, /Earlier same-chat owner messages: .*owner-marker/)
  await f.app.action({ type: 'setRecall', runId: first.runs[0].id, excluded: true })
  await f.send(group, 'Aster budget?', third.botId)
  assert.doesNotMatch(f.calls.at(-1).prompt, /owner-marker|handoff-marker|result-marker/)
})
