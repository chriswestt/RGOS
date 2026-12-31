import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setImmediate as flush } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'
import { createWorkService } from './work-service.mjs'

// Delays affect only the runtime's board connection. Direct board reads and
// edits simulate another device while the original receipt is in transit.
async function fixture(t, { intercept, answer, persistent = false } = {}) {
  const dir = persistent && mkdtempSync(join(tmpdir(), 'rgos-reservation-'))
  const path = (name) => (dir ? join(dir, name) : ':memory:')
  const calls = []
  const dispatches = []
  let service, app
  function start() {
    service = createWorkService({ path: path('tasks.sqlite') })
    const board = service
    app = createRuntime({
      path: path('chat.sqlite'),
      work: {
        status: board.status,
        action(command, signal) {
          if (command.action === 'dispatch') dispatches.push(command.requestId)
          const submit = () => board.action(command, signal)
          return intercept ? intercept(command, submit) : submit()
        },
      },
      memoryOptions: { env: {} },
      availability: async () => ({}),
      runWithFallback: async (order, prompt) => {
        calls.push(prompt)
        return { provider: order[0], text: answer ? await answer(calls.length) : 'Private draft' }
      },
    })
  }
  function close() {
    app.close()
    service.close()
  }
  start()
  t.after(() => {
    close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })
  const { threadId, botId } = await app.action({ type: 'createBot', name: 'Rue', order: ['claude'] })
  const board = (input) => service.action({ scope: service.status().scope, ...input })
  const { task } = await board({
    action: 'claim',
    project: 'Atlas',
    title: 'Prepare labels',
    requestId: randomUUID(),
  })
  const approval = {
    scope: service.status().scope,
    id: task.id,
    revision: task.revision,
    agent: 'Rue',
    models: ['claude'],
    confirmed: true,
  }
  const send = (extra = {}) =>
    app.action({
      type: 'send',
      requestId: randomUUID(),
      threadId,
      text: 'Atlas · Prepare labels\nPrivate instructions',
      boardTask: approval,
      ...extra,
    })
  return {
    calls,
    dispatches,
    botId,
    send,
    get app() {
      return app
    },
    restart() {
      close()
      start()
    },
    run: async (id) => (await app.snapshot()).runs.find((run) => run.id === id),
    history: async () => (await board({ action: 'history', taskId: task.id })).events.map((e) => e.stage),
    change: (revision, input) => board({ taskId: task.id, revision, requestId: randomUUID(), ...input }),
  }
}

const unavailable = () => Object.assign(Error('Lost receipt'), { status: 503 })

test('Stop before a failed reservation returns never starts a new dispatch attempt', async (t) => {
  const gate = Promise.withResolvers()
  let first = true
  const f = await fixture(t, {
    async intercept(input, submit) {
      if (input.action === 'dispatch' && first) {
        first = false
        await gate.promise
        throw unavailable()
      }
      return submit()
    },
  })
  const { runId } = await f.send()
  assert.equal(f.dispatches.length, 1)
  await f.app.action({ type: 'stop', runId })
  gate.resolve()
  await flush()
  assert.equal(f.dispatches.length, 1)
  assert.deepEqual(await f.history(), ['active'])
  assert.equal((await f.run(runId)).status, 'stopped')
  assert.equal(f.calls.length, 0)
})

test('a delayed reservation accepted before Stop is settled and visible to incremental clients', async (t) => {
  const receipt = Promise.withResolvers()
  const f = await fixture(t, {
    async intercept(input, submit) {
      const result = await submit()
      if (input.action === 'dispatch') await receipt.promise
      return result
    },
  })
  const { runId } = await f.send()
  assert.deepEqual(await f.history(), ['working', 'active'])
  await f.app.action({ type: 'stop', runId })
  const { cursor } = await f.app.snapshot()
  receipt.resolve()
  await flush()
  assert.deepEqual(await f.history(), ['blocked', 'working', 'active'])
  assert.equal(f.calls.length, 0)
  const update = (await f.app.snapshot(cursor)).runs.find((run) => run.id === runId)
  assert.equal(update?.status, 'stopped')
  assert.deepEqual(update.boardTask, { sync: 'synced', started: true })
})

test('lost reservation receipt and quota resume reuse one exact reservation', async (t) => {
  let lost = true
  const f = await fixture(t, {
    async intercept(input, submit) {
      const result = await submit()
      if (input.action === 'dispatch' && lost) {
        lost = false
        throw unavailable()
      }
      return result
    },
    answer(count) {
      if (count === 1) throw Object.assign(Error(), { code: 'quota' })
      return 'Draft after reset'
    },
  })
  const { runId } = await f.send()
  await flush()
  assert.equal((await f.run(runId)).status, 'paused')
  assert.deepEqual(await f.history(), ['working', 'active'])
  await f.app.action({ type: 'resume', runId })
  await flush()
  assert.equal((await f.run(runId)).status, 'done')
  assert.equal(f.dispatches.length, 3)
  assert.equal(new Set(f.dispatches).size, 1)
  assert.deepEqual(await f.history(), ['review', 'working', 'active'])
  assert.equal(f.calls.length, 2)
})

test('a replayed receipt cannot resume or block a newer reservation with identical owner and bot', async (t) => {
  const f = await fixture(t, {
    answer() {
      throw Object.assign(Error(), { code: 'quota' })
    },
  })
  const { runId } = await f.send()
  await flush()
  assert.equal((await f.run(runId)).status, 'paused')
  await f.change(2, { action: 'update', stage: 'active' })
  await f.change(3, { action: 'dispatch', agent: 'Rue' })
  await f.app.action({ type: 'resume', runId })
  await flush()
  const run = await f.run(runId)
  assert.equal(run.status, 'error')
  assert.equal(run.boardTask.sync, 'check')
  assert.equal(f.calls.length, 1)
  assert.deepEqual(await f.history(), ['working', 'active', 'working', 'active'])
})

test('a stopped or stale queued assignment cannot dispatch after the preceding chat turn', async (t) => {
  const reply = Promise.withResolvers()
  const f = await fixture(t, { answer: () => reply.promise })
  await f.send({ boardTask: undefined, text: 'Unrelated earlier request' })
  const stopped = await f.send()
  const stale = await f.send()
  assert.equal((await f.run(stopped.runId)).queued, true)
  assert.equal((await f.run(stale.runId)).queued, true)
  await f.app.action({ type: 'stop', runId: stopped.runId })
  assert.equal(f.dispatches.length, 0)
  await f.change(1, { action: 'update', stage: 'blocked' })
  await f.change(2, { action: 'update', stage: 'active' })
  reply.resolve('Unrelated response')
  await flush()
  assert.equal((await f.run(stopped.runId)).status, 'stopped')
  assert.equal((await f.run(stale.runId)).status, 'error')
  assert.equal(f.calls.length, 1)
  assert.deepEqual(await f.history(), ['active', 'blocked', 'active'])
})

async function pendingCheck(t) {
  const gate = Promise.withResolvers()
  const f = await fixture(t, {
    async intercept(input, submit) {
      if (input.action === 'history') await gate.promise
      return submit()
    },
  })
  const { runId } = await f.send()
  await flush()
  assert.deepEqual(await f.history(), ['working', 'active'])
  return { f, runId, gate }
}

test('provider changes during the live ownership check cannot launch an unapproved model', async (t) => {
  const { f, runId, gate } = await pendingCheck(t)
  await f.app.action({ type: 'updateBot', botId: f.botId, name: 'Rue', order: ['claude', 'gemini'] })
  gate.resolve()
  await flush()
  assert.equal(f.calls.length, 0)
  assert.equal((await f.run(runId)).status, 'error')
  assert.deepEqual(await f.history(), ['blocked', 'working', 'active'])
})

test('an account switch pauses work during reservation and Stop blocks that exact revision', async (t) => {
  const { f, runId, gate } = await pendingCheck(t)
  f.app.subscriptionChanged('claude')
  gate.resolve()
  await flush()
  assert.equal((await f.run(runId)).status, 'paused')
  assert.deepEqual(await f.history(), ['working', 'active'])
  await f.app.action({ type: 'stop', runId })
  assert.deepEqual(await f.history(), ['blocked', 'working', 'active'])
  assert.equal((await f.run(runId)).status, 'stopped')
  assert.equal(f.calls.length, 0)
})

test('full worker restart cannot replay a running or queued assignment in a new board scope', async (t) => {
  const answer = Promise.withResolvers()
  const f = await fixture(t, { persistent: true, answer: () => answer.promise })
  const active = await f.send()
  const queued = await f.send()
  await flush()
  assert.equal(f.calls.length, 1)
  assert.equal((await f.run(queued.runId)).queued, true)
  f.restart()
  answer.resolve('Late output after restart')
  await flush()
  for (const { runId } of [active, queued]) {
    assert.equal((await f.run(runId)).status, 'error')
    assert.equal((await f.run(runId)).boardTask.sync, 'check')
    const failure = (await f.app.snapshot()).messages.find((row) => row.runId === runId && row.botId)
    assert.match(failure.text, /Open Team tasks/)
    await assert.rejects(f.app.action({ type: 'resume', runId }))
  }
  assert.equal(f.calls.length, 1)
  assert.equal(f.dispatches.length, 1)
  assert.deepEqual(await f.history(), ['working', 'active'])
  assert.doesNotMatch(JSON.stringify(await f.app.snapshot()), /Late output after restart/)
})

test('including a board reply in recall cannot turn a revision into an unguarded rerun', async (t) => {
  const f = await fixture(t)
  const { runId } = await f.send()
  await flush()
  assert.equal((await f.run(runId)).status, 'done')
  await f.app.action({ type: 'setRecall', runId, excluded: false })
  assert.deepEqual(f.app.taskDetails(runId).targets, [])
  await assert.rejects(f.send({ boardTask: undefined, botId: f.botId, reviseRun: runId }))
  assert.deepEqual(await f.history(), ['review', 'working', 'active'])
  assert.equal(f.calls.length, 1)
})
