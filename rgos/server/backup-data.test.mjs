import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import {
  cpSync,
  chmodSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createAttachments } from './attachments.mjs'
import { snapshotData, verifyData } from './backup-data.mjs'
import { createRuntime } from './runtime.mjs'
import { createWorkBoard } from './work-board.mjs'
import { createWorkService } from './work-service.mjs'

const chat = (dir) => join(dir, 'chat.sqlite')
const board = (dir) => join(dir, 'tasks.sqlite')
function dbAt(path, fn) {
  const db = new DatabaseSync(path)
  try {
    return fn(db)
  } finally {
    db.close()
  }
}
function temp(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-db-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}
function worker(t, directory = temp(t)) {
  const attachments = createAttachments({
    directory,
    storage: { status: () => ({ state: 'ok', freeBytes: 8 * 2 ** 30 }) },
  })
  const work = createWorkService({ path: board(directory) })
  const calls = []
  const app = createRuntime({
    path: chat(directory),
    work,
    attachments,
    availability: async () => ({}),
    memoryOptions: { env: {} },
    runWithFallback: async (...args) => {
      calls.push(args)
      return new Promise(() => {})
    },
  })
  const close = () => {
    app.close()
    attachments.close()
    work.close()
  }
  t.after(close)
  return { directory, app, work, attachments, close, calls }
}
async function upload(files, name, isOverlay = false) {
  const req = Readable.from([
    isOverlay ? Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex') : Buffer.from('bound'),
  ])
  req.complete = true
  req.headers = { 'x-rgos-name': name, ...(isOverlay && { 'x-rgos-purpose': 'studio' }) }
  req.headersDistinct = { 'x-rgos-name': [name] }
  return files.upload(req, () => true)
}
const profile = {
  type: 'createBot',
  name: 'Nova',
  order: ['claude'],
  roleTitle: 'Editor',
  appearance: { confirmed: true, version: null, color: '#763ded', shape: 'Hexagon' },
}
const task = () => ({ action: 'claim', project: 'Atlas', title: 'Package design', requestId: randomUUID() })

test('live snapshot includes bound files, roles, documents, local tasks and recall rules, excluding device and upload secrets', async (t) => {
  const { directory, app, work, attachments } = worker(t),
    dest = temp(t)
  const { threadId } = await app.action(profile)
  const { scope, key } = app.localDraftKey()
  const session = { key: 'test', valid: () => true, signal: new AbortController().signal }
  const { token } = await app.importMemory(
    {
      action: 'review',
      source: 'Claude',
      threadIds: [threadId],
      notes: [{ kind: 'project', text: 'Launch the tulips in May.' }],
    },
    session,
  )
  await app.importMemory({ action: 'approve', approved: true, token }, session)
  const imported = dbAt(
    chat(directory),
    (db) => db.prepare('SELECT runId FROM import_permissions').get().runId,
  )
  await app.action({ type: 'setRecall', runId: imported, excluded: true })
  const { document } = app.documents({
    action: 'save',
    threadId,
    id: null,
    expected: 0,
    requestId: randomUUID(),
    name: 'Launch',
    text: 'Prepare posters.',
  })
  const claim = task()
  await work.action({ ...claim, scope: work.status().scope })
  dbAt(board(directory), (db) =>
    createWorkBoard(db).action(
      { workspace: 'retired:space', id: 'owner', name: 'You' },
      { ...task(), title: 'Do not migrate this task' },
    ),
  )
  const { id, size } = await upload(attachments, 'keep.txt')
  const pending = await upload(attachments, 'unshared-name.txt')
  const overlay = await upload(attachments, 'unfinished-overlay.png', true)
  await app.action({
    type: 'send',
    threadId,
    requestId: randomUUID(),
    text: 'Review this file.',
    attachmentIds: [id],
  })
  await setImmediate()
  const snapshot = await snapshotData(directory, dest)
  assert.deepEqual(snapshot, {
    attachments: [{ id, size }],
    stats: { bots: 1, messages: 3, attachments: 1, tasks: 1, routines: 0, notes: 1 },
  })
  assert.deepEqual(readdirSync(dest).sort(), ['chat.sqlite', 'tasks.sqlite'])
  const bytes = readFileSync(chat(dest))
  for (const marker of [scope, key, pending.id, pending.name, overlay.id, overlay.name])
    assert(!bytes.includes(marker))
  assert(!readFileSync(board(dest)).includes('Do not migrate this task'))
  assert.equal(app.localDraftKey().key, key)
  assert.equal(
    dbAt(chat(directory), (db) => db.prepare('SELECT COUNT(*) AS c FROM attachments').get().c),
    3,
  )
  assert.deepEqual(verifyData(dest, { restore: false }), snapshot)
  assert.deepEqual(readFileSync(chat(dest)), bytes)
  assert.deepEqual(verifyData(dest, { restore: true }), snapshot)
  dbAt(chat(dest), (db) => {
    assert.equal(db.prepare('SELECT runId FROM recall_exclusions').get().runId, imported)
    assert.equal(db.prepare('SELECT state FROM jobs').get().state, 'paused')
  })
  const restored = worker(t, dest)
  assert.notEqual(restored.app.localDraftKey().key, key)
  const state = await restored.app.snapshot()
  assert.equal(state.bots[0].roleTitle, profile.roleTitle)
  assert.equal(state.bots[0].appearance.shape, 'Hexagon')
  assert.equal(
    restored.app.documents({ action: 'read', threadId, id: document.id }).document.text,
    'Prepare posters.',
  )
  await restored.work.action({ ...claim, scope: restored.work.status().scope })
  assert.equal(
    dbAt(board(dest), (db) => db.prepare('SELECT COUNT(*) AS c FROM work_events').get().c),
    1,
  )
  assert.equal(restored.calls.length, 0)
})

test('restoring never replays a scheduled send, pending board update, call, or draft', async (t) => {
  const { directory, app } = worker(t),
    dest = temp(t)
  const { threadId } = await app.action(profile)
  await app.action({
    type: 'saveRoutine',
    requestId: randomUUID(),
    threadId,
    models: profile.order,
    confirmed: true,
    title: 'Daily edit',
    prompt: 'Check the clips.',
    frequency: 'daily',
    time: '12:00',
    timezone: 'UTC',
  })
  const { runId } = await app.action({
    type: 'send',
    threadId,
    requestId: randomUUID(),
    text: 'Draft the poster.',
  })
  await setImmediate()
  dbAt(chat(directory), (db) => {
    db.exec(`UPDATE routines SET nextAt=1;
      INSERT INTO routine_history SELECT id,'2001-01-01',1,'deferred',revision,NULL FROM routines;
      INSERT INTO board_runs SELECT id,'{"scope":"old"}','dispatch','finish',1,'pending' FROM runs;
      INSERT INTO gmail_drafts SELECT messageId,'draft','saving',1 FROM jobs;
      INSERT INTO postiz_plans SELECT messageId,'[]','ready','[]' FROM jobs;
      INSERT INTO agent_actions SELECT messageId,1,'computer_run','act','Ran a command',1 FROM jobs;
      INSERT INTO agent_actions SELECT messageId,2,'update','read','Checking.',1 FROM jobs;
      INSERT INTO agent_update_times SELECT messageId,2,1234 FROM jobs;
      INSERT INTO agent_approvals SELECT messageId,'Pay the invoice','','["STRIPE_SECRET_KEY"]',NULL,'ready',NULL FROM jobs;
      INSERT INTO agent_grants VALUES ('request','bot','["STRIPE_SECRET_KEY"]','Pay the invoice');
      INSERT INTO call_receipts SELECT 'call',id,'outbound','Customer','private','account','receipt','starting',1 FROM threads;`)
  })
  await snapshotData(directory, dest)
  verifyData(dest, { restore: false })
  assert.equal(
    dbAt(chat(dest), (db) => db.prepare('SELECT paused FROM routines').get().paused),
    0,
  )
  // A backup from before Postiz support restores the same way.
  const older = dest + '-older'
  cpSync(dest, older, { recursive: true })
  t.after(() => rmSync(older, { recursive: true, force: true }))
  dbAt(chat(older), (db) =>
    db.exec('DROP TABLE postiz_plans; DROP TABLE agent_update_times; DROP TABLE agent_actions; DROP TABLE agent_approvals; DROP TABLE agent_grants; DROP TABLE agent_settings'),
  )
  verifyData(older, { restore: true })
  verifyData(dest, { restore: true })
  dbAt(chat(dest), (db) => {
    assert.deepEqual(
      { ...db.prepare('SELECT paused,nextAt FROM routines').get() },
      { paused: 1, nextAt: null },
    )
    assert.equal(db.prepare('SELECT reason FROM routine_history').get().reason, 'missed')
    assert.equal(db.prepare('SELECT sync FROM board_runs').get().sync, 'check')
    assert.equal(db.prepare('SELECT status FROM runs WHERE id=?').get(runId).status, 'paused')
    assert.equal(db.prepare('SELECT status FROM gmail_drafts').get().status, 'unknown')
    // A restored copy must never offer to post something a second time.
    assert.equal(db.prepare('SELECT status FROM postiz_plans').get().status, 'dismissed')
    assert.equal(db.prepare('SELECT status FROM agent_approvals').get().status, 'dismissed')
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM agent_grants').get().n, 0)
    assert.equal(db.prepare('SELECT summary FROM agent_actions WHERE seq=1').get().summary, 'Ran a command')
    assert.equal(db.prepare('SELECT sentAt FROM agent_update_times').get().sentAt, 1234)
    assert.deepEqual(
      { ...db.prepare('SELECT remoteId,state FROM call_receipts').get() },
      { remoteId: 'receipt', state: 'unknown' },
    )
  })
  const restored = worker(t, dest)
  let sends = 0
  await restored.app.tick(() => {
    sends++
  })
  await setImmediate()
  assert.equal(sends, 0)
  assert.equal(restored.calls.length, 0)
  assert.equal(
    dbAt(chat(directory), (db) => db.prepare('SELECT sync FROM board_runs').get().sync),
    'pending',
  )
})

test('closed read-only databases without WAL sidecars retain retired-context exclusions without old routes', async (t) => {
  const { directory, app, close } = worker(t),
    dest = temp(t)
  const { threadId } = await app.action(profile)
  const { runId } = await app.action({
    type: 'send',
    threadId,
    requestId: randomUUID(),
    text: 'Historical exchange',
  })
  await setImmediate()
  close()
  dbAt(chat(directory), (db) =>
    db.exec(`
    CREATE TABLE team_auto(runId TEXT PRIMARY KEY, scope TEXT, sources TEXT, tasks TEXT, boardUnavailable INTEGER);
    INSERT INTO team_auto SELECT id,'retired-scope','["old-source"]','[]',0 FROM runs;
    CREATE TABLE team_sync_preferences(id INTEGER PRIMARY KEY, route TEXT, enabled INTEGER);
    INSERT INTO team_sync_preferences VALUES(1,'retired-destination',1);
    CREATE TABLE team_deliveries(runId TEXT PRIMARY KEY, state TEXT);
    INSERT INTO team_deliveries SELECT id,'pending' FROM runs;`),
  )
  const before = readFileSync(chat(directory))
  chmodSync(chat(directory), 0o400)
  chmodSync(board(directory), 0o400)
  chmodSync(directory, 0o500)
  try {
    await snapshotData(directory, dest)
  } finally {
    chmodSync(directory, 0o700)
  }
  // Big uploads keep their unfinished parts in a folder of their own.
  assert.deepEqual(
    readdirSync(directory)
      .filter((name) => name !== 'uploads')
      .sort(),
    ['attachments', 'chat.sqlite', 'tasks.sqlite'],
  )
  assert.deepEqual(readFileSync(chat(directory)), before)
  for (const marker of ['retired-scope', 'old-source', 'retired-destination', 'team_deliveries'])
    assert(!readFileSync(chat(dest)).includes(marker))
  assert.equal(
    dbAt(chat(dest), (db) => db.prepare('SELECT runId FROM team_requests').get().runId),
    runId,
  )
  const restored = worker(t, dest)
  await restored.app.action({ type: 'stop', runId })
  await assert.rejects(restored.app.action({ type: 'setRecall', runId, excluded: false }), /retired source/)
})

test('the hosted read-only backup mount can read both active WAL files', async (t) => {
  const { directory, app, work } = worker(t)
  await app.action(profile)
  await work.action({ ...task(), scope: work.status().scope })
  const files = readdirSync(directory).filter((name) => !['attachments', 'uploads'].includes(name))
  assert(files.includes('chat.sqlite-wal') && files.includes('tasks.sqlite-wal'))
  try {
    for (const file of files) chmodSync(join(directory, file), 0o400)
    chmodSync(directory, 0o500)
    const { stats } = await snapshotData(directory, temp(t))
    assert.equal(stats.bots, 1)
    assert.equal(stats.tasks, 1)
  } finally {
    chmodSync(directory, 0o700)
    for (const file of files) chmodSync(join(directory, file), 0o600)
  }
})

test('writes to either live database during the snapshot abort the entire capture', async (t) => {
  const { directory, app, work } = worker(t)
  for (const write of [
    () => app.action(profile),
    () => work.action({ ...task(), scope: work.status().scope }),
  ]) {
    const attempt = snapshotData(directory, temp(t))
    await write()
    await assert.rejects(attempt, /data changed/)
  }
})

test('refuses linked live databases or sidecars, missing stores, and nonempty output', async (t) => {
  const { directory, close } = worker(t)
  const dest = temp(t)
  await assert.rejects(snapshotData(directory, directory))
  close()
  symlinkSync(chat(directory), chat(directory) + '-wal')
  await assert.rejects(snapshotData(directory, dest))
  renameSync(chat(directory) + '-wal', join(directory, 'unused-link'))
  const outside = join(temp(t), 'other')
  renameSync(board(directory), outside)
  await assert.rejects(snapshotData(directory, dest))
  symlinkSync(outside, board(directory))
  await assert.rejects(snapshotData(directory, dest))
  renameSync(board(directory), join(directory, 'unused-board'))
  linkSync(outside, board(directory))
  await assert.rejects(snapshotData(directory, dest))
  assert.deepEqual(readdirSync(dest), [])
})

test('verification rejects a missing schema, invalid foreign keys, hidden state, unsafe IDs and sidecars', async (t) => {
  const { directory, app, close } = worker(t),
    dest = temp(t)
  const { threadId } = await app.action(profile)
  await app.action({ type: 'send', threadId, requestId: randomUUID(), text: 'Check it.' })
  await setImmediate()
  close()
  await snapshotData(directory, dest)
  const original = readFileSync(chat(dest))
  for (const sql of [
    'DROP TABLE document_versions',
    'DROP TABLE bot_roles; CREATE TABLE bot_roles(botId TEXT,title TEXT)',
    "PRAGMA foreign_keys=OFF; UPDATE messages SET threadId='missing'",
    'CREATE TABLE device_drafts(key TEXT)',
    'ALTER TABLE bots ADD COLUMN api_key TEXT',
    'CREATE TRIGGER replay AFTER UPDATE ON runs BEGIN DELETE FROM bots; END',
    'CREATE VIEW profile AS SELECT * FROM bots',
    "INSERT INTO attachments VALUES('bad','test',NULL,NULL,0,NULL,NULL)",
    "INSERT INTO attachments SELECT '../file','test','text/plain',3,1,id,0 FROM messages LIMIT 1",
  ]) {
    dbAt(chat(dest), (db) => db.exec(sql))
    assert.throws(() => verifyData(dest, { restore: true }), undefined, sql)
    writeFileSync(chat(dest), original)
  }
  writeFileSync(chat(dest) + '-wal', 'orphan')
  assert.throws(() => verifyData(dest, { restore: false }))
})
