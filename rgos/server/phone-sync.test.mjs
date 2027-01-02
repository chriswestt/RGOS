import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from './runtime.mjs'

test('a slow CLI status probe cannot delay chat until a phone expires', { timeout: 3000 }, async (t) => {
  const probe = Promise.withResolvers()
  const changed = Promise.withResolvers()
  const runtime = createRuntime({
    path: ':memory:',
    memoryOptions: { env: {} },
    availability: () => probe.promise,
    onChange: (event) => { if (event.type === 'providers') changed.resolve() },
    runWithFallback: () => assert.fail('No model calls'),
  })
  t.after(() => runtime.close())
  await runtime.action({ type: 'createBot', name: 'Example', order: ['claude'] })
  const partial = await runtime.snapshot()
  assert.equal(partial.bots.length, 1)
  assert.deepEqual(partial.providers, {})
  probe.resolve({ claude: { ready: true } })
  await changed.promise
  const ready = await runtime.snapshot(partial.cursor)
  assert.equal(ready.providers.claude.ready, true)
  assert.equal(ready.delta, true)
})
