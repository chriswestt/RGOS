import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'
import { runWithFallback } from './providers.mjs'

function fixture(t, run = async () => 'Answer', path = ':memory:', memoryOptions = { env: {} }) {
  const app = createRuntime({
    path,
    memoryOptions,
    availability: async () => ({}),
    runWithFallback: (models, text, hooks) => runWithFallback(models, text, { ...hooks, run }),
  })
  t.after(() => app.close())
  return app
}
function file(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-activity-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return join(dir, 'chat.db')
}
const fail = (code) => {
  throw Object.assign(Error('private diagnostic'), { code })
}
const add = (app, name = 'Ada', order = ['claude', 'chatgpt']) =>
  app.action({ type: 'createBot', name, order })
const send = (app, threadId, text = 'Original', extra = {}) =>
  app.action({ type: 'send', threadId, text, requestId: randomUUID(), ...extra })
const edit = (app, a, reviseRun, text = 'Revised', extra = {}) =>
  send(app, a.threadId, text, { reviseRun, botId: a.botId, ...extra })
async function wait(app, { runId }, status = 'done') {
  for (let i = 0; i < 200; i++) {
    const d = app.taskDetails(runId)
    if (typeof status === 'function' ? status(d) : d.status === status) return d
    await sleep(4)
  }
  assert.fail('No expected activity, got ' + JSON.stringify(app.taskDetails(runId)))
}
test('tracks an active call and a fallback without copying provider logs, prompt or private output', async (t) => {
  const gate = Promise.withResolvers()
  const app = fixture(t, async (id) => (id === 'claude' ? gate.promise : 'private output'))
  const a = await add(app)
  const r = await send(app, a.threadId, 'private prompt')
  const live = await wait(app, r, (d) => d.stages[0].attempts.length > 0)
  assert.equal(live.stages[0].state, 'active')
  assert.equal(live.stages[0].attempts[0].ended, null)
  assert.equal(live.stages[0].attempts[0].outcome, 'active')
  gate.reject(Object.assign(Error('private diagnostic'), { code: 'quota' }))
  const done = await wait(app, r)
  assert.deepEqual(
    done.stages[0].attempts.map((x) => [x.provider, x.requested, x.phase, x.outcome]),
    [
      ['claude', 'claude', 'request', 'quota'],
      ['chatgpt', 'claude', 'request', 'ok'],
    ],
  )
  assert.ok(done.stages[0].attempts.every((x) => x.ended >= x.started))
  assert.doesNotMatch(JSON.stringify(done), /private/)
  assert.equal(app.taskDetails('bad/id'), undefined)
  assert.equal(app.taskDetails('missing'), undefined)
  assert.equal(app.taskDetails(12), undefined)
})
test('maps a parallel handoff back to the originating question and review', async (t) => {
  let b, c
  const app = fixture(t, async (_, prompt) => {
    if (prompt.endsWith('Original') && !prompt.includes('peer result'))
      return JSON.stringify({
        text: 'Starting',
        groupTitle: 'Checks',
        handoffs: [
          { botId: b.botId, model: 'chatgpt', task: 'Fact check' },
          { botId: c.botId, task: 'Read through' },
        ],
      })
    return 'peer result'
  })
  const a = await add(app)
  b = await add(app, 'Ben')
  c = await add(app, 'Cal')
  const done = await wait(app, await send(app, a.threadId, 'Tell Ben and Cal to check this. Original'))
  const [lead, ...group] = done.stages
  assert.equal(lead.review, true)
  assert.deepEqual(
    lead.attempts.map((x) => x.phase),
    ['request', 'review'],
  )
  assert.notEqual(lead.attempts[0].messageId, lead.messageId)
  assert.deepEqual(
    group.map((x) => x.assignment),
    ['Fact check', 'Read through'],
  )
  assert.ok(
    group.every(
      (x) => x.parent === lead.id && x.threadId === a.threadId && x.attempts[0].phase === 'handoff',
    ),
  )
  assert.deepEqual(
    done.targets.map((x) => x.botId),
    [a.botId],
  )
})
test('sequential steps retain numbers, history and resumed results without rerunning the first step', async (t) => {
  let i = 0
  const app = fixture(t, async () => {
    if (!i++)
      return JSON.stringify({
        text: 'Start',
        steps: [
          { task: 'check', model: 'chatgpt' },
          { task: 'finish', model: 'claude' },
        ],
      })
    if (i < 4) fail('unavailable')
    return 'ok'
  })
  const a = await add(app),
    r = await send(app, a.threadId)
  await wait(app, r, 'paused')
  await app.action({ type: 'resume', runId: r.runId })
  const d = await wait(app, r)
  assert.deepEqual(
    d.stages[0].attempts.map((x) => [x.step, x.provider, x.outcome]),
    [
      [1, 'claude', 'ok'],
      [2, 'chatgpt', 'unavailable'],
      [2, 'claude', 'unavailable'],
      [2, 'chatgpt', 'ok'],
      [3, 'claude', 'ok'],
    ],
  )
})
test('recovery distinguishes interrupted, paused and explicitly stopped attempts', async (t) => {
  const path = file(t)
  const gate = Promise.withResolvers()
  const app = fixture(t, () => gate.promise, path)
  const a = await add(app),
    r = await send(app, a.threadId)
  await wait(app, r, (d) => d.stages[0].attempts.length === 1)
  app.close()
  const next = fixture(t, () => gate.promise, path)
  assert.equal(next.taskDetails(r.runId).status, 'paused')
  await next.action({ type: 'resume', runId: r.runId })
  await wait(next, r, (d) => d.stages[0].attempts.length === 2)
  await next.action({ type: 'stop', runId: r.runId })
  gate.resolve('late')
  await sleep(3)
  const d = await wait(next, r, 'stopped')
  assert.deepEqual(
    d.stages[0].attempts.map((x) => x.outcome),
    ['interrupted', 'stopped'],
  )
  assert.deepEqual(d.targets, [])
  await assert.rejects(edit(next, a, r.runId), /unavailable/)
})
test('only 64 recent attempts survive repeated pause and resume', async (t) => {
  const app = fixture(t, async () => fail('transient'))
  const a = await add(app),
    r = await send(app, a.threadId)
  for (let i = 0; i < 33; i++) {
    await wait(app, r, 'paused')
    await app.action({ type: 'resume', runId: r.runId })
  }
  const d = await wait(app, r, 'paused')
  assert.equal(d.stages[0].attempts.length, 64)
  await assert.rejects(edit(app, a, r.runId), /unavailable/)
})
test('edits preserve earlier context, skip subsequent turns and keep both versions across restart', async (t) => {
  const path = file(t)
  let prompt
  const reply = async (_, text) => {
    prompt = text
    return 'OK'
  }
  const app = fixture(t, reply, path)
  const a = await add(app)
  const before = await wait(app, await send(app, a.threadId, 'Pineapple earlier'))
  const first = await wait(app, await send(app, a.threadId, 'Pineapple initial', { replyTo: before.owner }))
  await wait(app, await send(app, a.threadId, 'Pineapple later'))
  const opts = { replyTo: before.owner, requestId: randomUUID(), model: 'chatgpt' }
  const second = await wait(app, await edit(app, a, first.id, 'Pineapple second', opts))
  assert.match(prompt, /Pineapple earlier/)
  assert.doesNotMatch(prompt, /Pineapple initial|Pineapple later/)
  assert.equal(second.replyTo, before.owner)
  assert.equal(second.requested, 'chatgpt')
  assert.equal((await edit(app, a, first.id, 'Pineapple second', opts)).type, 'duplicate')
  await assert.rejects(edit(app, a, undefined, 'Pineapple second', opts), /already/)
  await assert.rejects(edit(app, a, second.id, 'Pineapple second', opts), /already/)
  app.close()
  const next = fixture(t, reply, path)
  const third = await wait(next, await edit(next, a, second.id, 'Pineapple third', { replyTo: before.owner }))
  assert.doesNotMatch(prompt, /Pineapple initial|Pineapple second|Pineapple later/)
  const state = await next.snapshot()
  assert.equal(state.runs.at(-1).revisionOf, second.id)
  assert.equal(state.messages.find((x) => x.id === first.owner).text, 'Pineapple initial')
  assert.deepEqual(
    third.versions.map((x) => x.id),
    [first.owner, second.owner, third.owner],
  )
  assert.deepEqual(next.taskDetails(first.id).versions, third.versions)
})
test('edits never redirect a request to another thread, agent, quote or attachment', async (t) => {
  const app = fixture(t)
  const a = await add(app, 'Ada', ['claude']),
    b = await add(app, 'Bo')
  const group = await app.action({ type: 'createGroup', title: 'Checks', botIds: [a.botId, b.botId] })
  const first = await wait(app, await send(app, group.threadId))
  assert.equal(first.stages[0].provider, 'claude')
  const target = { botId: a.botId, threadId: group.threadId }
  await app.action({ type: 'updateBot', botId: a.botId, name: 'Ada', order: ['chatgpt', 'claude'] })
  for (const bad of [
    { botId: b.botId },
    { threadId: a.threadId },
    { replyTo: first.owner },
    { model: 'gemini' },
    { attachmentIds: ['file'] },
    { reviseRun: 42 },
    { reviseRun: '' },
  ]) {
    await assert.rejects(edit(app, target, first.id, 'Changed', bad))
  }
  assert.equal((await app.snapshot()).runs.length, 1)
  // A model enabled after the original request can answer its edit.
  assert.deepEqual(app.taskDetails(first.id).targets, [{ botId: a.botId, allowed: ['chatgpt', 'claude'] }])
  const next = await wait(app, await edit(app, target, first.id))
  assert.equal(next.stages[0].provider, 'chatgpt')
  const named = await wait(app, await edit(app, target, first.id, 'Named', { model: 'claude' }))
  assert.equal(named.stages[0].provider, 'claude')
  await app.action({ type: 'setRecall', runId: first.id, excluded: true })
  assert.deepEqual(app.taskDetails(next.id).targets, [])
  await assert.rejects(edit(app, target, next.id), /unavailable/)
})
test('revocation during a version stops fallback and resume until access returns', async (t) => {
  let calls = 0
  const gate = Promise.withResolvers()
  const app = fixture(t, async () => (++calls === 2 ? gate.promise : 'OK'))
  const a = await add(app),
    first = await wait(app, await send(app, a.threadId))
  const r = await edit(app, a, first.id)
  await wait(app, r, (d) => d.stages[0].attempts.length === 1)
  await app.action({ type: 'setRecall', runId: first.id, excluded: true })
  gate.reject(Object.assign(Error(), { code: 'quota' }))
  await wait(app, r, 'paused')
  assert.equal(calls, 2)
  await app.action({ type: 'resume', runId: r.runId })
  await wait(app, r, 'paused')
  assert.equal(calls, 2)
  await app.action({ type: 'setRecall', runId: first.id, excluded: false })
  await app.action({ type: 'resume', runId: r.runId })
  await wait(app, r)
  assert.equal(calls, 3)
})
test('edits never repeat a remote save or search or allow retries of refusals', async (t) => {
  const path = file(t),
    first = fixture(t, undefined, path)
  const a = await add(first),
    r = await wait(first, await send(first, a.threadId, 'Remember the original'))
  first.close()
  let fetches = 0
  const app = fixture(t, async () => fail('denied'), path, {
    env: {
      RGOS_OE_URL: 'https://engine.example',
      RGOS_OE_THREADS: JSON.stringify({ [a.threadId]: { workspace: 'ada', key: 'test-key' } }),
    },
    fetch: async () => {
      fetches++
      throw Error()
    },
  })
  const d = await wait(app, await edit(app, a, r.id, 'Remember my update'), 'error')
  assert.equal(fetches, 0)
  assert.deepEqual(
    d.stages[0].attempts.map((x) => x.outcome),
    ['denied', 'denied'],
  )
  assert.deepEqual(d.targets, [])
  await assert.rejects(edit(app, a, d.id), /unavailable/)
})
test('exclusions hide quoted revisions in full snapshots, deltas and activity until restored', async (t) => {
  const app = fixture(t),
    a = await add(app)
  const first = await wait(app, await send(app, a.threadId))
  const second = await wait(app, await edit(app, a, first.id))
  const third = await wait(app, await edit(app, a, second.id))
  const quoted = await wait(app, await send(app, a.threadId, 'Discuss', { replyTo: third.owner }))
  let before = await app.snapshot()
  for (const excluded of [true, false]) {
    await app.action({ type: 'setRecall', runId: first.id, excluded })
    const delta = await app.snapshot(before.cursor)
    assert.equal(delta.delta, true)
    before = await app.snapshot()
    for (const state of [delta, before]) {
      assert.equal(state.runs.length, 4)
      assert.equal(state.runs.find((r) => r.id === third.id).recallBlocked, excluded || undefined)
      assert.deepEqual(
        state.messages.find((m) => m.id === quoted.owner).context,
        excluded ? undefined : [third.owner],
      )
    }
    assert.equal(app.taskDetails(quoted.id).replyTo, excluded ? null : third.owner)
    assert.equal(app.taskDetails(quoted.id).targets.length, excluded ? 0 : 1)
  }
})
test('the latest completed model outcome accompanies, but never mutates, cached sign-in details for all bots', async (t) => {
  const signed = Object.freeze({ ready: true, reason: 'Signed in' })
  const cache = { claude: signed, chatgpt: signed }
  let limited = true
  const app = createRuntime({
    path: ':memory:',
    memoryOptions: { env: {} },
    availability: async () => cache,
    runWithFallback: (order, prompt, opts) =>
      runWithFallback(order, prompt, {
        ...opts,
        run: async (p) => (p === 'claude' && limited ? fail('quota') : 'done'),
      }),
  })
  t.after(() => app.close())
  const a = await add(app),
    b = await add(app, 'Ben')
  await wait(app, await send(app, a.threadId))
  const { providers } = await app.snapshot()
  assert.equal(providers.claude.ready, true)
  assert.equal(providers.claude.lastAttempt.outcome, 'quota')
  assert.equal(providers.chatgpt.lastAttempt.outcome, 'ok')
  assert.deepEqual(Object.keys(providers.claude.lastAttempt).sort(), ['ended', 'outcome'])
  limited = false
  await wait(app, await send(app, b.threadId))
  assert.equal((await app.snapshot()).providers.claude.lastAttempt.outcome, 'quota')
  app.releaseAllowance('claude', providers.claude.quotaHold.since)
  await wait(app, await send(app, b.threadId))
  assert.equal((await app.snapshot()).providers.claude.lastAttempt.outcome, 'ok')
  assert.equal(cache.claude.lastAttempt, undefined)
  assert.equal(cache.claude.quotaHold, undefined)
})

test('rate-limited work pauses until manual resume without guessing the next allowance reset', async (t) => {
  let limited = true
  const app = fixture(t, async () => (limited ? fail('rate') : 'Recovered'))
  const owner = await add(app)
  const started = await send(app, owner.threadId)
  const paused = await wait(app, started, 'paused')
  assert.deepEqual(
    paused.stages[0].attempts.map((a) => a.outcome),
    ['rate', 'rate'],
  )
  const note = (await app.snapshot()).messages.at(-1).text
  assert.match(note, /Rate limit/)
  assert.doesNotMatch(note, /allowance|reset|subscription|private diagnostic/i)
  limited = false
  await app.action({ type: 'resume', runId: started.runId })
  const done = await wait(app, started)
  assert.deepEqual(
    done.stages[0].attempts.map((a) => a.outcome),
    ['rate', 'rate', 'ok'],
  )
})
