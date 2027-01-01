import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as flush } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'
import { runWithFallback } from './providers.mjs'

const models = ['claude', 'chatgpt']
const comparison = { models, writer: 'chatgpt' }
const fail = (code) => {
  throw Object.assign(Error('synthetic provider'), { code })
}
const work = (prompt) => JSON.parse(prompt.split('\nReturned work: ')[1].split('\n')[0])

async function fixture(t, run) {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-comparison-recall-'))
  let app, prompt
  function open(memoryOptions = { env: {} }) {
    app?.close()
    app = createRuntime({
      path: join(dir, 'chat.sqlite'),
      memoryOptions,
      availability: async () => ({}),
      runWithFallback: (order, text, hooks) => {
        prompt = text
        return runWithFallback(order, text, { ...hooks, run })
      },
    })
    return app
  }
  t.after(() => {
    app?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { threadId, botId } = await open().action({ type: 'createBot', name: 'Ada', order: models })
  async function send(text, plan, target) {
    const { runId } = await app.action({
      type: plan ? 'compare' : 'send',
      comparison: plan,
      requestId: randomUUID(),
      threadId,
      text,
      ...target,
    })
    await flush()
    return { runId, prompt, status: app.taskDetails(runId).status }
  }
  async function age(target) {
    for (let i = 0; i < 101; i++)
      assert.equal((await send('Routine note ' + i, undefined, target)).status, 'done')
  }
  return { open, threadId, botId, send, age, app, last: () => prompt }
}

for (const state of ['error', 'paused', 'stopped']) {
  test(
    'comparisons with status ' + state + ' stay in recent context as unfinished but out of older recall',
    async (t) => {
      const gate = Promise.withResolvers()
      const { app, send, age, open } = await fixture(t, async (id, prompt) => {
        if (!prompt.endsWith('Aerostat decision marker5701')) return 'Acknowledged'
        if (id === 'claude') return 'Partial conclusion'
        if (state === 'stopped') return gate.promise
        fail(state === 'error' ? 'denied' : 'quota')
      })
      const { runId } = await send('Aerostat decision marker5701', comparison)
      if (state === 'stopped') {
        assert.equal(app.taskDetails(runId).status, 'working')
        await app.action({ type: 'stop', runId })
        gate.resolve('Late answer')
        await flush()
      }
      assert.equal(app.taskDetails(runId).status, state)
      const { messages } = await app.snapshot()
      assert.ok(messages.some((m) => m.text === 'Partial conclusion'))
      const recent = await send('Summarize earlier work')
      assert.equal(recent.status, 'done')
      const shown = JSON.parse(recent.prompt.split('Recent messages: ')[1].split('\n')[0])
      assert.equal(shown[0].text, 'Aerostat decision marker5701')
      const replies = shown.slice(1)
      // A run the owner stopped is marked as his choice, any other as not finished.
      assert.ok(replies.some((m) => /^Partial conclusion \((?:did not finish|stopped by the owner)\)$/.test(m.text)))
      assert.ok(replies.every((m) => /\((?:did not finish|stopped by the owner)\)$/.test(m.text)))
      assert.doesNotMatch(recent.prompt, /Late answer/)
      await age()
      open()
      const older = await send('What was the Aerostat decision?')
      assert.equal(older.status, 'done')
      // The query is the first with these words, so only recall could bring them back.
      assert.doesNotMatch(older.prompt, /marker5701|Partial conclusion|Late answer/)
    },
  )
}

test('excluding a source hides chained comparisons while independent notes remain available', async (t) => {
  const { send, age, open } = await fixture(t, async (_, prompt) => {
    if (prompt.endsWith('Aster?')) return 'First comparison'
    if (prompt.endsWith('Orbit?')) return 'Second comparison'
    return 'Acknowledged'
  })
  const original = await send('Aster pledge marker5703')
  await age()
  await send('Independent note')
  const first = await send('Aster?', { models })
  assert.match(first.prompt, /marker5703/)
  const second = await send('Orbit?', { models })
  assert.match(second.prompt, /First comparison/)
  assert.doesNotMatch(second.prompt, /marker5703/)
  const app = open()
  await app.action({ type: 'setRecall', runId: original.runId, excluded: true })
  const hidden = await send('Next step?')
  assert.match(hidden.prompt, /Independent note/)
  assert.doesNotMatch(hidden.prompt, /First comparison|Second comparison/)
  assert.deepEqual(app.taskDetails(second.runId).targets, [])
  await app.action({ type: 'setRecall', runId: original.runId, excluded: false })
  const restored = await send('Next step?')
  assert.match(restored.prompt, /First comparison/)
  assert.match(restored.prompt, /Second comparison/)
})

function linked(threadId, workspace, calls) {
  return {
    env: {
      RGOS_OE_URL: 'https://engine.example',
      RGOS_OE_THREADS: JSON.stringify({ [threadId]: { workspace, key: 'fixture' } }),
    },
    fetch: async (_, opts) => {
      calls.push(opts.method)
      const receipt = { session_id: 'one', workspace_id: 'ada', uri: 'optimal://ada/sessions/one' }
      return opts.method === 'POST'
        ? Response.json({ ...receipt, correlation_id: JSON.parse(opts.body).correlation_id })
        : Response.json({ results: [receipt] })
    },
  }
}

test('a source exclusion protects writer retries and later comparison reuse', async (t) => {
  const gate = Promise.withResolvers()
  let held = true
  const writers = []
  const f = await fixture(t, async (id, prompt) => {
    if (!prompt.endsWith('Aerostat options?')) return 'Acknowledged'
    if (!prompt.includes('Returned work: []')) {
      writers.push(prompt)
      return writers.length === 1 ? gate.promise : 'Merged marker5701'
    }
    if (id === 'chatgpt' && held) fail('quota')
    return prompt.includes('marker5701') ? 'From earlier evidence marker5701' : 'No note'
  })
  let app = f.app
  const bob = await app.action({ type: 'createBot', name: 'Bob', order: models })
  const { threadId } = await app.action({
    type: 'createGroup',
    title: 'Team',
    botIds: [f.botId, bob.botId],
  })
  const ada = { threadId, botId: f.botId }
  const source = await f.send('Aerostat costs marker5701', undefined, { threadId, botId: bob.botId })
  const restrict = (excluded) => app.action({ type: 'setRecall', runId: source.runId, excluded })
  // Age the source so that both branches reach it through older recall. It
  // is absent from the second branch's retry prompt and can survive in the first.
  await f.age(ada)
  const initial = await f.send('Aerostat options?', comparison, ada)
  assert.equal(initial.status, 'paused')
  assert.match(initial.prompt, /marker5701/)
  const resume = async () => {
    await app.action({ type: 'resume', runId: initial.runId })
    await flush()
    return app.taskDetails(initial.runId).status
  }
  held = false
  await restrict(true)
  app = f.open()
  assert.equal(await resume(), 'paused')
  assert.doesNotMatch(f.last(), /marker5701/)
  assert.equal(writers.length, 0)
  await restrict(false)
  assert.equal(await resume(), 'working')
  assert.match(writers[0], /From earlier evidence marker5701/)
  await restrict(true)
  gate.resolve('Withhold this result')
  await flush()
  assert.equal(app.taskDetails(initial.runId).status, 'paused')
  assert.equal(
    (await app.snapshot()).messages.some((m) => m.text === 'Withhold this result'),
    false,
  )
  await restrict(false)
  assert.equal(await resume(), 'done')
  assert.equal(writers.length, 2)
  const replyTo = (await app.snapshot()).messages.find((m) => m.text === 'Merged marker5701').id
  assert.match((await f.send('Follow up', undefined, ada)).prompt, /Merged marker5701/)
  await restrict(true)
  assert.doesNotMatch((await f.send('Latest?', undefined, ada)).prompt, /marker5701/)
  await assert.rejects(f.send('Quote it', comparison, { ...ada, replyTo }), /excluded|cannot access/)
  await restrict(false)
  assert.match((await f.send('Latest?', undefined, ada)).prompt, /Merged marker5701/)
})

test('another bot’s model change neither hides its turn from a comparison nor blocks the writer', async (t) => {
  let held = true
  const calls = []
  const f = await fixture(t, async (id, prompt) => {
    if (!/Aerostat options\?$|Quote it$/.test(prompt)) return 'Acknowledged'
    calls.push({ id, prompt })
    if (!prompt.includes('Returned work: []')) return 'Merged marker5701'
    if (id === 'chatgpt' && held) fail('quota')
    return prompt.includes('marker5701') ? 'From earlier evidence marker5701' : 'No note'
  })
  let app = f.app
  const bob = await app.action({ type: 'createBot', name: 'Bob', order: models })
  const { threadId } = await app.action({
    type: 'createGroup',
    title: 'Team',
    botIds: [f.botId, bob.botId],
  })
  const ada = { threadId, botId: f.botId }
  await f.send('Aerostat costs marker5701', undefined, { threadId, botId: bob.botId })
  const initial = await f.send('Aerostat options?', comparison, ada)
  assert.equal(initial.status, 'paused')
  assert.deepEqual(
    calls.map((call) => call.id),
    ['claude', 'chatgpt'],
  )
  held = false
  // Bob loses the model the paused branch runs on. Ada still has it, so her
  // comparison reads his turn and finishes on its two chosen models.
  await app.action({ type: 'updateBot', botId: bob.botId, name: 'Bob', order: ['claude'] })
  app = f.open()
  await app.action({ type: 'resume', runId: initial.runId })
  await flush()
  assert.equal(app.taskDetails(initial.runId).status, 'done')
  assert.deepEqual(
    calls.slice(2).map((call) => call.id),
    ['chatgpt', 'chatgpt'],
  )
  const [retry, writer] = calls.slice(2).map((call) => call.prompt)
  assert.match(retry, /Aerostat costs marker5701/)
  assert.equal(work(writer).length, 2)
  assert.ok(work(writer).every((answer) => answer.text === 'From earlier evidence marker5701'))
  const replyTo = (await app.snapshot()).messages.find((m) => m.text === 'Merged marker5701').id
  assert.match((await f.send('Latest?', undefined, ada)).prompt, /Merged marker5701/)
  const quoted = await f.send('Quote it', comparison, { ...ada, replyTo })
  assert.equal(quoted.status, 'done')
  assert.deepEqual(
    calls.slice(4).map((call) => call.id),
    ['claude', 'chatgpt', 'chatgpt'],
  )
  assert.ok(calls.slice(4).every((call) => /replying to this message.*Merged marker5701/.test(call.prompt)))
})

for (const workspace of ['ada', 'changed']) {
  test('a resumed writer validates its receipt against workspace ' + workspace, async (t) => {
    const calls = []
    let pause = true
    const { open, send, age, threadId, last } = await fixture(t, async (_, prompt) => {
      if (pause && !prompt.includes('Returned work: []')) fail('quota')
      return 'Acknowledged'
    })
    open(linked(threadId, 'ada', calls))
    const initial = await send('Remember Aerostat decision marker5701', comparison)
    assert.equal(initial.status, 'paused')
    assert.match(initial.prompt, /Memory saved to OptimalEngine on this turn: yes/)
    await age()
    // The fake search always nominates this verified source, even if the
    // query has no shared words. Its unfinished writer still blocks recall.
    assert.doesNotMatch((await send('Which plan?')).prompt, /marker5701/)
    assert.doesNotMatch((await send('Aerostat?')).prompt, /marker5701/)
    const app = open(linked(threadId, workspace, calls))
    pause = false
    const count = calls.length
    await app.action({ type: 'resume', runId: initial.runId })
    await flush()
    assert.equal(app.taskDetails(initial.runId).status, 'done')
    assert.equal(calls.length, count)
    assert.equal(calls.filter((c) => c === 'POST').length, 1)
    const expected = workspace === 'ada' ? 'yes' : 'no'
    assert.ok(last().includes('Memory saved to OptimalEngine on this turn: ' + expected))
    const nominated = await send('Which plan?')
    assert.equal(nominated.prompt.includes('marker5701'), workspace === 'ada')
    assert.match((await send('Aerostat?')).prompt, /marker5701/)
    await app.action({ type: 'setRecall', runId: initial.runId, excluded: true })
    assert.doesNotMatch((await send('Aerostat?')).prompt, /marker5701/)
  })
}

for (const [method, text] of [
  ['POST', 'Remember the revised Aerostat deadline'],
  ['GET', 'Which Aerostat deadline should we use?'],
]) {
  test('an excluded quote blocks queued comparison memory ' + method + ' before dispatch', async (t) => {
    const gate = Promise.withResolvers()
    const calls = []
    const prompts = []
    const { open, send, threadId } = await fixture(t, async (_, prompt) => {
      prompts.push(prompt)
      if (prompt.endsWith('Hold the queue')) await gate.promise
      return 'Acknowledged'
    })
    const source = await send('Aerostat deadline marker5702')
    const app = open(linked(threadId, 'ada', calls))
    const replyTo = app.taskDetails(source.runId).owner
    assert.equal((await send('Hold the queue')).status, 'working')
    assert.deepEqual(calls, ['GET'])
    const ordinary = await send(text, undefined, { replyTo })
    const queued = await send(text, comparison, { replyTo })
    const before = prompts.length
    await app.action({ type: 'setRecall', runId: source.runId, excluded: true })
    gate.resolve()
    await flush()

    for (const { runId } of [ordinary, queued]) {
      const row = (await app.snapshot()).runs.find((run) => run.id === runId)
      assert.equal(row.status, 'paused')
      assert.equal(row.blockedBy, source.runId)
    }
    assert.equal(prompts.length, before)
    assert.deepEqual(calls, ['GET'])
    await app.action({ type: 'resume', runId: queued.runId })
    await flush()
    assert.equal(app.taskDetails(queued.runId).status, 'paused')
    assert.equal(prompts.length, before)
    assert.deepEqual(calls, ['GET'])

    await app.action({ type: 'setRecall', runId: source.runId, excluded: false })
    assert.deepEqual(calls, ['GET'])
    await app.action({ type: 'resume', runId: queued.runId })
    await flush()
    assert.equal(app.taskDetails(queued.runId).status, 'done')
    assert.deepEqual(calls, ['GET', method])
    assert.equal(prompts.length, before + models.length + 1)
    assert.match(prompts[before], /marker5702/)
  })
}
