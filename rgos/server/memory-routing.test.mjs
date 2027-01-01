import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate as flush } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'
import { runWithFallback } from './providers.mjs'

const models = ['claude', 'chatgpt']
const compare = { type: 'compare', comparison: { models, writer: 'claude' } }
const reminder = 'Remember Silverthread marigold assembly'
const quota = () => {
  throw Object.assign(Error(), { code: 'quota' })
}

// Bind the same disposable direct chat to controlled endpoints across
// restarts. Both fixtures can return the same nominal workspace and URI.
async function fixture(t, answer) {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-memory-routing-'))
  const path = join(dir, 'chat.sqlite')
  const engine = []
  const providers = []
  let clock = Date.parse('2027-01-04T12:59:00Z')
  let app, threadId
  function open({ origin = 'https://one.invalid', workspace = 'ada', key = 'fixture', loseReply } = {}) {
    app?.close()
    app = createRuntime({
      path,
      routineOptions: { now: () => clock },
      availability: async () => ({}),
      runWithFallback: (order, prompt, options) =>
        runWithFallback(order, prompt, {
          ...options,
          run: async (id) => {
            providers.push({ id, prompt })
            return answer(id, prompt)
          },
        }),
      memoryOptions: {
        env:
          threadId && origin
            ? {
                RGOS_OE_URL: origin,
                RGOS_OE_THREADS: JSON.stringify({ [threadId]: { workspace, key } }),
              }
            : {},
        fetch: async (url, opts) => {
          engine.push({ origin: new URL(url).origin, method: opts.method, workspace })
          const receipt = { workspace_id: workspace, uri: 'optimal://' + workspace + '/sessions/one' }
          if (opts.method === 'GET') return Response.json({ results: [receipt] })
          if (loseReply) throw Error('Unconfirmed commit')
          return Response.json({
            ...receipt,
            session_id: 'one',
            correlation_id: JSON.parse(opts.body).correlation_id,
          })
        },
      },
    })
    return app
  }
  t.after(() => {
    app?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  threadId = (await open().action({ type: 'createBot', name: 'Ada', order: models })).threadId
  const action = async (payload) => {
    const result = await app.action(payload)
    await flush()
    return result
  }
  return {
    path,
    threadId,
    open,
    engine,
    providers,
    send: (text, options) => action({ type: 'send', requestId: randomUUID(), threadId, text, ...options }),
    resume: (runId) => action({ type: 'resume', runId }),
    async tick() {
      clock += 60000
      await app.tick(app.action)
      await flush()
    },
  }
}

test('held scheduled, ordinary and comparison jobs do no remote work and cannot switch destination on Resume', async (t) => {
  let limited = true
  const f = await fixture(t, () => (limited ? quota() : 'Done'))
  const app = f.open()
  await f.send('Reach the limit')
  assert.equal(f.providers.length, 2)
  f.engine.length = f.providers.length = 0
  await app.action({
    type: 'saveRoutine',
    threadId: f.threadId,
    models,
    requestId: randomUUID(),
    confirmed: true,
    title: 'Decision',
    frequency: 'once',
    date: '2027-01-04',
    time: '13:00',
    timezone: 'UTC',
    prompt: reminder,
  })
  await f.tick()
  const scheduled = (await app.snapshot()).routines[0].history[0]
  const tasks = [scheduled, await f.send('Look up Silverthread'), await f.send(reminder, compare)]
  for (const { runId } of tasks) {
    const task = app.taskDetails(runId)
    assert.equal(task.status, 'paused')
    assert.ok(task.stages.every((s) => !s.attempts.length))
  }
  assert.deepEqual(f.providers, [])
  assert.deepEqual(f.engine, [])
  limited = false
  const next = f.open({ workspace: 'changed' })
  for (const { runId } of tasks) {
    await f.resume(runId)
    assert.equal(next.taskDetails(runId).status, 'done')
  }
  assert.deepEqual(f.engine, [])
  assert.ok(
    f.providers.every(({ prompt }) => prompt.includes('Memory saved to OptimalEngine on this turn: no')),
  )
  await f.send('Remember fresh instructions')
  assert.deepEqual(f.engine, [{ origin: 'https://one.invalid', method: 'POST', workspace: 'changed' }])
})

for (const [name, options] of [
  ['other workspace', { workspace: 'elsewhere' }],
  ['other origin', { origin: 'https://two.invalid' }],
  ['legacy receipt without an origin', {}],
  ['rotated credential', { key: 'rotated' }],
]) {
  test('comparison retry, synthesis and receipt nomination with ' + name, async (t) => {
    let limited = true
    const f = await fixture(t, (id) => (limited && id === 'chatgpt' ? quota() : 'Acknowledged'))
    const app = f.open()
    const { runId } = await f.send(reminder, compare)
    assert.equal(app.taskDetails(runId).status, 'paused')
    assert.deepEqual(
      f.engine.map((x) => x.method),
      ['POST'],
    )
    if (name.startsWith('legacy')) {
      app.close()
      const db = new DatabaseSync(f.path)
      try {
        // Simulate upgrading a V7 receipt. Its origin cannot be inferred
        // from the new host configuration, even for an identical URI.
        db.exec('DROP TABLE oe_routes')
      } finally {
        db.close()
      }
    }
    limited = false
    const next = f.open(options)
    await f.resume(runId)
    assert.equal(next.taskDetails(runId).status, 'done')
    assert.deepEqual(
      f.engine.map((x) => x.method),
      ['POST'],
    )
    assert.deepEqual(
      f.providers.map((p) => p.id),
      ['claude', 'chatgpt', 'chatgpt', 'claude'],
    )
    const same = name === 'rotated credential'
    for (const { prompt } of f.providers.slice(2))
      assert.ok(prompt.includes('Memory saved to OptimalEngine on this turn: ' + (same ? 'yes' : 'no')))
    // The query has no shared tokens, so only an authenticated matching
    // receipt can restore this source once it is outside the recent window.
    for (let i = 0; i < 101; i++) await f.send('Unrelated note ' + i)
    await f.send('Which decision?')
    assert.equal(f.engine.at(-1).method, 'GET')
    assert.equal(f.providers.at(-1).prompt.includes(reminder), same)
  })
}

test('a lost commit response never causes a replay to a different engine on Resume', async (t) => {
  let limited = true
  const f = await fixture(t, () => (limited ? quota() : 'Ready'))
  const app = f.open({ loseReply: true })
  const { runId } = await f.send(reminder)
  assert.equal(app.taskDetails(runId).status, 'paused')
  limited = false
  const next = f.open({ origin: 'https://two.invalid' })
  await f.resume(runId)
  assert.equal(next.taskDetails(runId).status, 'done')
  assert.deepEqual(f.engine, [{ origin: 'https://one.invalid', workspace: 'ada', method: 'POST' }])
})
