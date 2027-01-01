import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'

const line = (botId, reportsTo, expected = null) => ({ type: 'setReportingLine', botId, reportsTo, expected })

// Stable IDs let us compare the entire provider input with a second, independent
// workspace. Legacy group membership and model order imply no reporting lines.
function fixture(t, reply = 'Done') {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-reporting-'))
  const path = join(dir, 'chat.sqlite')
  const legacy = new DatabaseSync(path)
  legacy.exec(`
    CREATE TABLE bots(id TEXT PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE, instructions TEXT, models TEXT);
    CREATE TABLE threads(id TEXT PRIMARY KEY, title TEXT, isGroup INTEGER, members TEXT, updatedAt INTEGER);
    INSERT INTO bots VALUES
      ('a','Ada','Use short answers.','["claude"]'),
      ('b','Bea','Separate instructions.','["gemini"]'),
      ('c','Cam','','["claude","chatgpt"]'),
      ('d','Dev','','["gemini"]');
    INSERT INTO threads VALUES
      ('one','Ada',0,'["a"]',1), ('two','Bea',0,'["b"]',2),
      ('three','Cam',0,'["c"]',3), ('four','Dev',0,'["d"]',4),
      ('group','Review',1,'["a","b","c"]',5);
  `)
  legacy.close()
  const calls = [],
    changes = []
  let app
  function open() {
    app?.close()
    app = createRuntime({
      path,
      memoryOptions: { env: {} },
      availability: async () => ({}),
      onChange: (event) => changes.push(event),
      async runWithFallback(order, prompt) {
        calls.push({ order, prompt })
        return { provider: order[0], text: reply }
      },
    })
    return app
  }
  t.after(() => {
    app?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function work() {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      return db
        .prepare('SELECT j.*,p.botId,p.allowed FROM jobs j LEFT JOIN job_permissions p ON p.jobId=j.id')
        .all()
    } finally {
      db.close()
    }
  }
  return { app: open(), restart: open, calls, changes, work }
}

test('old teams gain optional links, including deltas, restart, reparent and subtree detachment', async (t) => {
  const { app, restart, calls, changes, work } = fixture(t)
  const before = await app.snapshot()
  assert.ok(before.bots.every((bot) => !('reportsTo' in bot)))
  assert.deepEqual(await app.action(line('a', 'b')), { type: 'team' })
  await app.action(line('b', 'c'))
  await app.action(line('d', 'b'))
  const delta = await app.snapshot(before.cursor)
  assert.equal(delta.delta, true)
  assert.notEqual(delta.cursor, before.cursor)
  assert.deepEqual(changes, Array(3).fill({ type: 'team' }))
  const [a, b, c, d] = before.bots
  assert.deepEqual(delta.bots, [
    { ...a, reportsTo: 'b' },
    { ...b, reportsTo: 'c' },
    c,
    { ...d, reportsTo: 'b' },
  ])
  assert.deepEqual(delta.threads, before.threads)
  assert.deepEqual(delta.messages, [])
  assert.deepEqual(delta.runs, [])
  const reopened = restart()
  assert.deepEqual((await reopened.snapshot()).bots, delta.bots)
  await reopened.action(line('b', null, 'c'))
  await reopened.action(line('a', 'c', 'b'))
  // A bot settings form from another client cannot overwrite a newer line.
  await reopened.action({ ...delta.bots[0], type: 'updateBot', botId: 'a', roleTitle: 'Writer' })
  const current = await restart().snapshot()
  assert.deepEqual(current.bots, [
    { ...a, reportsTo: 'c', roleTitle: 'Writer' },
    b,
    c,
    { ...d, reportsTo: 'b' },
  ])
  assert.deepEqual(current.threads, before.threads)
  assert.deepEqual(current.runs, [])
  assert.deepEqual(current.messages, [])
  assert.deepEqual(work(), [])
  assert.deepEqual(calls, [])
})

test('missing or invalid IDs, mixed edits, self links and indirect cycles roll back without notifications', async (t) => {
  const { app, changes } = fixture(t)
  await app.action(line('a', 'b'))
  await app.action(line('b', 'c'))
  const before = await app.snapshot()
  for (const bad of [
    { type: 'setReportingLine', botId: 'a', reportsTo: null },
    { type: 'setReportingLine', botId: 'a', expected: 'b' },
    line('missing', 'a'),
    line('c', 'group'),
    line('c', 'missing'),
    line(null, 'b'),
    line('c', ''),
    line('c', ['a']),
    line(['a'], null, 'b'),
    line('a', null, ['b']),
    { ...line('a', null, 'b'), order: ['gemini'] },
    { ...line('a', null, 'b'), instructions: 'Replace' },
  ])
    await assert.rejects(app.action(bad), { expose: true })
  await assert.rejects(app.action(line('a', 'a', 'b')), /itself/)
  await assert.rejects(app.action(line('c', 'a')), /cycle/)
  await assert.rejects(app.action(line('b', 'a', 'c')), /cycle/)
  assert.deepEqual(await app.snapshot(), before)
  assert.equal(changes.length, 2)
})

test('concurrent clients cannot create a cycle or overwrite a newer assignment or removal', async (t) => {
  const { app, changes } = fixture(t)
  const race = async (first, second, match) => {
    const [won, lost] = await Promise.allSettled([app.action(first), app.action(second)])
    assert.equal(won.status, 'fulfilled')
    assert.equal(lost.status, 'rejected')
    assert.equal(lost.reason.expose, true)
    assert.match(lost.reason.message, match)
  }
  await race(line('a', 'b'), line('b', 'a'), /cycle/)
  await race(line('b', 'c'), line('b', 'd'), /changed/)
  await race(line('b', 'd', 'c'), line('b', null, 'c'), /changed/)
  await race(line('b', null, 'd'), line('b', 'c', 'd'), /changed/)
  assert.equal(changes.length, 4)
  assert.deepEqual(
    (await app.snapshot()).bots.map((bot) => bot.reportsTo),
    ['b', undefined, undefined, undefined],
  )
})

test('the same prompts, models and handoff limits apply with or without reporting lines', async (t) => {
  // A reply cannot edit the chart. A manager on other models is asked like
  // any other bot and answers with its own model.
  const reply = JSON.stringify({
    ...line('a', 'c', 'b'),
    text: 'Checking',
    handoffs: [{ botId: 'b', task: 'Check privately' }],
  })
  const control = fixture(t, reply)
  const linked = fixture(t, reply)
  await linked.app.action(line('a', 'b'))
  for (const { app } of [control, linked]) {
    await app.action({ type: 'send', threadId: 'one', requestId: 'same', text: 'Tell Bea to check it. Proofread the title.' })
    await setImmediate()
  }
  assert.deepEqual(
    control.calls.map((call) => call.order),
    [['claude'], ['gemini'], ['claude']],
  )
  assert.deepEqual(linked.calls, control.calls)
  const [lead, helper, review] = linked.calls.map((call) => call.prompt)
  assert.match(lead, /Use short answers/)
  assert.ok(lead.includes('{"id":"b","name":"Bea","order":["gemini"]}'))
  assert.match(helper, /Separate instructions/)
  assert.ok(helper.endsWith('Current task: Check privately'))
  assert.doesNotMatch(helper, /Use short answers|Proofread the title/)
  assert.match(review, /Returned work: \[\{"botId":"b","text":"Checking/)
  assert.doesNotMatch(lead + helper + review, /reportsTo/)
  assert.doesNotMatch(lead + review, /Separate instructions/)
  const before = await linked.app.snapshot()
  assert.equal(before.bots[0].reportsTo, 'b')
  assert.equal(before.runs[0].status, 'done')
  // The helper cannot ask itself and a review cannot hand off again.
  const limit =
    'Checking\n\nReview incomplete. Some requests named an unavailable bot or model, or passed the run limits.'
  const texts = before.messages.map((m) => m.text)
  assert.deepEqual(texts, ['Tell Bea to check it. Proofread the title.', 'Checking', '@Bea Check privately', limit, limit])
  assert.deepEqual(
    (await control.app.snapshot()).messages.map((m) => m.text),
    texts,
  )
  const original = linked.work()
  assert.deepEqual(
    original.map((job) => [job.botId, job.allowed]),
    [
      ['a', '["claude"]'],
      ['b', '["gemini"]'],
    ],
  )
  await linked.app.action(line('a', 'c', 'b'))
  const after = await linked.restart().snapshot()
  assert.deepEqual(after.runs, before.runs)
  assert.deepEqual(after.messages, before.messages)
  assert.deepEqual(after.threads, before.threads)
  assert.deepEqual(linked.work(), original)
  assert.deepEqual(linked.calls, control.calls)
})
