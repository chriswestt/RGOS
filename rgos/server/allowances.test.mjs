import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as flush } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'
import { PROVIDERS, runWithFallback } from './providers.mjs'

const models = ['claude', 'chatgpt']
const fail = (code) => {
  throw Object.assign(Error('private upstream diagnostic'), { code })
}

// Real scheduling, permission checks, fallback and SQLite persistence.
// No native client, sign-in probe or provider API runs in these tests.
function fixture(t, respond) {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-allowances-'))
  const cache = Object.fromEntries(PROVIDERS.map((id) => [id, { ready: true, reason: 'Signed in' }]))
  const calls = []
  const events = []
  let app
  function restart() {
    app?.close()
    app = createRuntime({
      path: join(dir, 'chat.sqlite'),
      memoryOptions: { env: {} },
      availability: async () => cache,
      onChange: (event) => events.push(event),
      runWithFallback: (order, prompt, hooks) =>
        runWithFallback(order, prompt, {
          ...hooks,
          run: async (id, text, options) => {
            calls.push(id)
            return respond(id, text, options)
          },
        }),
    })
  }
  restart()
  t.after(() => {
    app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  async function action(payload) {
    const result = await app.action(payload)
    await flush()
    return result
  }
  return {
    get app() {
      return app
    },
    cache,
    calls,
    events,
    restart,
    bot: (name, order = models) => action({ type: 'createBot', name, order }),
    send: ({ threadId }, text = 'Draft a note', options) =>
      action({ type: 'send', requestId: randomUUID(), threadId, text, ...options }),
    resume: ({ runId }) => action({ type: 'resume', runId }),
    stop: ({ runId }) => action({ type: 'stop', runId }),
    task: ({ runId }) => app.taskDetails(runId),
    provider: async (id = 'claude') => (await app.snapshot()).providers[id],
    messages: async ({ runId }) => (await app.snapshot()).messages.filter((m) => m.runId === runId),
  }
}

test('exhaustion persists across bots and restart even after fallback, until explicit release', async (t) => {
  let limited = true
  const f = fixture(t, (id) => (limited && id === 'claude' ? fail('quota') : 'Ready'))
  const ada = await f.bot('Ada')
  const bob = await f.bot('Bob')
  const first = await f.send(ada)
  assert.equal(f.task(first).status, 'done')
  const before = await f.provider()
  assert.equal(before.ready, true)
  assert.equal(before.lastAttempt.outcome, 'quota')
  assert.deepEqual(Object.keys(before.quotaHold), ['since'])
  assert.ok(Number.isSafeInteger(before.quotaHold.since))
  assert.equal(f.cache.claude.quotaHold, undefined)
  assert.equal((await f.provider('chatgpt')).quotaHold, undefined)
  f.restart()
  limited = false
  assert.deepEqual(await f.provider(), before)
  const second = await f.send(bob, 'Second', { model: 'claude' })
  assert.deepEqual(f.calls, ['claude', 'chatgpt', 'chatgpt'])
  const attempts = f.task(second).stages[0].attempts
  assert.deepEqual(
    attempts.map((a) => [a.requested, a.provider, a.outcome]),
    [['claude', 'chatgpt', 'ok']],
  )
  assert.match((await f.messages(second))[1].text, /Claude unavailable\. ChatGPT answered instead\./)
  assert.doesNotMatch(JSON.stringify(await f.app.snapshot()), /private upstream diagnostic/)
  const invalid = (id, since) => assert.throws(() => f.app.releaseAllowance(id, since), { status: 400 })
  invalid('unknown', before.quotaHold.since)
  invalid('chatgpt', before.quotaHold.since)
  invalid('claude', String(before.quotaHold.since))
  invalid('claude', before.quotaHold.since + 1)
  assert.deepEqual((await f.provider()).quotaHold, before.quotaHold)
  f.app.releaseAllowance('claude', before.quotaHold.since)
  assert.deepEqual(f.events.at(-1), { type: 'allowance', provider: 'claude' })
  assert.equal(f.calls.length, 3)
  invalid('claude', before.quotaHold.since)
  f.restart()
  assert.equal((await f.provider()).quotaHold, undefined)
  await f.send(ada)
  assert.equal(f.calls.at(-1), 'claude')
})

test('all held pauses without attempts, and resuming one job leaves all others paused', async (t) => {
  let failure = 'quota'
  const f = fixture(t, () => (failure ? fail(failure) : 'Recovered'))
  const a = await f.bot('A')
  const first = await f.send(a)
  const second = await f.send(a)
  assert.deepEqual(f.calls, models)
  assert.equal(f.task(first).status, 'paused')
  assert.equal(f.task(second).status, 'paused')
  assert.deepEqual(f.task(second).stages[0].attempts, [])
  assert.match((await f.messages(second))[1].text, /earlier task.*Resume/)
  const hold = (await f.provider()).quotaHold
  f.restart()
  failure = 'rate'
  await f.resume(second)
  assert.deepEqual(f.calls, [...models, ...models])
  assert.deepEqual((await f.provider()).quotaHold, hold)
  failure = ''
  await f.resume(second)
  assert.equal(f.task(second).status, 'done')
  assert.equal(f.task(first).status, 'paused')
  assert.equal((await f.provider()).quotaHold, undefined)
  assert.ok((await f.provider('chatgpt')).quotaHold)
  assert.deepEqual(f.calls, [...models, ...models, 'claude'])
})

test('a comparison skips the held branch and never substitutes another provider or writer', async (t) => {
  let limited = true
  const f = fixture(t, (id) => (limited && id === 'claude' ? fail('quota') : 'Ready'))
  const a = await f.bot('A', [...models, 'grok'])
  await f.send(a)
  const comparison = await f.send(a, 'Compare', {
    type: 'compare',
    comparison: { models, writer: 'claude' },
  })
  assert.deepEqual(f.calls, [...models, 'chatgpt'])
  assert.deepEqual(
    f.task(comparison).stages.map((s) => s.state),
    ['paused', 'done'],
  )
  limited = false
  await f.resume(comparison)
  assert.equal(f.task(comparison).status, 'done')
  assert.deepEqual(f.calls, [...models, 'chatgpt', 'claude', 'claude'])
  assert.equal((await f.provider()).quotaHold, undefined)
})

test('a newer quota survives an older success and a stale release, even on simultaneous retries', async (t) => {
  const slow = Promise.withResolvers()
  let retry = false
  const f = fixture(t, (_, prompt) => {
    if (retry && prompt.endsWith('Slow')) return slow.promise
    fail('quota')
  })
  const a = await f.bot('A', ['claude'])
  const b = await f.bot('B', ['claude'])
  const first = await f.send(a, 'Slow')
  const second = await f.send(b, 'Second')
  const before = (await f.provider()).quotaHold.since
  retry = true
  await f.resume(first)
  await f.resume(second)
  slow.resolve('Old success')
  await flush()
  assert.equal(f.task(first).status, 'done')
  assert.equal(f.task(second).status, 'paused')
  assert.ok((await f.provider()).quotaHold.since > before)
  assert.throws(() => f.app.releaseAllowance('claude', before), { status: 400 })
  const third = await f.send(a)
  assert.equal(f.task(third).status, 'paused')
  assert.equal(f.calls.length, 3)
})

test('the retry applies to the paused sequence step only, even when the same job runs another step', async (t) => {
  let step = 0
  const f = fixture(t, (id) => {
    if (!step++)
      return JSON.stringify({
        text: 'First',
        steps: [
          { model: 'claude', task: 'Middle' },
          { model: 'claude', task: 'Last' },
        ],
      })
    if (id === 'claude') fail('quota')
    if (step === 3) fail('unavailable')
    return 'Contribution'
  })
  const a = await f.bot('A')
  const r = await f.send(a)
  assert.equal(f.task(r).status, 'paused')
  await f.resume(r)
  assert.equal(f.task(r).status, 'done')
  assert.deepEqual(f.calls, ['claude', 'claude', 'chatgpt', 'claude', 'chatgpt', 'chatgpt'])
  assert.ok((await f.provider()).quotaHold)
})

test('Studio and avatar routes share the hold, with no retry until release or explicit chat Resume', async (t) => {
  let limited = true
  const f = fixture(t, (id) => (id === 'claude' && limited ? fail('quota') : 'Ready'))
  const ada = await f.bot('Ada', ['claude'])
  const run = f.app.runEditor
  const options = { permitted: () => true, signal: new AbortController().signal }
  const result = await run(models, 'Studio timings', options)
  assert.equal(result.provider, 'chatgpt')
  const task = await f.send(ada)
  assert.equal(f.task(task).status, 'paused')
  await assert.rejects(run(['claude'], 'Avatar', options), { code: 'quota' })
  assert.deepEqual(f.calls, models)
  limited = false
  await f.resume(task)
  assert.equal(f.task(task).status, 'done')
  assert.equal((await run(['claude'], 'Avatar', options)).provider, 'claude')
})

test('the next fallback is rechecked after another bot hits quota', async (t) => {
  const gate = Promise.withResolvers()
  const f = fixture(t, (id) => {
    if (id === 'claude') return gate.promise
    if (id === 'chatgpt') fail('quota')
    return 'Ready'
  })
  const a = await f.bot('A', [...models, 'grok'])
  const b = await f.bot('B', ['chatgpt'])
  const r = await f.send(a)
  assert.equal(f.task(r).status, 'working')
  await f.send(b)
  gate.reject(Object.assign(Error(), { code: 'unavailable' }))
  await flush()
  assert.equal(f.task(r).status, 'done')
  assert.deepEqual(f.calls, ['claude', 'chatgpt', 'grok'])
  assert.deepEqual(
    f.task(r).stages[0].attempts.map((a) => a.provider),
    ['claude', 'grok'],
  )
})

test('a queued Resume cannot override a newer hold while waiting for an earlier message', async (t) => {
  const gate = Promise.withResolvers()
  const others = Promise.withResolvers()
  const f = fixture(t, (id, prompt) => {
    if (prompt.endsWith('Wait')) return gate.promise
    if (id === 'chatgpt') return others.promise
    fail('quota')
  })
  const a = await f.bot('A', ['claude'])
  const b = await f.bot('B', ['claude'])
  const first = await f.send(a, 'Wait')
  const paused = await f.send(b)
  const before = (await f.provider()).quotaHold.since
  // Fill the remaining worker slots before the owner presses Resume.
  for (const name of ['C', 'D', 'E']) await f.send(await f.bot(name, ['chatgpt']))
  await f.resume(paused)
  assert.equal(f.task(paused).stages[0].state, 'queued')
  gate.reject(Object.assign(Error(), { code: 'quota' }))
  await flush()
  assert.equal(f.task(first).status, 'paused')
  assert.equal(f.task(paused).status, 'paused')
  assert.equal(f.task(paused).stages[0].attempts.length, 1)
  assert.equal(f.calls.filter((id) => id === 'claude').length, 2)
  assert.ok((await f.provider()).quotaHold.since > before)
  others.resolve('Ready')
  await flush()
})

test('account changes prevent stale hold changes or publication of a previous account response', async (t) => {
  const slow = Promise.withResolvers()
  const stale = Promise.withResolvers()
  const f = fixture(t, (_, text) => {
    if (text.endsWith('Old account')) return slow.promise
    if (text.endsWith('Old quota')) return stale.promise
    fail('quota')
  })
  const a = await f.bot('A', ['claude'])
  const b = await f.bot('B', ['claude'])
  const c = await f.bot('C', ['claude'])
  const result = await f.send(a, 'Old account')
  const pending = await f.send(b, 'Old quota')
  const existing = await f.send(c)
  const old = (await f.provider()).quotaHold
  f.app.subscriptionChanged('claude')
  assert.equal((await f.provider()).quotaHold, undefined)
  assert.equal(f.events.at(-1).provider, 'claude')
  assert.equal(f.task(existing).status, 'paused')
  stale.reject(Object.assign(Error(), { code: 'quota' }))
  await flush()
  assert.equal(f.task(pending).status, 'paused')
  assert.equal((await f.provider()).quotaHold, undefined)
  await f.send(c)
  const current = (await f.provider()).quotaHold
  assert.ok(current.since > old.since)
  slow.resolve('Old account response')
  await flush()
  assert.equal(f.task(result).status, 'paused')
  assert.doesNotMatch(JSON.stringify(await f.messages(result)), /Old account response/)
  assert.deepEqual((await f.provider()).quotaHold, current)
})

test('Stop cancels a retry without opening the route for other work', async (t) => {
  const gate = Promise.withResolvers()
  let retry = false
  const f = fixture(t, () => (retry ? gate.promise : fail('quota')))
  const a = await f.bot('A', ['claude'])
  const task = await f.send(a)
  const hold = (await f.provider()).quotaHold
  retry = true
  await f.resume(task)
  await f.stop(task)
  gate.resolve('Late response')
  await flush()
  assert.equal(f.task(task).status, 'stopped')
  assert.deepEqual((await f.provider()).quotaHold, hold)
  assert.equal(f.task(await f.send(a)).status, 'paused')
  assert.equal(f.calls.length, 2)
})

test('Resume uses the bot’s current models and never probes a held model that was removed', async (t) => {
  let limited = true
  const f = fixture(t, () => (limited ? fail('quota') : 'Ready'))
  const a = await f.bot('A', ['claude'])
  const task = await f.send(a)
  const change = (order) => f.app.action({ type: 'updateBot', botId: a.botId, name: 'A', order })
  limited = false
  // The model enabled since finishes the request. The removed one keeps its
  // hold because nothing was sent to it.
  await change(['chatgpt'])
  await f.resume(task)
  assert.equal(f.task(task).status, 'done')
  assert.deepEqual(f.calls, ['claude', 'chatgpt'])
  assert.ok((await f.provider()).quotaHold)
  assert.equal((await f.provider('chatgpt')).quotaHold, undefined)
  // Once the bot has the held model again, only an explicit Resume probes it.
  await change(['claude'])
  const later = await f.send(a)
  assert.equal(f.task(later).status, 'paused')
  assert.deepEqual(f.calls, ['claude', 'chatgpt'])
  await f.resume(later)
  assert.equal(f.task(later).status, 'done')
  assert.deepEqual(f.calls, ['claude', 'chatgpt', 'claude'])
  assert.equal((await f.provider()).quotaHold, undefined)
})

test('a terminal refusal following quota stops the chain and cannot be resumed', async (t) => {
  const f = fixture(t, (id) => fail(id === 'claude' ? 'quota' : 'denied'))
  const a = await f.bot('A', [...models, 'grok'])
  const r = await f.send(a)
  assert.deepEqual(f.calls, models)
  assert.equal(f.task(r).status, 'error')
  assert.ok((await f.provider()).quotaHold)
  assert.equal((await f.provider('chatgpt')).quotaHold, undefined)
  await assert.rejects(f.resume(r), /not available/)
  assert.deepEqual(f.calls, models)
})

for (const code of ['denied', 'failed', 'rate', 'transient', 'unavailable']) {
  test(code + ' does not create a shared quota hold', async (t) => {
    const f = fixture(t, (id) => (id === 'claude' ? fail(code) : 'Ready'))
    const a = await f.bot('A')
    const r = await f.send(a)
    const terminal = code === 'denied' || code === 'failed'
    assert.equal(f.task(r).status, terminal ? 'error' : 'done')
    assert.deepEqual(f.calls, terminal ? ['claude'] : models)
    assert.equal((await f.provider()).quotaHold, undefined)
    if (terminal) await assert.rejects(f.resume(r), /not available/)
  })
}

test('a visual edit needs uninterrupted access throughout its original upload', async (t) => {
  const f = fixture(t, () => fail('quota'))
  const { botId } = await f.bot('Director')
  const other = await f.bot('Other', ['claude'])
  const approve = () => f.app.studioReviewGate(botId)
  assert.equal(f.app.studioReviewGate(other.botId)(), false)
  assert.equal(f.app.studioReviewGate('missing')(), false)
  const before = approve()
  assert.equal(before(), true)
  f.app.subscriptionChanged('claude')
  assert.equal(before(), true)
  f.app.subscriptionChanged('chatgpt')
  assert.equal(before(), false)
  const allowed = approve()
  assert.equal(allowed(), true)
  const set = (order) => f.app.action({ type: 'updateBot', botId, name: 'Director', order })
  await set(['claude'])
  assert.equal(allowed(), false)
  const denied = approve()
  await set(models)
  assert.equal(denied(), false)
  assert.equal(allowed(), false)
  const unheld = approve()
  await assert.rejects(f.app.runEditor(['chatgpt'], 'test', {}), { code: 'quota' })
  const held = approve()
  assert.equal(held(), false)
  f.app.releaseAllowance('chatgpt', (await f.provider('chatgpt')).quotaHold.since)
  assert.equal(unheld(), false)
  assert.equal(held(), false)
  const restored = approve()
  assert.equal(restored(), true)
  f.restart()
  assert.equal(restored(), false)
  assert.equal(approve()(), true)
})
