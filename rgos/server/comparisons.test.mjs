import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'
import { runWithFallback } from './providers.mjs'

function fixture(t, run = async () => 'Answer', path = ':memory:', memoryOptions = { env: {} }, onChange) {
  const app = createRuntime({
    path,
    memoryOptions,
    onChange,
    availability: async () => ({}),
    runWithFallback: (models, text, hooks) => runWithFallback(models, text, { ...hooks, run }),
  })
  t.after(() => app.close())
  return app
}
function file(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-compare-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'chat.db')
}
const fail = (code) => {
  throw Object.assign(Error('private diagnostic'), { code })
}
const add = (app, name = 'Ada', order = ['claude', 'chatgpt']) =>
  app.action({ type: 'createBot', name, order })
async function wait(app, { runId }, status = 'done') {
  for (let i = 0; i < 200; i++) {
    const d = app.taskDetails(runId)
    if (typeof status === 'function' ? status(d) : d.status === status) return d
    await sleep(4)
  }
  assert.fail('No expected activity, got ' + JSON.stringify(app.taskDetails(runId)))
}
const models = ['chatgpt', 'claude', 'grok', 'gemini']
const request = (owner, comparison = { models: models.slice(0, 2), writer: 'claude' }) => ({
  type: 'compare',
  requestId: randomUUID(),
  threadId: owner.threadId,
  text: 'What should we ship?',
  comparison,
})
const work = (prompt) => JSON.parse(prompt.split('\nReturned work: ')[1].split('\n')[0])
test('four branches start together, see none of the other answers, and only one writer reviews every result in the chosen order', async (t) => {
  const gate = Promise.withResolvers(),
    calls = [],
    events = []
  let owner
  const app = fixture(
    t,
    async (id, prompt) => {
      const returned = work(prompt)
      calls.push({ id, prompt, returned })
      if (!returned.length) await gate.promise
      return JSON.stringify({
        text: returned.length ? 'Summary' : 'Idea-' + id,
        handoffs: [{ botId: owner.botId, task: 'more', model: id === 'grok' ? 'claude' : 'grok' }],
        steps: [{ model: 'claude', task: 'again' }],
      })
    },
    ':memory:',
    { env: {} },
    (e) => events.push(e),
  )
  owner = await add(app, 'Ava', [...models].reverse())
  const input = request(owner, { models, writer: 'grok' })
  const started = await app.action(input)
  const active = await wait(app, started, (d) => d.stages.filter((s) => s.attempts.length).length === 4)
  assert.equal(active.stages.length, 4)
  assert.deepEqual(
    calls.map((c) => c.id),
    models,
  )
  assert.ok(calls.every((c) => !c.returned.length && !c.prompt.includes('Idea-')))
  const first = await app.snapshot()
  assert.equal(first.runs[0].comparison.final, undefined)
  assert.equal((await app.action(input)).type, 'duplicate')
  gate.resolve()
  const done = await wait(app, started)
  assert.equal(done.stages.length, 5)
  assert.equal(done.stages.at(-1).review, true)
  assert.deepEqual(
    calls.map((c) => c.id),
    models.concat('grok'),
  )
  assert.deepEqual(
    calls.at(-1).returned.map((r) => r.text),
    models.map((id) => 'Idea-' + id),
  )
  assert.equal(events.filter((e) => e.type === 'run' && e.status === 'done').length, 1)
  const delta = await app.snapshot(first.cursor)
  assert.equal(delta.delta, true)
  const { runs, messages } = await app.snapshot()
  assert.equal(messages.length, 6)
  assert.equal(messages.at(-1).text, 'Summary')
  assert.deepEqual(runs[0].comparison, {
    models,
    writer: 'grok',
    answers: messages.slice(1, 5).map((m) => ({ id: m.id, model: m.provider })),
    final: messages.at(-1).id,
  })
  assert.deepEqual(delta.runs, runs)
  assert.equal((await app.action(input)).type, 'duplicate')
  for (const comparison of [
    { models },
    { models, writer: 'claude' },
    { models: [...models].reverse(), writer: 'grok' },
  ])
    await assert.rejects(app.action({ ...input, comparison }), /already used/)
  await assert.rejects(app.action({ ...input, type: 'send', comparison: undefined }), /already used/)
  assert.equal(app.draftReceipt(owner.threadId, input.requestId), true)
  assert.equal(calls.length, 5)
})
test('invalid choices, unapproved models, group fanout and mismatched deduplication fail without orphan messages', async (t) => {
  const calls = []
  const app = fixture(t, async (id) => {
    calls.push(id)
    return 'Answer'
  })
  const a = await add(app),
    b = await add(app, 'Bob')
  const group = await app.action({ type: 'createGroup', title: 'Review', botIds: [a.botId, b.botId] })
  const input = request(a)
  for (const comparison of [
    null,
    {},
    [],
    undefined,
    { models: 'a' },
    { models: [] },
    { models: ['claude'] },
    { models: ['claude', 'claude'] },
    { models: ['bad', 'claude'] },
    { models },
    { models: models.slice(0, 2), writer: 'gemini' },
    { ...input.comparison, extra: true },
  ]) {
    await assert.rejects(app.action({ ...input, comparison }))
  }
  for (const extra of [
    { text: 42 },
    { text: ' ' },
    { text: { trim: 1 } },
    { type: 'send' },
    { model: 'chatgpt' },
    { reviseRun: 'a' },
    { threadId: group.threadId, text: '@everyone' },
  ])
    await assert.rejects(app.action({ ...input, ...extra }))
  assert.equal((await app.snapshot()).messages.length, 0)
  const entry = { ...request(group, { models: models.slice(0, 2) }), botId: a.botId, text: '@everyone' }
  await wait(app, await app.action(entry))
  assert.deepEqual(calls, models.slice(0, 2))
  const { messages, runs } = await app.snapshot()
  assert.equal(runs[0].comparison.final, undefined)
  assert.ok(messages.slice(1).every((m) => m.botId === a.botId))
  await assert.rejects(app.action({ ...request(a), replyTo: messages[1].id }))
})
test('an allowance pause survives restart and resume retries only the unavailable provider, then the writer', async (t) => {
  const path = file(t),
    calls = []
  const app = fixture(
    t,
    async (id) => {
      calls.push(id)
      return id === 'claude' ? fail('rate') : 'Answer'
    },
    path,
  )
  const entry = request(await add(app, 'Ava', models))
  const result = await app.action(entry)
  await wait(app, result, 'paused')
  assert.deepEqual(calls, ['chatgpt', 'claude'])
  app.close()
  const again = fixture(
    t,
    async (id) => {
      calls.push(id)
      return 'done'
    },
    path,
  )
  assert.equal((await again.action(entry)).type, 'duplicate')
  await again.action({ type: 'resume', runId: result.runId })
  await wait(again, result)
  assert.deepEqual(calls, ['chatgpt', 'claude', 'claude', 'claude'])
  assert.equal((await again.snapshot()).messages.length, 4)
})
test('a paused writer retries the synthesis only, with the original bounded answers', async (t) => {
  const calls = []
  const app = fixture(t, async (id, prompt) => {
    calls.push(work(prompt))
    return calls.length === 3 ? fail('quota') : 'a'.repeat(31999)
  })
  const result = await app.action(request(await add(app)))
  await wait(app, result, 'paused')
  await app.action({ type: 'resume', runId: result.runId })
  await wait(app, result)
  assert.deepEqual(
    calls.map((c) => c.length),
    [0, 0, 2, 2],
  )
  assert.deepEqual(calls[2], calls[3])
  assert.ok(calls[3].every((c) => c.text.length === 16000))
})
test('denial never substitutes or triggers a writer', async (t) => {
  const calls = []
  const app = fixture(t, async (id) => {
    calls.push(id)
    return id === 'chatgpt' ? fail('denied') : 'Answer'
  })
  const result = await app.action(request(await add(app, 'Ava', models)))
  await wait(app, result, 'error')
  assert.deepEqual(calls, ['chatgpt', 'claude'])
  assert.equal((await app.snapshot()).runs[0].comparison.final, undefined)
})
test('stop cancels all pending answers without starting a writer or publishing late results', async (t) => {
  const gate = Promise.withResolvers(),
    signals = []
  const app = fixture(t, async (id, prompt, { signal }) => {
    signals.push(signal)
    return gate.promise
  })
  const result = await app.action(request(await add(app)))
  await wait(app, result, () => signals.length === 2)
  await app.action({ type: 'stop', runId: result.runId })
  gate.resolve('late-result')
  await sleep(5)
  assert.ok(signals.every((s) => s.aborted))
  assert.equal(signals.length, 2)
  const { messages, runs } = await app.snapshot()
  assert.equal(runs[0].status, 'stopped')
  assert.doesNotMatch(JSON.stringify(messages), /late-result/)
})
test('revocation while answering withholds the removed answer and prevents synthesis', async (t) => {
  const gate = Promise.withResolvers()
  const app = fixture(t, async (id) => (id === 'claude' ? gate.promise : 'Other'))
  const a = await add(app)
  const result = await app.action(request(a))
  await wait(app, result, (d) => d.stages[0].state === 'done')
  await app.action({ type: 'updateBot', botId: a.botId, name: 'Ada', order: ['chatgpt'] })
  gate.resolve('discard-this')
  const paused = await wait(app, result, 'paused')
  assert.equal(paused.stages.at(-1).attempts[0].outcome, 'restricted')
  const { messages, runs } = await app.snapshot()
  assert.equal(runs[0].comparison.final, undefined)
  assert.doesNotMatch(JSON.stringify(messages), /discard-this/)
})
test('every model the bot has can quote a comparison answer until the comparison is excluded', async (t) => {
  const calls = []
  const app = fixture(t, async (id, prompt) => {
    calls.push({ id, prompt })
    return work(prompt).length ? 'Summary marker7731' : 'Idea-' + id
  })
  const a = await add(app, 'Ada', models)
  const first = await app.action(request(a))
  await wait(app, first)
  // The comparison itself stays on its two chosen models and its writer.
  assert.deepEqual(
    calls.map((c) => c.id),
    ['chatgpt', 'claude', 'claude'],
  )
  const replyTo = (await app.snapshot()).messages.at(-1).id
  await wait(app, await app.action({ ...request(a, { models }), replyTo }))
  assert.deepEqual(
    calls.slice(3).map((c) => c.id),
    models,
  )
  assert.ok(calls.slice(3).every((c) => /replying to this message.*Summary marker7731/.test(c.prompt)))
  await wait(app, await app.action({ ...request(a), replyTo }))
  assert.equal(calls.length, 10)
  await app.action({ type: 'setRecall', runId: first.runId, excluded: true })
  for (const comparison of [{ models }, undefined])
    await assert.rejects(app.action({ ...request(a, comparison), replyTo }), /excluded from recall/)
  assert.equal(calls.length, 10)
})
test('a linked request commits one explicit save even with four answers and a writer', async (t) => {
  const path = file(t)
  const init = fixture(t, undefined, path)
  const a = await add(init, 'Ada', models)
  init.close()
  const calls = []
  const prompts = []
  const app = fixture(
    t,
    async (id, prompt) => {
      prompts.push(prompt)
      return 'Answer'
    },
    path,
    {
      env: {
        RGOS_OE_URL: 'https://engine.example',
        RGOS_OE_THREADS: JSON.stringify({ [a.threadId]: { workspace: 'ada', key: 'test' } }),
      },
      fetch: async (url, opts) => {
        calls.push(opts.method)
        if (opts.method === 'GET') return Response.json({ results: [] })
        const body = JSON.parse(opts.body)
        return Response.json({
          session_id: 'one',
          correlation_id: body.correlation_id,
          workspace_id: 'ada',
          uri: 'optimal://ada/sessions/one',
        })
      },
    },
  )
  await wait(
    app,
    await app.action({
      ...request(a, { models, writer: 'claude' }),
      text: 'Remember to use a teal background',
    }),
  )
  assert.deepEqual(
    calls.filter((c) => c === 'POST'),
    ['POST'],
  )
  assert.ok(calls.filter((c) => c === 'GET').length <= 1)
  assert.match((await app.snapshot()).messages[1].text, /Saved to this chat/)
  assert.equal(prompts.length, 5)
  assert.ok(prompts.every((prompt) => prompt.includes('Memory saved to OptimalEngine on this turn: yes')))
})
test('temporary narrowing during a quota pause cannot leave the selected writer permanently locked out', async (t) => {
  let limited = true
  const calls = []
  const app = fixture(t, async (id) => {
    calls.push(id)
    return limited ? fail('quota') : 'Answer'
  })
  const a = await add(app)
  const result = await app.action(request(a, { models: ['claude', 'chatgpt'], writer: 'chatgpt' }))
  await wait(app, result, 'paused')
  limited = false
  await app.action({ type: 'updateBot', botId: a.botId, name: 'Ada', order: ['claude'] })
  await app.action({ type: 'resume', runId: result.runId })
  await wait(app, result, 'paused')
  assert.equal(calls.length, 2)
  await app.action({ type: 'updateBot', botId: a.botId, name: 'Ada', order: ['claude', 'chatgpt'] })
  await app.action({ type: 'resume', runId: result.runId })
  await wait(app, result)
  assert.deepEqual(calls, ['claude', 'chatgpt', 'claude', 'chatgpt', 'chatgpt'])
})
