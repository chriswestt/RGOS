import test from 'node:test'
import assert from 'node:assert/strict'
import { createEditor } from './editor.mjs'
import { runWithFallback } from './providers.mjs'
const input = {
  botId: 'editor',
  position: 2,
  start: 0,
  end: 15,
  duration: 15,
  muted: false,
  instruction: 'Keep the first 7 seconds. Title it Welcome.',
  file: 'private',
  path: 'private',
  name: 'private',
}
const plan = {
  start: 0,
  end: 7,
  muted: true,
  captions: [{ start: 0, end: 3, text: 'Welcome', style: 'accent' }],
}
const signal = new AbortController().signal
function editor(run) {
  return createEditor({
    runtime: { editorModels: (id) => (id === 'editor' ? ['claude', 'chatgpt'] : undefined) },
    subscriptions: {
      runWithFallback: (order, prompt, opts) => runWithFallback(order, prompt, { ...opts, run }),
    },
  })
}
test('Studio only sends the instruction and timing, uses eligible subscriptions and strips unknown fields', async () => {
  const calls = []
  const suggest = editor(async (id, prompt) => {
    calls.push([id, prompt])
    if (id === 'claude') throw Object.assign(Error(), { code: 'quota' })
    return JSON.stringify({ ...plan, download: 'external', source: 'untrusted', render: true })
  })
  assert.deepEqual(await suggest(input, signal), { provider: 'chatgpt', ...plan })
  assert.deepEqual(
    calls.map(([id]) => id),
    ['claude', 'chatgpt'],
  )
  for (const [, prompt] of calls) {
    assert.doesNotMatch(prompt, /private/)
    assert.ok(prompt.includes(input.instruction))
  }
})
test('Studio rejects malformed, out-of-bounds and declined edits, trying the next model only after a decline', async () => {
  let calls = 0
  for (const body of [
    'bad JSON',
    JSON.stringify({ ...plan, end: 22 }),
    JSON.stringify({ ...plan, captions: [{ ...plan.captions[0], start: -2 }] }),
  ]) {
    const suggest = editor(async () => {
      calls++
      return body
    })
    await assert.rejects(suggest(input, signal), /usable timings/)
  }
  const denied = editor(async () => {
    calls++
    throw Object.assign(Error('private'), { code: 'denied' })
  })
  await assert.rejects(denied(input, signal), /declined/)
  await assert.rejects(denied({ ...input, botId: 'unknown' }, signal), /Check/)
  await assert.rejects(denied({ ...input, end: 20 }, signal), /Check/)
  // The declined request went to both models.
  assert.equal(calls, 5)
})

test('Studio applies new source ranges without leaking unrelated fields or discarding prior cuts', async () => {
  const existing = { start: 2, end: 4 },
    extra = { start: 6, end: 8 }
  const request = { ...input, cuts: [{ ...existing, private: 'secret' }], instruction: 'Cut 6 to 8' }
  const suggest = editor(async (_, prompt) => {
    assert.match(prompt, /absolute source seconds/)
    assert.match(prompt, /"cuts":\[\{"start":2,"end":4\}\]/)
    assert.doesNotMatch(prompt, /secret|private/)
    return JSON.stringify({ ...plan, end: 15, cuts: [{ ...extra, path: 'secret' }] })
  })
  assert.deepEqual(await suggest(request, signal), {
    provider: 'claude',
    ...plan,
    end: 15,
    cuts: [existing, extra],
  })
  const old = editor(async () => JSON.stringify({ ...plan, end: 15 }))
  assert.deepEqual((await old(request, signal)).cuts, [existing])
  const invalid = editor(async () => assert.fail('Invalid input must never call a client'))
  await assert.rejects(invalid({ ...request, cuts: [{ start: 2, end: 44 }] }, signal), /Check/)
  for (const cuts of [
    [{ start: 1, end: 3 }],
    null,
    [{ start: 1, end: 20 }],
    [{ start: '5', end: 6 }],
    [extra, extra],
  ]) {
    const bad = editor(async () => JSON.stringify({ ...plan, end: 15, cuts }))
    await assert.rejects(bad(request, signal), /usable timings/)
  }
})
