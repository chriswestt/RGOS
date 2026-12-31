import test from 'node:test'
import assert from 'node:assert/strict'
import { createAvatar } from './avatar.mjs'
import { runWithFallback, PROVIDERS } from './providers.mjs'

const input = { botId: 'private-bot', model: 'gemini', prompt: 'A citrus gardener' }
const design = {
  palette: 'lemon',
  shell: 'capsule',
  eyes: 'wink',
  crown: 'sprout',
  mouth: 'smile',
  badge: 'star',
  pattern: 'sun',
}
const answer = JSON.stringify(design)
function harness(run, allowed = () => PROVIDERS) {
  return createAvatar({
    runWithFallback: (order, text, options) => runWithFallback(order, text, { ...options, run }),
    runtime: { editorModels: (id) => (id === input.botId ? allowed() : undefined) },
  })
}

test('new and saved avatars contact only the selected subscription, with no bot context or files', async () => {
  const calls = []
  const generate = harness(async (id, text) => {
    calls.push(id)
    assert.ok(text.includes(input.prompt))
    assert.doesNotMatch(text, /private-bot/)
    return '```json\n' + answer + '\n```'
  })
  for (const model of PROVIDERS) assert.deepEqual(await generate({ model, prompt: input.prompt }), design)
  assert.deepEqual(await generate(input), design)
  assert.deepEqual(calls, [...PROVIDERS, input.model])
})

test('new mascot features stay in the fixed vocabulary and permission is rechecked before preview', async () => {
  const owl = {
    palette: 'jade',
    shell: 'headset',
    eyes: 'curious',
    crown: 'flower',
    mouth: 'grin',
    badge: 'plus',
    pattern: 'grid',
  }
  let allowed = [input.model]
  const generate = harness(
    async (id, text) => {
      assert.equal(id, input.model)
      for (const value of Object.values(owl)) assert(text.includes('"' + value + '"'))
      if (text.includes('revoked')) allowed = []
      return JSON.stringify(owl)
    },
    () => allowed,
  )
  assert.deepEqual(await generate(input), owl)
  await assert.rejects(generate({ ...input, prompt: 'revoked' }), { status: 403 })
})

test('malformed, secret-bearing, unapproved and extra input never reaches a provider', async () => {
  let calls = 0
  const generate = harness(
    async () => {
      calls++
      return answer
    },
    () => [input.model],
  )
  for (const patch of [
    { model: 'claude' },
    { model: 'other' },
    { botId: 'missing' },
    { botId: null },
    { model: '' },
    { prompt: null },
    { prompt: '  ' },
    { prompt: 'x'.repeat(361) },
    { prompt: 'https://example.test' },
    { prompt: 'api_key=synthetic' },
    { prompt: 'ghp_exampleexample' },
    { prompt: 'data:image/png;base64,...' },
    { messages: [] },
    { instructions: 'private' },
    { photo: '<svg/>' },
    { provider: 'different' },
  ])
    await assert.rejects(generate({ ...input, ...patch }), (e) => e.expose && [400, 403].includes(e.status))
  const stopped = new AbortController()
  stopped.abort()
  await assert.rejects(generate(input, stopped.signal))
  assert.equal(calls, 0)
})

test('no arbitrary fields, markup, out-of-palette values or provider text leave the adapter', async () => {
  for (const bad of [
    'private',
    'x'.repeat(2000),
    null,
    {},
    { ...design, shell: null },
    { ...design, eyes: ['wink'] },
    { ...design, palette: '__proto__' },
    { ...design, badge: 'red;url()' },
    { ...design, code: 'private' },
    { ...design, palette: '<svg/>' },
  ]) {
    const generate = harness(async () => JSON.stringify(bad))
    await assert.rejects(generate(input), (e) => e.status === 422 && !/private|svg/.test(e.message))
  }
})

test('quota, provider denial and failure never reroute or expose provider errors', async () => {
  for (const [code, status] of [
    ['quota', 429],
    ['rate', 429],
    ['denied', 422],
    ['unavailable', 503],
    ['failed', 503],
  ]) {
    const calls = []
    const generate = harness(async (id) => {
      calls.push(id)
      throw Object.assign(Error('Private provider details'), { code })
    })
    await assert.rejects(generate(input), (e) => e.status === status && !/Private/.test(e.message))
    assert.deepEqual(calls, [input.model])
  }
})

test('recheck current model permission, reject overlapping requests and release on completion', async () => {
  let allowed = [input.model]
  const pending = Promise.withResolvers()
  const generate = harness(
    async () => pending.promise,
    () => allowed,
  )
  const first = generate(input)
  await assert.rejects(generate(input), { status: 409 })
  allowed = []
  pending.resolve(answer)
  await assert.rejects(first, { status: 403 })
  allowed = [input.model]
  assert.deepEqual(await generate(input), design)
})
