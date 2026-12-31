import { test } from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate as flush } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'
import { createWorkService } from './work-service.mjs'

async function setup(t) {
  const work = createWorkService({ path: ':memory:' })
  const { scope } = work.status()
  const op = (action, input = {}) => work.action({ scope, action, ...input })
  const { task } = await op('claim', {
    project: 'Atlas',
    title: 'Prepare packaging',
    requestId: randomUUID(),
  })
  const gate = Promise.withResolvers()
  const calls = []
  const app = createRuntime({
    path: ':memory:',
    work,
    memoryOptions: { env: {} },
    availability: async () => ({}),
    runWithFallback: async (order, prompt) => {
      calls.push(prompt)
      return { provider: order[0], text: await gate.promise }
    },
  })
  const agent = await app.action({ type: 'createBot', name: 'Rue', order: ['claude'] })
  const peer = await app.action({ type: 'createBot', name: 'Second', order: ['claude'] })
  const send = (override = {}) => ({
    type: 'send',
    threadId: agent.threadId,
    requestId: randomUUID(),
    text: 'Prepare packaging\nPrivate direction',
    boardTask: { scope, id: task.id, revision: 1, agent: 'Rue', models: ['claude'], confirmed: true },
    ...override,
  })
  const current = async () => (await op('list')).tasks[0]
  t.after(() => {
    app.close()
    work.close()
  })
  return { app, task, op, current, gate, calls, send, agent, peer }
}
test('only one agent can start a board revision, and work requires a separate human review', async (t) => {
  const f = await setup(t)
  const msg = f.send()
  const run = await f.app.action(msg)
  await flush()
  assert.equal((await f.current()).stage, 'working')
  assert.equal((await f.current()).agent, 'Rue')
  assert.equal((await f.app.action(msg)).type, 'duplicate')
  const other = await f.app.action(
    f.send({ threadId: f.peer.threadId, boardTask: { ...msg.boardTask, agent: 'Second' } }),
  )
  await flush()
  assert.equal(f.calls.length, 1)
  assert.equal((await f.app.snapshot()).runs.find((e) => e.id === other.runId).status, 'error')
  assert.equal((await f.current()).stage, 'working')
  f.gate.resolve(
    JSON.stringify({ text: 'Private proposal', handoffs: [{ botId: f.peer.botId, task: 'repeat' }] }),
  )
  await flush()
  const state = await f.app.snapshot()
  const entry = state.runs.find((e) => e.id === run.runId)
  assert.equal(entry.status, 'done')
  assert.deepEqual(entry.boardTask, { sync: 'synced', started: true })
  assert.equal(entry.excluded, true)
  assert.ok(state.messages.some((item) => item.text === 'Private proposal'))
  assert.equal(f.calls.length, 1)
  const board = await f.current()
  assert.equal(board.stage, 'review')
  assert.doesNotMatch(
    JSON.stringify(await f.op('history', { taskId: board.id })),
    /Private proposal|Private direction/,
  )
  assert.equal((await f.app.action(msg)).type, 'duplicate')
  assert.equal((await f.current()).revision, board.revision)
})
test('a stale or unreviewed assignment cannot launch work in private chat or change another task', async (t) => {
  const f = await setup(t)
  const msg = f.send()
  const group = await f.app.action({
    type: 'createGroup',
    botIds: [f.agent.botId, f.peer.botId],
    title: 'Design',
  })
  for (const patch of [
    { threadId: group.threadId },
    { threadId: f.peer.threadId },
    { replyTo: 'x' },
    { vision: {} },
    { teamProject: {} },
    { type: 'compare' },
    ...[
      { scope: 'wrong' },
      { models: ['chatgpt'] },
      { confirmed: false },
      { agent: 'Stale name' },
      { revision: -1 },
    ].map((update) => ({ boardTask: { ...msg.boardTask, ...update } })),
  ]) {
    await assert.rejects(f.app.action({ ...msg, ...patch }))
  }
  assert.equal((await f.app.snapshot()).runs.length, 0)
  await f.op('update', {
    taskId: f.task.id,
    requestId: randomUUID(),
    revision: 1,
    stage: 'done',
    evidence: 'Review receipt',
  })
  await f.app.action(msg)
  await flush()
  assert.equal(f.calls.length, 0)
  assert.equal((await f.current()).stage, 'done')
})
test('a retired board cannot dispatch a bot even with a matching scope and task revision', async (t) => {
  const scope = randomUUID()
  let writes = 0
  const app = createRuntime({
    path: ':memory:',
    work: {
      status: () => ({ mode: 'shared', workspace: 'local:tasks', scope }),
      action: async () => writes++,
    },
    memoryOptions: { env: {} },
    availability: async () => ({}),
    runWithFallback: async () => writes++,
  })
  t.after(() => app.close())
  const { threadId } = await app.action({ type: 'createBot', name: 'Rue', order: ['claude'] })
  await assert.rejects(
    app.action({
      type: 'send',
      requestId: randomUUID(),
      threadId,
      text: 'Old task',
      boardTask: { scope, id: randomUUID(), revision: 1, agent: 'Rue', models: ['claude'], confirmed: true },
    }),
    /board changed/i,
  )
  assert.equal((await app.snapshot()).runs.length, 0)
  assert.equal(writes, 0)
})

test('manual reassignment during work prevents a late reply from changing the board', async (t) => {
  const f = await setup(t)
  await f.app.action(f.send())
  await flush()
  await f.op('update', {
    taskId: f.task.id,
    requestId: randomUUID(),
    revision: 2,
    stage: 'blocked',
    evidence: 'Waiting on access',
  })
  f.gate.resolve('Draft result')
  await flush()
  assert.equal((await f.current()).stage, 'blocked')
  assert.equal((await f.current()).evidence, 'Waiting on access')
})
test('stopping a running task marks it blocked and does not write the response', async (t) => {
  const f = await setup(t)
  const { runId } = await f.app.action(f.send())
  await flush()
  await f.app.action({ type: 'stop', runId })
  f.gate.resolve('Late result')
  await flush()
  assert.equal((await f.current()).stage, 'blocked')
  assert.doesNotMatch(JSON.stringify(await f.app.snapshot()), /Late result/)
})
