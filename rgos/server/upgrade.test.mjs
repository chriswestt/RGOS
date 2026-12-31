import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import { setImmediate as flush } from 'node:timers/promises'
import { createAttachments } from './attachments.mjs'
import { createRuntime } from './runtime.mjs'

// Deliberately independent of the current schema. The old store predates
// permissions, attachments, source links, sequences and routine scheduling.
function legacy(directory) {
  mkdirSync(directory)
  const db = new DatabaseSync(join(directory, 'chat.sqlite'))
  try {
    db.exec(`
      CREATE TABLE bots(id TEXT PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE, instructions TEXT, models TEXT);
      CREATE TABLE threads(id TEXT PRIMARY KEY, title TEXT, isGroup INTEGER, members TEXT, updatedAt INTEGER);
      CREATE TABLE runs(id TEXT PRIMARY KEY, threadId TEXT REFERENCES threads, requestId TEXT UNIQUE,
        target TEXT, model TEXT, status TEXT, createdAt INTEGER);
      CREATE TABLE messages(id TEXT PRIMARY KEY, threadId TEXT REFERENCES threads, runId TEXT REFERENCES runs,
        botId TEXT REFERENCES bots, text TEXT, provider TEXT, status TEXT, createdAt INTEGER);
      CREATE TABLE jobs(id TEXT PRIMARY KEY, runId TEXT REFERENCES runs, parent TEXT REFERENCES jobs,
        messageId TEXT REFERENCES messages, task TEXT, requested TEXT, depth INTEGER,
        state TEXT, review INTEGER DEFAULT 0);
      INSERT INTO bots VALUES ('z','Ada','Keep it brief','["claude"]'), ('a','Bea','','["gemini"]');
      INSERT INTO threads VALUES ('one','Ada',0,'["z"]',30),('two','Bea',0,'["a"]',10),
        ('group','Review',1,'["a","z"]',20);
      INSERT INTO runs VALUES ('r3','one','prior',NULL,NULL,'done',10),
        ('r2','group','team','a',NULL,'done',20),('r1','one','work',NULL,NULL,'working',30);
      INSERT INTO messages VALUES ('m6','one','r3',NULL,'Raven code R-513',NULL,'done',10),
        ('m5','one','r3','z','Filed R-513','claude','done',10),
        ('m4','group','r2',NULL,'Group-only agenda',NULL,'done',20),
        ('m3','group','r2','a','Reviewed','gemini','done',20),
        ('m2','one','r1',NULL,'Finish the memo',NULL,'done',30),
        ('m1','one','r1','z','',NULL,'working',30);
      INSERT INTO jobs VALUES ('j3','r3',NULL,'m5','Raven code R-513',NULL,0,'done',0),
        ('j2','r2',NULL,'m3','Group-only agenda',NULL,0,'done',0),
        ('j1','r1',NULL,'m1','Finish the memo',NULL,0,'active',0);
    `)
  } finally {
    db.close()
  }
}

test('legacy chat upgrade and offline restore preserve IDs, provider limits and new records', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rgos-upgrade-'))
  const live = join(root, 'live'),
    backup = join(root, 'backup'),
    restored = join(root, 'restored')
  const calls = []
  let app, files
  function close() {
    files?.close()
    app?.close()
  }
  t.after(() => {
    close()
    rmSync(root, { recursive: true, force: true })
  })
  function open(directory) {
    files = createAttachments({
      directory,
      storage: { status: () => ({ freeBytes: 10 * 1024 ** 3, state: 'ok' }) },
    })
    app = createRuntime({
      path: join(directory, 'chat.sqlite'),
      attachments: files,
      memoryOptions: { env: {} },
      availability: async () => ({}),
      runWithFallback: async (order, prompt) => {
        calls.push({ order, prompt })
        return { provider: order[0], text: 'Finished' }
      },
    })
  }
  async function snapshot() {
    const { cursor, ...state } = await app.snapshot()
    assert.ok(cursor)
    return state
  }
  legacy(live)
  cpSync(live, backup, { recursive: true })
  open(live)
  const initial = await snapshot()
  assert.deepEqual(
    initial.bots.map((b) => b.id),
    ['z', 'a'],
  )
  assert.equal(initial.bots[0].instructions, 'Keep it brief')
  assert.deepEqual(
    initial.threads.map((t) => t.id),
    ['one', 'group', 'two'],
  )
  assert.deepEqual(initial.threads[1].botIds, ['a', 'z'])
  assert.deepEqual(
    initial.messages.map((m) => m.id),
    ['m6', 'm5', 'm4', 'm3', 'm2', 'm1'],
  )
  assert.deepEqual(
    initial.messages.slice(0, -1).map((m) => m.text),
    ['Raven code R-513', 'Filed R-513', 'Group-only agenda', 'Reviewed', 'Finish the memo'],
  )
  assert.deepEqual(
    initial.runs.map((r) => [r.id, r.status]),
    [
      ['r3', 'done'],
      ['r2', 'done'],
      ['r1', 'paused'],
    ],
  )
  assert.equal(initial.messages.at(-1).status, 'paused')
  assert.deepEqual(initial.routines, [])
  const prior = { type: 'send', threadId: 'one', requestId: 'prior', text: 'Raven code R-513' }
  assert.equal((await app.action(prior)).type, 'duplicate')
  const edit = (order) =>
    app.action({ type: 'updateBot', botId: 'z', name: 'Ada', instructions: 'Keep it brief', order })
  await edit(['chatgpt'])
  close()

  open(live)
  const resume = { type: 'resume', runId: 'r1' }
  await app.action(resume)
  await flush()
  // The interrupted request finishes on the model the bot has now, which
  // reads the earlier exchange. The removed model is not used again.
  assert.equal((await snapshot()).runs.at(-1).status, 'done')
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].order, ['chatgpt'])
  assert.match(calls[0].prompt, /R-513/)
  assert.doesNotMatch(calls[0].prompt, /Group-only/)
  await assert.rejects(app.action(resume), /not available/)
  await edit(['chatgpt', 'claude'])

  const req = Readable.from([Buffer.from('Synthetic attachment')])
  req.headers = { 'x-rgos-name': 'proof.txt' }
  req.headersDistinct = { 'x-rgos-name': ['proof.txt'] }
  req.complete = true
  const file = await files.upload(req, () => true)
  const fresh = { ...prior, requestId: 'new', text: 'New assignment', attachmentIds: [file.id] }
  await app.action(fresh)
  assert.deepEqual(calls[1].order, ['chatgpt', 'claude'])
  assert.match(calls[1].prompt, /Raven code R-513/)
  assert.doesNotMatch(calls[1].prompt, /Group-only|Synthetic attachment|proof.txt/)
  const reply = { ...prior, requestId: 'reply', text: 'Confirm the reference', replyTo: 'm5' }
  await app.action(reply)
  assert.deepEqual(calls[2].order, ['chatgpt', 'claude'])
  assert.match(calls[2].prompt, /Filed R-513/)
  assert.doesNotMatch(calls[2].prompt, /Group-only/)
  await app.action({
    type: 'saveRoutine',
    threadId: 'one',
    requestId: randomUUID(),
    title: 'Summary',
    prompt: 'Summarize',
    frequency: 'daily',
    timezone: 'UTC',
    time: '09:00',
    models: ['chatgpt', 'claude'],
    confirmed: true,
  })
  const upgraded = await snapshot()
  assert.equal(upgraded.messages[5].id, 'm1')
  assert.equal(upgraded.messages[5].text, 'Finished')
  assert.deepEqual(upgraded.messages[6].attachments, [file])
  assert.deepEqual(upgraded.messages[8].context, ['m5'])
  assert.equal(upgraded.messages.length, 10)
  assert.equal(upgraded.runs.length, 5)
  assert.equal(upgraded.routines.length, 1)
  close()

  // Copy only stopped stores and restore into a different directory. Both
  // the original backup and the upgraded one should remain independently usable.
  cpSync(backup, restored, { recursive: true })
  open(restored)
  assert.deepEqual(await snapshot(), initial)
  close()
  const restoredNew = join(root, 'restored-new')
  cpSync(live, restoredNew, { recursive: true })
  // Directory copies can inherit a more permissive umask than RGOS uses.
  chmodSync(restoredNew, 0o700)
  chmodSync(join(restoredNew, 'attachments'), 0o700)
  for (const directory of [restoredNew, live, restoredNew]) {
    open(directory)
    for (const request of [prior, fresh, reply]) assert.equal((await app.action(request)).type, 'duplicate')
    assert.deepEqual(await snapshot(), upgraded)
    assert.equal(calls.length, 3)
    close()
    assert.equal(readFileSync(join(directory, 'attachments', file.id), 'utf8'), 'Synthetic attachment')
    const db = new DatabaseSync(join(directory, 'chat.sqlite'), { readOnly: true })
    try {
      assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
      assert.equal(db.prepare('SELECT count(*) AS n FROM jobs').get().n, 5)
      assert.equal(db.prepare('SELECT count(*) AS n FROM job_permissions').get().n, 5)
      const allowed = (id) => db.prepare('SELECT allowed FROM job_permissions WHERE jobId=?').get(id).allowed
      assert.equal(allowed('j3'), '["claude"]')
      assert.equal(allowed('j1'), '["chatgpt"]')
    } finally {
      db.close()
    }
  }
})
