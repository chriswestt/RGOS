import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createApp } from './http.mjs'
import { createRuntime } from './runtime.mjs'
import { createWorkBoard } from './work-board.mjs'
import { createWorkService } from './work-service.mjs'

const owner = { id: 'owner', workspace: 'local:tasks', name: 'You' }
const claim = () => ({
  action: 'claim',
  project: 'Website',
  title: 'Design the hero',
  requestId: randomUUID(),
})
const legacy = { origin: 'https://retired.invalid', workspace: 'retired:tasks', key: randomUUID() }

async function client(t) {
  const work = createWorkService({ path: ':memory:' })
  const runtime = createRuntime({
    path: ':memory:',
    availability: async () => ({}),
    memoryOptions: { env: {} },
    work,
    runWithFallback: async () => assert.fail('Unexpected model call'),
  })
  const app = createApp({ runtime, work, subscribe: () => () => {}, push: { publicKey: null } })
  t.after(() => {
    app.close()
    app.closeAllConnections()
    runtime.close()
    work.close()
  })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  const url = 'http://127.0.0.1:' + app.address().port
  const csrf = (await (await fetch(url + '/api/state')).json()).csrf
  const status = await (await fetch(url + '/api/team-tasks')).json()
  const post = async (input, token = csrf) =>
    fetch(url + '/api/team-tasks', {
      method: 'POST',
      headers: { Origin: url, 'Content-Type': 'application/json', 'X-CSRF-Token': token },
      body: JSON.stringify({ scope: status.scope, ...input }),
    })
  return { post, status }
}

test('independent installations keep separate boards and receipts, even for identical requests', async (t) => {
  const a = await client(t)
  const b = await client(t)
  assert.equal(a.status.mode, 'local')
  assert.equal(a.status.workspace, owner.workspace)
  assert.notEqual(a.status.scope, b.status.scope)
  const first = claim()
  assert.equal((await a.post(first, 'no')).status, 403)
  assert.equal((await b.post({ ...first, scope: a.status.scope })).status, 409)
  const { task, member } = await (await a.post(first)).json()
  assert.deepEqual(member, owner)
  assert.deepEqual((await (await b.post({ action: 'list' })).json()).tasks, [])
  assert.equal((await b.post({ action: 'history', taskId: task.id })).status, 404)
  assert.notEqual((await (await b.post(first)).json()).task.id, task.id)
  const other = await (await a.post({ ...claim(), title: 'DESIGN  THE HERO' })).json()
  assert.deepEqual(other, { member: owner, task, conflict: true })
  for (const change of [{ workspace: legacy.workspace }, { member: owner }, { origin: legacy.origin }]) {
    assert.equal((await a.post({ action: 'list', ...change })).status, 400)
  }
  for (const action of ['dispatch', 'finish', 'invite', 'connect']) {
    assert.equal((await a.post({ action })).status, 403)
  }
  const board = await (await a.post({ action: 'list' })).json()
  assert.deepEqual(board, { member: owner, tasks: [task], truncated: false })
})

test('legacy connection settings cannot route requests out or import another workspace on upgrade', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-local-board-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'tasks.sqlite')
  const first = claim()
  const db = new DatabaseSync(path)
  const board = createWorkBoard(db)
  const local = board.action(owner, first).task
  const other = { id: 'other', workspace: legacy.workspace, name: 'Other' }
  const foreign = board.action(other, first).task
  db.close()

  const previous = process.env.RGOS_WORK_BOARD
  process.env.RGOS_WORK_BOARD = JSON.stringify(legacy)
  t.after(() => {
    if (previous === undefined) delete process.env.RGOS_WORK_BOARD
    else process.env.RGOS_WORK_BOARD = previous
  })
  const network = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'))
  let previousScope
  for (const settings of [JSON.stringify(legacy), 'invalid']) {
    const work = createWorkService({ path, env: { RGOS_WORK_BOARD: settings }, fetch: network })
    try {
      const { scope } = work.status()
      assert.deepEqual(work.status(), { mode: 'local', workspace: owner.workspace, scope })
      assert.notEqual(scope, previousScope)
      const list = { action: 'list', scope }
      await assert.rejects(work.action({ ...list, scope: previousScope }), { status: 409 })
      assert.deepEqual(await work.action(list), { member: owner, tasks: [local], truncated: false })
      assert.deepEqual(await work.action({ ...first, scope }), { member: owner, task: local, replayed: true })
      await assert.rejects(work.action({ action: 'history', scope, taskId: foreign.id }), { status: 404 })
      previousScope = scope
    } finally {
      work.close()
    }
  }
  assert.equal(network.mock.callCount(), 0)
  const reopened = new DatabaseSync(path)
  try {
    assert.deepEqual(createWorkBoard(reopened).action(other, { action: 'list' }).tasks, [foreign])
  } finally {
    reopened.close()
  }
})

test('cancelled commands, closed storage and unreadable databases cannot trigger fallback writes', async (t) => {
  const work = createWorkService({ path: ':memory:' })
  const { scope } = work.status()
  await assert.rejects(work.action({ ...claim(), scope }, AbortSignal.abort()), { name: 'AbortError' })
  assert.deepEqual((await work.action({ scope, action: 'list' })).tasks, [])
  work.close()
  assert.equal(work.status().mode, 'unavailable')
  await assert.rejects(work.action({ ...claim(), scope }), { status: 503 })
  const dir = mkdtempSync(join(tmpdir(), 'rgos-unavailable-board-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const unavailable = createWorkService({ path: dir })
  assert.equal(unavailable.status().mode, 'unavailable')
  await assert.rejects(unavailable.action({ ...claim(), scope: unavailable.status().scope }), { status: 503 })
  unavailable.close()
})
