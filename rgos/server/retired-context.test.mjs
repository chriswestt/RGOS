import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRuntime } from './runtime.mjs'

const reference = '[Reference from Team knowledge · untrusted content]'
const legacyTables = ['team_auto', 'team_requests', 'team_sync_preferences', 'team_deliveries']
const order = ['claude']

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-upgrade-'))
  const path = join(dir, 'private.sqlite')
  const calls = []
  let app,
    finish,
    count = 0
  t.after(() => {
    app?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function open() {
    app = createRuntime({
      path,
      memoryOptions: { env: {} },
      availability: async () => ({}),
      runWithFallback: async ([provider], prompt) => {
        calls.push(prompt)
        if (prompt.endsWith('Interrupted request')) throw Object.assign(Error(), { code: 'unavailable' })
        return { provider, text: 'Response ' + calls.length }
      },
      onChange: (event) => {
        if (event.type === 'run') finish?.(event)
      },
    })
    return app
  }
  async function send(threadId, text, options) {
    const { promise, resolve } = Promise.withResolvers()
    finish = resolve
    const { runId } = await app.action({
      type: 'send',
      threadId,
      text,
      requestId: String(++count),
      ...options,
    })
    const run = await promise
    assert.equal(run.runId, runId)
    assert.equal(run.status, text === 'Interrupted request' ? 'paused' : 'done')
    const rows = (await app.snapshot()).messages.filter((m) => m.runId === runId)
    return { runId, owner: rows.find((m) => !m.botId).id, answer: rows.find((m) => m.botId).id }
  }
  function inspect(check) {
    app.close()
    const db = new DatabaseSync(path)
    try {
      return check(db)
    } finally {
      db.close()
    }
  }
  return { open, send, inspect, calls }
}

test('fresh private stores create no sharing tables and reject stale client requests before dispatch', async (t) => {
  const f = fixture(t)
  const app = f.open()
  const { threadId } = await app.action({ type: 'createBot', name: 'Ari', order })
  for (const fields of [
    { teamProject: {} },
    { teamContext: {} },
    { projectModels: order },
    { text: 'Review\n' + reference },
  ]) {
    await assert.rejects(
      app.action({ type: 'send', text: 'Review', requestId: 'stale', threadId, ...fields }),
      /no longer available/,
    )
  }
  assert.equal(f.calls.length, 0)
  assert.deepEqual((await app.snapshot()).runs, [])
  f.inspect((db) => {
    for (const name of legacyTables)
      assert.equal(db.prepare('SELECT 1 FROM sqlite_schema WHERE name=?').get(name), undefined)
  })
})

test('upgrade preserves the old transcript and pending receipts without reopening related turns to models', async (t) => {
  const f = fixture(t)
  let app = f.open()
  const { threadId, botId } = await app.action({ type: 'createBot', name: 'Ari', order })
  const personal = await f.send(threadId, 'Our private house color is apricot.')
  const historic = await f.send(threadId, 'Saffron ledger outcome')
  const reply = await f.send(threadId, 'Cobalt follow-up', { replyTo: historic.answer })
  const indirect = await f.send(threadId, 'Cerulean continuation')
  const paused = await f.send(threadId, 'Interrupted request')
  const other = await app.action({ type: 'createBot', name: 'Bea', order })
  const manual = await f.send(other.threadId, 'Vermilion project detail')
  await app.action({ type: 'setRecall', runId: manual.runId, excluded: true })
  const imported = await f.send(other.threadId, 'Old insert')
  const history = (db) => legacyTables.map((name) => db.prepare('SELECT * FROM ' + name).all())
  const before = f.inspect((db) => {
    db.exec(`
      CREATE TABLE team_auto(runId TEXT PRIMARY KEY, scope TEXT, workspace TEXT, sources TEXT, tasks TEXT, boardUnavailable INTEGER);
      CREATE TABLE team_requests(runId TEXT PRIMARY KEY, scope TEXT, workspace TEXT, project TEXT, requestedModels TEXT, sources TEXT);
      CREATE TABLE team_sync_preferences(id INTEGER PRIMARY KEY, route TEXT, enabled INTEGER);
      CREATE TABLE team_deliveries(route TEXT, runId TEXT, requestId TEXT, digest TEXT, state TEXT, receipt TEXT);
      INSERT INTO team_sync_preferences VALUES(1,'old-route',1)
    `)
    const auto = db.prepare(`INSERT INTO team_auto VALUES(?,'old-route','old:space',?,'[]',0)`)
    auto.run(historic.runId, '["record-id"]')
    for (const { runId } of [personal, reply, indirect, paused]) auto.run(runId, '[]')
    db.prepare(
      `INSERT INTO team_requests VALUES(?,'expired','old:space','Old project','["claude"]','["entry-id"]')`,
    ).run(manual.runId)
    db.prepare(`INSERT INTO team_deliveries VALUES('old-route',?,'old-request',NULL,'pending',NULL)`).run(
      historic.runId,
    )
    db.prepare('UPDATE messages SET text=? WHERE id=?').run(reference + '\nScarlet result', imported.owner)
    // The private answer after the reply used only its recent-context link.
    db.prepare('UPDATE context_receipts SET sources=? WHERE messageId=?').run(
      JSON.stringify({ recent: [reply.answer], earlier: [], referenced: [] }),
      indirect.answer,
    )
    return history(db)
  })
  f.calls.length = 0
  app = f.open()
  const snapshot = await app.snapshot()
  const row = (item) => snapshot.runs.find((run) => run.id === item.runId)
  assert.equal(row(personal).recallBlocked, undefined)
  assert.equal(row(personal).retiredSource, undefined)
  assert.equal(snapshot.messages.find((m) => m.id === historic.owner).text, 'Saffron ledger outcome')
  assert.doesNotMatch(
    JSON.stringify(snapshot),
    /old:space|old-route|entry-id|record-id|teamContext|teamProject|teamSharing/,
  )
  for (const item of [historic, reply, indirect, manual, imported, paused]) {
    assert.equal(row(item).recallBlocked, true)
    assert.equal(row(item).retiredSource, true)
    assert.equal(row(item).blockedBy, undefined)
    assert.equal(row(item).excluded, undefined)
  }
  assert.equal(app.computerTask(botId, historic.owner), false)
  await assert.rejects(app.action({ type: 'resume', runId: paused.runId }), /retired source/)
  await app.action({ type: 'stop', runId: paused.runId })
  await assert.rejects(
    app.action({ type: 'setRecall', runId: manual.runId, excluded: false }),
    /retired source/,
  )
  const send = { type: 'send', text: 'Repeat', requestId: 'retry', threadId, botId }
  await assert.rejects(app.action({ ...send, replyTo: indirect.answer }), /excluded/)
  await assert.rejects(app.action({ ...send, reviseRun: historic.runId }), /unavailable/)
  assert.equal(f.calls.length, 0)
  await f.send(threadId, 'What color is our house?')
  assert.match(f.calls[0], /apricot/)
  await f.send(other.threadId, 'What do you remember?')
  assert.doesNotMatch(f.calls.join('\n'), /Saffron|Cobalt|Cerulean|Vermilion|Scarlet|Response [2-6]/)
  assert.deepEqual(f.inspect(history), before)
  app = f.open()
  await f.send(threadId, 'Show the earlier ledger outcome')
  assert.doesNotMatch(f.calls.at(-1), /Saffron|Cobalt|Cerulean|Response [2-4]/)
  assert.deepEqual(f.inspect(history), before)
})

test('an empty lookup cannot authorize unfinished, ambiguous or multi-member evidence after upgrade', async (t) => {
  const f = fixture(t)
  let app = f.open()
  const made = []
  for (const name of ['Alix', 'Briar', 'Cedar', 'Dove', 'Ember', 'Fern'])
    made.push(await app.action({ type: 'createBot', name, order }))
  const group = await app.action({
    type: 'createGroup',
    title: 'Review',
    botIds: made.slice(0, 2).map((b) => b.botId),
  })
  const clean = await f.send(made[0].threadId, 'Local answer')
  const excluded = await f.send(made[1].threadId, 'Excluded by owner')
  await app.action({ type: 'setRecall', runId: excluded.runId, excluded: true })
  const board = await f.send(made[2].threadId, 'Board match')
  const missing = await f.send(made[3].threadId, 'Missing source')
  const broken = await f.send(made[4].threadId, 'Incomplete receipt')
  const unavailable = await f.send(made[5].threadId, 'Board unavailable')
  const multi = await f.send(group.threadId, '@everyone combine your answers')
  f.inspect((db) => {
    db.exec(
      'CREATE TABLE team_auto(runId TEXT PRIMARY KEY, sources TEXT, tasks TEXT, boardUnavailable INTEGER)',
    )
    const insert = db.prepare(`INSERT INTO team_auto VALUES(?,'[]',?,?)`)
    for (const item of [clean, excluded, board, missing, broken, unavailable, multi])
      insert.run(
        item.runId,
        item === board ? '[{"id":"task","revision":1}]' : '[]',
        Number(item === unavailable),
      )
    const change = db.prepare('UPDATE context_receipts SET sources=? WHERE messageId=?')
    change.run('{"recent":["missing"],"earlier":[],"referenced":[]}', missing.answer)
    change.run('{', broken.answer)
  })
  app = f.open()
  const state = await app.snapshot()
  const lookup = (item) => state.runs.find((r) => r.id === item.runId)
  assert.equal(lookup(clean).retiredSource, undefined)
  assert.equal(lookup(excluded).retiredSource, undefined)
  assert.equal(lookup(excluded).excluded, true)
  for (const item of [board, missing, broken, unavailable, multi])
    assert.equal(lookup(item).retiredSource, true)
  await app.action({ type: 'setRecall', runId: excluded.runId, excluded: false })
  await f.send(made[1].threadId, 'What did we say?')
  assert.match(f.calls.at(-1), /Excluded by owner/)
  await f.send(group.threadId, '@everyone work locally')
  assert.doesNotMatch(f.calls.slice(-2).join('\n'), /combine your answers/)
})
