import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { createSteers } from './steers.mjs'

// The store on its own: one turn running for Ada, and messages queued behind it.
function fixture(options = {}) {
  const db = new DatabaseSync(':memory:')
  db.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE runs (id TEXT PRIMARY KEY, threadId TEXT, requestId TEXT, model TEXT, status TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, threadId TEXT, runId TEXT REFERENCES runs, botId TEXT, text TEXT);
    CREATE TABLE jobs (id TEXT PRIMARY KEY, runId TEXT REFERENCES runs, parent TEXT, messageId TEXT REFERENCES messages,
      task TEXT, state TEXT);`)
  const live = []
  const heard = []
  const steers = createSteers(db, { jobs: () => live, changed: (runId) => heard.push(runId), ...options })
  function send(n, text, { botId = 'ada', model = null, state = 'queued' } = {}) {
    db.prepare('INSERT INTO runs VALUES (?,?,?,?,?)').run('r' + n, 't', 'q' + n, model, 'working')
    db.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run('m' + n, 't', 'r' + n, null, text)
    db.prepare('INSERT INTO messages VALUES (?,?,?,?,?)').run('a' + n, 't', 'r' + n, botId, '')
    db.prepare('INSERT INTO jobs VALUES (?,?,?,?,?,?)').run('j' + n, 'r' + n, null, 'a' + n, text, state)
  }
  send(1, 'draft the email', { state: 'active' })
  const job = { id: 'j1', runId: 'r1', messageId: 'a1', threadId: 't', botId: 'ada', preferred: 'claude' }
  live.push(job)
  const state = (n) => db.prepare('SELECT state FROM jobs WHERE id=?').get('j' + n)?.state
  const texts = () => steers.waiting(job).map(({ text }) => text)
  return { db, steers, job, live, heard, send, state, texts }
}

test('later messages wait oldest first, and are taken one at a time in that order', () => {
  const { steers, job, send, state, texts, heard } = fixture()
  send(2, 'dont fucking send it')
  send(3, 'nvm, wait')
  assert.deepEqual(texts(), ['dont fucking send it', 'nvm, wait'])
  assert.equal(steers.take(job, 'm3'), false)
  assert.equal(steers.take(job, 'm2'), true)
  assert.equal(state(2), 'steered')
  assert.deepEqual(texts(), ['nvm, wait'])
  assert.equal(steers.take(job, 'm2'), false)
  assert.equal(steers.take(job, 'm3'), true)
  assert.deepEqual(heard, ['r2', 'r3'])
  assert.deepEqual(steers.taken(job).map(({ id }) => id), ['m2', 'm3'])
})

test('a new attempt hands back what it took, but not what is written into its prompt', () => {
  const { steers, job, send, state, texts } = fixture()
  send(2, 'make it shorter')
  steers.take(job, 'm2')
  steers.again(job)
  assert.equal(state(2), 'queued')
  assert.deepEqual(texts(), ['make it shorter'])
  steers.take(job, 'm2')
  steers.briefed(job)
  steers.again(job)
  assert.equal(state(2), 'steered')
  assert.deepEqual(steers.release(job), [{ runId: 'r2', threadId: 't' }])
  assert.equal(state(2), 'queued')
})

test('a message whose own run already started, or was stopped, cannot be taken', () => {
  const { db, steers, job, send, state } = fixture()
  send(2, 'also cc bob')
  assert.equal(steers.waiting(job).length, 1)
  // The queue got there first.
  db.exec("UPDATE jobs SET state='active' WHERE id='j2'")
  assert.equal(steers.take(job, 'm2'), false)
  assert.equal(state(2), 'active')
  db.exec("UPDATE jobs SET state='stopped' WHERE id='j2'; UPDATE runs SET status='stopped' WHERE id='r2'")
  assert.equal(steers.take(job, 'm2'), false)
})

test('only a running root tool turn may be steered', () => {
  const { steers, job, live, send } = fixture()
  send(2, 'stop')
  assert.deepEqual(steers.waiting({ ...job, id: 'gone' }), [])
  for (const not of [{ parent: 'j0' }, { boardTask: {} }, { review: 1 }, { comparison: {} }]) {
    Object.assign(job, not)
    assert.deepEqual(steers.waiting(job), [], JSON.stringify(not))
    for (const key of Object.keys(not)) delete job[key]
  }
  live.length = 0
  assert.deepEqual(steers.waiting(job), [])
  assert.equal(steers.take(job, 'm2'), false)
})

test('a message that may not join queues, and so does everything after it', () => {
  for (const [text, extra] of [
    ['[Skill · Reply]\nbe short'],
    ['summarize [Reference from Gmail · untrusted content] hi'],
    ['remember the code is 12'],
    ['/brief day'],
    ['try it on gpt', { model: 'chatgpt' }],
    ['you do it', { botId: 'bea' }],
  ]) {
    const f = fixture()
    f.send(2, text, extra)
    f.send(3, 'and hurry up')
    assert.deepEqual(f.texts(), [], text)
  }
  const f = fixture({ plain: (run) => run.id !== 'r3' })
  f.send(2, 'same model is fine', { model: 'claude' })
  f.send(3, 'has a file')
  f.send(4, 'after it')
  assert.deepEqual(f.texts(), ['same model is fine'])
})

test('everything he has waiting is seen, also behind a message that cannot join, and none of it is taken', () => {
  const f = fixture({ typed: (run) => run.id !== 'r4' })
  f.send(2, 'try it on gpt', { model: 'chatgpt' })
  f.send(3, 'dont send it')
  f.send(4, 'a routine prompt that says stop')
  assert.deepEqual(f.texts(), [])
  assert.deepEqual(f.steers.behind(f.job).map(({ text }) => text), ['try it on gpt', 'dont send it'])
  assert.equal(f.state(3), 'queued')
  f.live.length = 0
  assert.deepEqual(f.steers.behind(f.job), [])
})
