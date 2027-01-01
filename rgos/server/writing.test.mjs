import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as wait } from 'node:timers/promises'
import { answerPrefix, createWriting } from './writing.mjs'
import { createRuntime } from './runtime.mjs'
import { runWithFallback } from './providers.mjs'

test('only the first top-level answer string can escape a partial chat envelope', () => {
  const answer = 'Cut at "the pier", then \\ fade.\n💜 Mixed 日本語, braces } and *Markdown*.'
  const json = JSON.stringify({ text: answer, handoffs: [{ text: 'internal task' }], reaction: '💚' })
  for (const start of ['', ' \x60\x60\x60json\n', '\x60\x60\x60\n']) {
    const full = start + json
    for (let i = 0; i <= full.length; i++) {
      const piece = answerPrefix(full.slice(0, i))
      assert.ok(answer.startsWith(piece))
      assert.ok(piece.isWellFormed())
    }
    assert.equal(answerPrefix(full), answer)
  }
  for (const hidden of [
    '{"steps":[{"text":"not public"}]}',
    '{"type":"tool","text":"secret"}',
    '{"text": {"text":"nested"}}',
    '{"text":"bad\\q"}',
    '{"text":"nul\\u0000"}',
    '{"text":"' + 'a'.repeat(32001) + '"}',
    'ordinary CLI log',
  ])
    assert.equal(answerPrefix(hidden), '')
  assert.equal(answerPrefix('{"text":"A\\ud83d\\ude'), 'A')
  assert.equal(answerPrefix('{"text":"A\\ud83d\\udc9c\\nB'), 'A💜\nB')
  assert.equal(answerPrefix('{"text":"Avoid partial \\'), 'Avoid partial ')
})

test('throttled prefixes replay to new readers, expire with permission and ignore late writes', () => {
  const service = createWriting()
  const events = []
  const stop = new AbortController()
  let allowed = true
  const entry = service.begin(stop.signal, () => allowed)
  service.subscribe(() => {
    throw new Error('viewer disappeared')
  })
  service.subscribe((frame) => events.push(frame))
  entry.append('{"text":"')
  for (const part of 'First line') entry.append(part)
  return wait(170).then(async () => {
    assert.deepEqual(events, [{ id: entry.id, text: 'First line' }])
    const copy = []
    const off = service.subscribe((frame) => copy.push(frame))
    assert.deepEqual(copy, events)
    off()
    entry.append(' cancelled"}')
    allowed = false
    service.recheck()
    assert.equal(events.at(-1).text, '')
    assert.equal(copy.length, 1)
    entry.append(' after revoke')
    await wait(145)
    service.subscribe((frame) => copy.push(frame))
    assert.equal(copy.length, 1)
    assert.equal(events.length, 2)
    const other = service.begin(stop.signal, () => true)
    other.append('{"text":"after reload')
    stop.abort()
    await wait(150)
    assert.equal(events.length, 2)
  })
})

async function until(predicate) {
  for (let i = 0; i < 250; i++) {
    if (await predicate()) return
    await wait(10)
  }
  assert.fail('Expected writing event did not arrive')
}

async function fixture(t, order = ['claude', 'grok']) {
  const calls = [],
    updates = [],
    frames = []
  const runtime = createRuntime({
    path: ':memory:',
    memoryOptions: { env: {} },
    availability: async () => ({}),
    onChange: (event) => updates.push(event),
    runWithFallback: (order, prompt, hooks) =>
      runWithFallback(order, prompt, {
        ...hooks,
        run(provider, _, opts) {
          const gate = Promise.withResolvers()
          calls.push({ ...gate, provider, send: opts.onPartial })
          return gate.promise
        },
      }),
  })
  t.after(() => runtime.close())
  runtime.watchWriting((frame) => frames.push(frame))
  const { threadId, botId } = await runtime.action({ type: 'createBot', name: 'June', order })
  const { runId } = await runtime.action({
    type: 'send',
    threadId,
    requestId: 'g1',
    text: 'Draft a headline',
  })
  await until(() => calls.length)
  return { runtime, calls, updates, frames, runId, threadId, botId }
}

test('drafts do not advance the chat cursor, enter history, or survive a failed attempt', async (t) => {
  const { runtime, calls, updates, frames } = await fixture(t)
  const before = await runtime.snapshot()
  const first = before.messages.at(-1)
  const n = updates.length
  calls[0].send('{"text":"Unfinished","steps":[{"task":"not visible"}]}')
  await until(() => frames.length)
  assert.deepEqual(frames, [{ id: first.progress.writingId, text: 'Unfinished' }])
  assert.equal(updates.length, n)
  assert.deepEqual(await runtime.snapshot(), before)
  calls[0].reject(Object.assign(Error(), { code: 'transient' }))
  await until(() => calls.length === 2)
  assert.equal(frames.at(-1).text, '')
  calls[0].send('late')
  calls[1].send('{"text":"Better')
  await until(() => frames.length === 3)
  const second = (await runtime.snapshot()).messages.at(-1)
  assert.notEqual(first.progress.writingId, second.progress.writingId)
  assert.deepEqual(frames.at(-1), { id: second.progress.writingId, text: 'Better' })
  calls[1].resolve('{"text":"Verified and formatted."}')
  await until(async () => (await runtime.snapshot()).runs[0].status === 'done')
  const final = await runtime.snapshot()
  assert.match(final.messages.at(-1).text, /Verified and formatted/)
  assert.doesNotMatch(JSON.stringify([final, updates]), /Better|Unfinished|not visible|late words/)
  assert.equal(frames.at(-1).text, '')
  assert.equal(final.messages.at(-1).progress, undefined)
})

for (const way of ['stop', 'replace account', 'remove access', 'close', 'denied'])
  test('withdraw draft on ' + way, async (t) => {
    const { runtime, calls, frames, runId, botId } = await fixture(t)
    calls[0].send('{"text":"Pending')
    await until(() => frames.length)
    if (way === 'stop') await runtime.action({ type: 'stop', runId })
    if (way === 'replace account') runtime.subscriptionChanged('claude')
    if (way === 'remove access')
      await runtime.action({ type: 'updateBot', botId, name: 'June', order: ['grok'] })
    if (way === 'close') runtime.close()
    if (way === 'denied') calls[0].reject(Object.assign(Error(), { code: 'denied' }))
    await until(() => frames.length === 2)
    assert.equal(frames.at(-1).text, '')
    calls[0].send('late words')
    calls[0].resolve('{"text":"late reply","steps":[{"model":"grok","task":"late work"}]}')
    await wait(145)
    assert.equal(frames.length, 2)
    // A declined request moves on to the next model.
    assert.equal(calls.length, way === 'denied' ? 2 : 1)
    if (way === 'remove access' || way === 'replace account') {
      const snapshot = await runtime.snapshot()
      assert.equal(snapshot.runs[0].status, 'paused')
      assert.doesNotMatch(JSON.stringify(snapshot), /late reply|late work/)
    }
  })
