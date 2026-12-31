import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { Worker } from 'node:worker_threads'
import { createWorkBoard, validateBoardInput } from './work-board.mjs'

const member = { workspace: 'studio:film', id: 'a', name: 'Kai' }
// Shared display labels do not confer ownership.
const peer = { ...member, id: 'b' }
const elsewhere = { ...member, workspace: 'other:film' }
const details = { project: 'Crème  Brûlée', title: 'Prepare designs' }
const claim = (change = {}) => ({ action: 'claim', ...details, requestId: randomUUID(), ...change })
const check = { action: 'check', ...details }
const mutate = (task, action, args = {}) => ({
  action,
  taskId: task.id,
  revision: task.revision,
  requestId: randomUUID(),
  ...args,
})
const update = (task, stage, evidence) => mutate(task, 'update', { stage, evidence })
const history = (task) => ({ action: 'history', taskId: task.id })
const list = { action: 'list' }
const rejected = (status = 400) => ({ expose: true, status, statusCode: status })
function fixture(t, durable = false) {
  const dir = durable ? mkdtempSync(join(tmpdir(), 'rgos-board-')) : null
  const path = dir ? join(dir, 'board.sqlite') : ':memory:'
  let db, board
  function restart() {
    if (db?.isOpen) db.close()
    db = new DatabaseSync(path)
    board = createWorkBoard(db)
  }
  t.after(() => {
    if (db?.isOpen) db.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })
  restart()
  return {
    path,
    restart,
    get db() {
      return db
    },
    act: (input, actor = member) => board.action(actor, input),
  }
}

test('project and title share an exact normalized key without losing display labels or crossing workspaces', (t) => {
  const f = fixture(t)
  assert.deepEqual(f.act(check), { task: null })
  const first = claim()
  const { task } = f.act(first)
  assert.deepEqual(task, {
    id: task.id,
    project: 'Crème Brûlée',
    title: 'Prepare designs',
    ownerId: 'a',
    owner: 'Kai',
    stage: 'active',
    agent: '',
    evidence: '',
    revision: 1,
    createdAt: task.createdAt,
    updatedAt: task.createdAt,
  })
  assert(Number.isSafeInteger(task.createdAt) && task.createdAt > 1e12)
  const same = { project: '  Cre\u0300me  BRÛLÉE  ', title: 'ＰＲＥＰＡＲＥ\u00a0   DESIGNS' }
  assert.deepEqual(f.act(claim(same), peer), { task, conflict: true })
  assert.deepEqual(f.act(claim()), { task, conflict: true })
  assert.deepEqual(f.act({ action: 'check', ...same }), { task })
  assert.deepEqual(f.act(first), { task, replayed: true })
  const other = f.act(claim({ project: 'Different' })).task
  assert.deepEqual(f.act(list), { tasks: [other, task], truncated: false })
  assert.deepEqual(f.act({ ...list, project: same.project }), { tasks: [task], truncated: false })
  assert.deepEqual(f.act({ ...list, project: 'Crème' }), { tasks: [], truncated: false })
  assert.deepEqual(f.act(history(task)), { events: [task] })
  assert.deepEqual(f.act(check, elsewhere), { task: null })
  assert.throws(() => f.act(history(task), elsewhere), rejected(404))
  assert.throws(() => f.act(update(task, 'blocked'), elsewhere), rejected(404))
  const independent = f.act(first, elsewhere)
  assert.notEqual(independent.task.id, task.id)
  assert.deepEqual(f.act(list, elsewhere), { tasks: [independent.task], truncated: false })
})

test('receipts survive restart, renaming, release and transfer without reacquiring stale work', (t) => {
  const f = fixture(t, true)
  const initial = claim()
  const first = f.act(initial).task
  const failed = f.act(initial, peer)
  assert.deepEqual(failed, { task: first, conflict: true })
  assert.throws(() => f.act({ ...initial, title: 'Unrelated' }), rejected(409))
  const who = { ...member, name: 'Updated name' }
  const blocked = update(first, 'blocked', 'Waiting on design')
  const second = f.act(blocked, who).task
  assert.equal(second.owner, who.name)
  assert.throws(() => f.act(update(first, 'done', 'Stale submission')), rejected(409))
  assert.throws(() => f.act(update(second, 'released'), peer), rejected(403))
  const third = f.act(update(second, 'released'), who).task
  assert.equal(third.ownerId, member.id)
  assert.throws(() => f.act(update(third, 'active')), rejected(409))
  assert.deepEqual(f.act(check), { task: third })
  f.restart()
  assert.deepEqual(f.act(initial, peer), { ...failed, replayed: true })
  assert.deepEqual(f.act(initial, who), { task: first, replayed: true })
  assert.deepEqual(f.act(blocked), { task: second, replayed: true })
  assert.deepEqual(f.act(check), { task: third })
  const fourth = f.act(claim(), peer).task
  assert.deepEqual(fourth, { ...first, ownerId: 'b', revision: 4, updatedAt: fourth.updatedAt })
  assert(fourth.updatedAt >= third.updatedAt)
  assert.throws(() => f.act(update(fourth, 'blocked')), rejected(403))
  f.restart()
  assert.deepEqual(f.act(history(first)), { events: [fourth, third, second, first] })
  assert.deepEqual(f.act(blocked), { task: second, replayed: true })
  assert.equal(f.db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.deepEqual(f.db.prepare('PRAGMA foreign_key_check').all(), [])
})

test('done requires explicit evidence, cannot be taken over, and can be reopened by its owner', (t) => {
  const { act } = fixture(t)
  const task = act(claim()).task
  const review = act(update(task, 'review', 'Old status')).task
  for (const empty of [undefined, '', '  \n   ', '\u200d']) {
    assert.throws(() => act(update(review, 'done', empty)), rejected())
  }
  const note = 'Delivered draft.\nhttps://example.invalid/art/4'
  const input = update(review, 'done', note)
  const done = act(input).task
  assert.equal(done.evidence, note)
  assert.deepEqual(act(claim(), peer), { task: done, conflict: true })
  assert.throws(() => act(update(done, 'active'), peer), rejected(403))
  const open = act(update(done, 'active')).task
  assert.equal(open.evidence, '')
  assert.equal(open.id, task.id)
  assert.deepEqual(act(input), { task: done, replayed: true })
  assert.deepEqual(act(history(task)), { events: [open, done, review, task] })
})

test('one agent reservation, explicit reset, no stale finishes or automatic completion', (t) => {
  const f = fixture(t, true)
  const first = f.act(claim()).task
  const send = mutate(first, 'dispatch', { agent: 'Mira  Design' })
  assert.throws(() => f.act(send, peer), rejected(403))
  assert.throws(() => f.act(mutate(first, 'finish')), rejected(409))
  assert.throws(() => f.act(update(first, 'working')), rejected())
  const working = f.act(send).task
  assert.equal(working.stage, 'working')
  assert.equal(working.agent, 'Mira  Design')
  assert.equal(working.revision, 2)
  const late = mutate(working, 'finish')
  assert.throws(() => f.act(late, peer), rejected(403))
  assert.throws(() => f.act({ ...send, requestId: randomUUID() }), rejected(409))
  assert.throws(() => f.act({ ...send, agent: 'Other' }), rejected(409))
  assert.throws(() => f.act(mutate(working, 'dispatch', { agent: 'Another' })), rejected(409))
  for (const stage of ['done', 'released', 'review'])
    assert.throws(() => f.act(update(working, stage, 'note')), rejected(409))
  const blocked = f.act(update(working, 'blocked', 'Check dates')).task
  assert.throws(() => f.act(late), rejected(409))
  assert.deepEqual(f.act(send), { task: working, replayed: true })
  const reset = f.act(update(blocked, 'active', '')).task
  assert.equal(reset.agent, '')
  const second = f.act(mutate(reset, 'dispatch', { agent: 'Lee' })).task
  const resetAgain = f.act(update(second, 'active')).task
  assert.equal(resetAgain.agent, '')
  const current = f.act(mutate(resetAgain, 'dispatch', { agent: 'Mira' })).task
  f.restart()
  assert.throws(() => f.act(late), rejected(409))
  const finish = mutate(current, 'finish')
  const review = f.act(finish).task
  assert.equal(review.stage, 'review')
  assert.equal(review.agent, 'Mira')
  assert.equal(review.revision, current.revision + 1)
  assert.equal(review.evidence, '')
  f.restart()
  assert.deepEqual(f.act(finish), { task: review, replayed: true })
  assert.throws(() => f.act(mutate(review, 'finish')), rejected(409))
  const done = f.act(update(review, 'done', 'Owner checked the final copy.')).task
  assert.equal(done.agent, 'Mira')
  assert.equal(f.act(history(done)).events.length, done.revision)
})

test('rejects unreviewed fields, malformed identity, invisible content and credential patterns before storage', (t) => {
  const f = fixture(t, true)
  const task = f.act(claim()).task
  const canary = 'sk-fixture_sensitive_never_written'
  const invalid = [
    null,
    [],
    'list',
    {},
    { action: 'delete', taskId: task.id },
    { ...list, workspace: member.workspace },
    { ...list, project: '' },
    { ...check, requestId: randomUUID() },
    { ...history(task), actor: 'member' },
    { action: 'history', taskId: 'unknown' },
    claim({ ownerId: 'b' }),
    claim({ owner: 'fake' }),
    claim({ requestId: 'unexpected' }),
    claim({ requestId: undefined }),
    claim({ project: 'A'.repeat(81) }),
    claim({ title: 'X'.repeat(181) }),
    claim({ title: '\t' }),
    claim({ title: 'one\nline' }),
    claim({ title: '\u202Ehidden' }),
    claim({ title: '\ud800' }),
    claim({ project: '\u200b' }),
    claim({ title: canary }),
    claim({ project: 'API key = fake' }),
    claim({ title: 'Ｂｅａｒｅｒ abc' }),
    { ...list, project: canary },
    { ...check, title: canary },
    { ...update(task, 'review'), revision: 0 },
    { ...update(task, 'review'), revision: 1.5 },
    update(task, 'active', true),
    update(task, 'done', 'x'.repeat(1001)),
    update(task, 'done', canary),
    update(task, 'done', 'https://user:example@example.invalid/path'),
    update(task, 'done', 'https://example.invalid/path?signature=hidden'),
    mutate(task, 'finish', { text: canary }),
    mutate(task, 'dispatch', { agent: ' '.repeat(64) }),
    mutate(task, 'dispatch', { agent: 'X'.repeat(65) }),
    mutate(task, 'dispatch', { agent: canary }),
    mutate(task, 'dispatch', { agent: 'Taylor', prompt: canary }),
  ]
  for (const input of invalid) {
    assert.throws(() => validateBoardInput(input), rejected())
    assert.throws(() => f.act(input), rejected())
  }
  for (const actor of [
    undefined,
    null,
    { ...member, id: '' },
    { ...member, id: 'X'.repeat(129) },
    { ...member, workspace: 'x'.repeat(258) },
  ]) {
    assert.throws(() => createWorkBoard(f.db).action(actor, list), rejected(403))
  }
  assert.throws(() => f.act(claim(), { ...member, name: canary }), rejected())
  assert.throws(() => f.act(claim(), { ...member, name: 'A'.repeat(61) }), rejected())
  assert.deepEqual(f.act(history(task)), { events: [task] })
  const boundary = {
    workspace: 'w'.repeat(128) + ':' + 't'.repeat(128),
    id: 'm'.repeat(128),
    name: 'Z'.repeat(60),
  }
  const max = f.act(claim({ project: 'X'.repeat(80), title: 'A'.repeat(180) }), boundary).task
  assert.equal(f.act(update(max, 'done', 'v'.repeat(1000)), boundary).task.evidence.length, 1000)
  f.db.close()
  assert(!readFileSync(f.path).includes(Buffer.from(canary)))
})

test('newest first, bounded workspace and project lists, exact lookup and durable older history', (t) => {
  const f = fixture(t)
  const first = f.act(claim()).task
  for (let i = 0; i < 199; i++) f.act(claim({ project: 'Film', title: 'Task ' + i }))
  assert.equal(f.act(list).truncated, false)
  const last = f.act(claim({ project: 'Film', title: 'Final task' })).task
  const page = f.act(list)
  assert(page.truncated)
  assert.equal(page.tasks.length, 200)
  assert.deepEqual(page.tasks[0], last)
  assert(!page.tasks.some((row) => row.id === first.id))
  assert.deepEqual(f.act({ ...list, project: 'film' }), { tasks: page.tasks, truncated: false })
  assert.deepEqual(f.act(check), { task: first })
  let next = first
  for (let i = 0; i < 60; i++) next = f.act(update(next, 'active', 'Status ' + i)).task
  assert.deepEqual(f.act(list).tasks[0], next)
  const { events } = f.act(history(first))
  assert.equal(events.length, 50)
  assert.equal(events.at(-1).revision, 12)
  assert.equal(f.db.prepare('SELECT count(*) n FROM work_events WHERE taskId=?').get(first.id).n, 61)
})

test('receipt and history commit together or roll back, caller still owns the connection', (t) => {
  const f = fixture(t)
  f.db.exec(
    "CREATE TRIGGER interrupt BEFORE INSERT ON work_receipts BEGIN SELECT RAISE(ABORT,'simulated failure'); END",
  )
  const input = claim()
  assert.throws(() => f.act(input), /simulated failure/)
  assert.deepEqual(f.act(check), { task: null })
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM work_events').get().n, 0)
  f.db.exec('DROP TRIGGER interrupt')
  const result = f.act(input)
  assert(!result.replayed)
  f.db.exec('BEGIN IMMEDIATE')
  assert.throws(() => f.act(list))
  assert.equal(f.db.isTransaction, true)
  f.db.exec('ROLLBACK')
  assert.deepEqual(f.act(input), { ...result, replayed: true })
})

// Use distinct native connections and start both synchronous actions from a
// barrier in separate threads. Promise.all alone would serialize JS callers.
async function race(path, commands) {
  const barrier = new SharedArrayBuffer(4)
  const gate = new Int32Array(barrier)
  const workers = commands.map(
    ([actor, input]) =>
      new Worker(
        `
    const { parentPort,workerData:d } = require('node:worker_threads')
    const { DatabaseSync } = require('node:sqlite')
    import(d.module).then(({createWorkBoard})=>{
      const db=new DatabaseSync(d.path)
      const board=createWorkBoard(db)
      parentPort.postMessage('ready')
      Atomics.wait(new Int32Array(d.barrier),0,0,5000)
      try { parentPort.postMessage(board.action(d.actor,d.input)) }
      catch (e) { parentPort.postMessage({status:e.status}) }
      finally { db.close() }
    })
  `,
        {
          eval: true,
          workerData: {
            path,
            actor,
            input,
            barrier,
            module: new URL('./work-board.mjs', import.meta.url).href,
          },
        },
      ),
  )
  try {
    const receive = (worker) =>
      new Promise((resolve, reject) => {
        worker.once('message', resolve)
        worker.once('error', reject)
      })
    assert.deepEqual(
      await Promise.all(workers.map(receive)),
      workers.map(() => 'ready'),
    )
    const results = Promise.all(workers.map(receive))
    Atomics.store(gate, 0, 1)
    Atomics.notify(gate, 0)
    return await results
  } finally {
    await Promise.all(workers.map((w) => w.terminate()))
  }
}

test(
  'simultaneous claims and dispatches are serialized across independent connections',
  { timeout: 15000 },
  async (t) => {
    const f = fixture(t, true)
    const competing = await race(f.path, [
      [member, claim()],
      [peer, claim({ title: 'PREPARE   DESIGNS' })],
    ])
    assert.equal(competing.filter((r) => r.conflict).length, 1)
    const { task } = competing.find((r) => !r.conflict)
    assert.deepEqual(competing.find((r) => r.conflict).task, task)
    assert.equal(f.act(list).tasks.length, 1)
    const owner = task.ownerId === peer.id ? peer : member
    const competingDispatches = await race(
      f.path,
      ['One', 'Two'].map((agent) => [owner, mutate(task, 'dispatch', { agent })]),
    )
    assert.equal(competingDispatches.filter((r) => r.status === 409).length, 1)
    const working = competingDispatches.find((r) => r.task).task
    assert.equal(working.stage, 'working')
    assert.equal(working.revision, 2)
    const finish = mutate(working, 'finish')
    const retried = await race(f.path, [
      [owner, finish],
      [owner, finish],
    ])
    assert.equal(retried.filter((r) => r.replayed).length, 1)
    assert.deepEqual(retried[0].task, retried[1].task)
    assert.equal(retried[0].task.stage, 'review')
    assert.equal(f.act(history(task)).events.length, 3)
  },
)
