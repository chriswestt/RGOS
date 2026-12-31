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
    send: (thread, text = 'Draft', botId) =>
      dispatch({ type: 'send', requestId: String(++id), threadId: thread.threadId, text, botId }),
    resume: (runId) => dispatch({ type: 'resume', runId }),
  }
}

const sets = Array.from({ length: (1 << PROVIDERS.length) - 1 }, (_, i) =>
  PROVIDERS.filter((_, bit) => (i + 1) & (1 << bit)),
)
const blocked = /review incomplete.*shared model permissions/i

test('all provider set pairs enforce the overlap in recipient order and protect the return review', async (t) => {
  for (const origin of sets) {
    for (const target of sets) {
      const recipient = [...target].reverse()
      const scope = origin.join(',') + ' -> ' + recipient.join(',')
      const f = fixture(t, (step) => (step === 0 ? assign(helper) : 'Done'))
      const lead = await f.bot('Lead', origin)
      const helper = await f.bot('Helper', recipient)
      const state = await f.send(lead)
      f.app.close()
      const overlap = recipient.filter((model) => origin.includes(model))
      assert.deepEqual(f.calls[0].order, origin, scope)
      if (!overlap.length) {
        assert.equal(f.calls.length, 1, scope)
        assert.match(state.messages.at(-1).text, blocked, scope)
        continue
      }
      assert.deepEqual(f.calls[1]?.order, overlap, scope)
      assert.deepEqual(
        f.calls[2]?.order,
        origin.filter((model) => recipient.includes(model)),
        scope,
      )
      assert.equal(state.runs[0].status, 'done', scope)
    }
  }
})

test('an explicit forbidden review is flagged even when a different model would be shared', async (t) => {
  for (const target of [['grok'], ['claude', 'grok']]) {
    const f = fixture(t, (step) => (step === 0 ? assign(helper, 'grok') : 'Done'))
    const lead = await f.bot('Lead', ['claude'])
    const helper = await f.bot('Helper', target)
    const state = await f.send(lead)
    assert.equal(f.calls.length, 1)
    assert.match(state.messages.at(-1).text, blocked)
  }
})

test('nested handoffs inherit every ancestor restriction and preserve requested-first fallback', async (t) => {
  const f = fixture(t, (step, provider) => {
    if (step === 0) return assign(helper)
    if (step === 1) return assign(reviewer, 'chatgpt')
    if (step === 2 && provider === 'chatgpt') quota()
    return 'Reviewed'
  })
  const lead = await f.bot('Lead', ['claude', 'gemini', 'chatgpt'])
  const helper = await f.bot('Helper', ['grok', 'gemini', 'chatgpt'])
  const reviewer = await f.bot('Reviewer', ['grok', 'claude', 'gemini', 'chatgpt'])
  const state = await f.send(lead)
  assert.deepEqual(
    f.calls.map((call) => call.attempts),
    [['claude'], ['gemini'], ['chatgpt', 'gemini'], ['gemini'], ['gemini']],
  )
  assert.equal(state.runs[0].status, 'done')
})

test('revoking a provider during a helper attempt prevents a retry there', async (t) => {
  const f = fixture(t, async (step, provider) => {
    if (step === 0) return assign(helper)
    if (step === 1 && provider === 'claude') {
      await f.change(lead, 'Lead', ['claude'])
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

test('restart and resume enforce original permissions as well as current revocations', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-permissions-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'chat.sqlite')
  const first = fixture(t, (step) => (step === 0 ? assign(helper, 'claude') : quota()), path)
  const lead = await first.bot('Lead', ['claude'])
  const helper = await first.bot('Helper', ['claude', 'gemini'])
  const {
    runs: [run],
  } = await first.send(lead)
  assert.equal(run.status, 'paused')
  first.app.close()

  const next = fixture(t, () => 'Finished', path)
  await next.change(lead, 'Lead', ['gemini'])
  const paused = await next.resume(run.id)
  assert.equal(paused.runs[0].status, 'paused')
  assert.equal(next.calls.length, 0)
  await next.change(lead, 'Lead', ['gemini', 'claude'])
  const done = await next.resume(run.id)
  assert.equal(done.runs[0].status, 'done')
  assert.deepEqual(
    next.calls.map((call) => call.order),
    [['claude'], ['claude']],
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

test('disjoint reviewers can work independently but their private results cannot be merged', async (t) => {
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
  const state = await f.send(lead)
  assert.deepEqual(
    f.calls.flatMap((call) => call.attempts),
    ['claude', 'claude', 'grok'],
  )
  assert.ok(['error', 'paused'].includes(state.runs[0].status))
  assert.equal(state.messages.at(-1).threadId, lead.threadId)
})

test('adding a new provider to a direct chat does not release earlier restricted messages', async (t) => {
  const f = fixture(t, (step) => (step === 0 ? 'reply-marker' : 'Done'))
  const lead = await f.bot('Lead', ['claude'])
  await f.send(lead, 'Aster budget owner-marker')
  await f.change(lead, 'Lead', ['grok'])
  await f.send(lead, 'Aster budget?')
  assert.deepEqual(f.calls.at(-1).attempts, ['grok'])
  assert.doesNotMatch(f.calls.at(-1).prompt, /owner-marker|reply-marker/)
})

test('recent group history and earlier owner recall exclude another provider’s restricted work', async (t) => {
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
  await f.send(group, 'Aster budget owner-marker', lead.botId)
  await f.send(group, 'Aster budget?', third.botId)
  assert.doesNotMatch(f.calls.at(-1).prompt, /owner-marker|handoff-marker|result-marker/)
  await f.send(group, 'Aster budget?', lead.botId)
  assert.match(f.calls.at(-1).prompt, /handoff-marker/)
  for (let i = 0; i < 16; i++) await f.send(group, 'Unrelated ' + i, lead.botId)
  await f.send(group, 'Aster budget?', lead.botId)
  assert.match(f.calls.at(-1).prompt, /Earlier same-chat owner messages: .*owner-marker/)
  await f.send(group, 'Aster budget?', third.botId)
  assert.doesNotMatch(f.calls.at(-1).prompt, /owner-marker|handoff-marker|result-marker/)
})
