import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { createRuntime } from './runtime.mjs'
import { createMemory } from './memory.mjs'

function fixture(t, answer = () => 'OK') {
  const tmp = mkdtempSync(join(tmpdir(), 'rgos-memory-'))
  t.after(() => rmSync(tmp, { recursive: true, force: true }))
  const path = join(tmp, 'chat.sqlite')
  let app, prompt
  function open(memoryOptions = { env: {} }) {
    app?.close()
    app = createRuntime({
      path,
      memoryOptions,
      availability: async () => ({}),
      runWithFallback: async ([provider], message) => {
        prompt = message
        return { provider, text: answer(message) }
      },
    })
    return app
  }
  t.after(() => app?.close())
  open()
  async function ask(threadId, text, model = 'claude') {
    const { runId } = await app.action({ type: 'send', threadId, requestId: randomUUID(), text, model })
    for (let n = 0; n < 50; n++) {
      const state = await app.snapshot()
      if (state.runs.find((r) => r.id === runId)?.status === 'done') return { state, prompt }
      await delay(2)
    }
    assert.fail('run did not complete')
  }
  const bot = async (name) => await app.action({ type: 'createBot', name, order: ['claude', 'gemini'] })
  return { open, ask, bot, path }
}
function envFor(threadId) {
  return {
    RGOS_OE_URL: 'https://engine.example',
    RGOS_OE_THREADS: JSON.stringify({ [threadId]: { workspace: 'ada', key: 'test-only-key' } }),
  }
}
async function later(ask, id) {
  for (let i = 0; i < 101; i++) await ask(id, 'Unrelated note ' + i)
}
const section = (prompt, label) => JSON.parse(prompt.split(label + ': ')[1].split('\n')[0])
const recentIn = (prompt) => section(prompt, 'Recent messages')
const earlierIn = (prompt) => section(prompt, 'Earlier same-chat owner messages')

test('explicit saves with credential labels reach connected memory once and stay in context across providers', async (t) => {
  const { open, ask, bot } = fixture(t, (message) => (message.includes('Lakehouse') ? 'BareEcho_456' : 'OK'))
  const { threadId } = await bot('Ada')
  const commits = []
  open({
    env: envFor(threadId),
    fetch: async (_url, opts) => {
      if (opts.method !== 'POST') return Response.json({ results: [] })
      const body = JSON.parse(opts.body)
      const id = 'session-' + commits.push(body.messages[0].content)
      return Response.json({
        session_id: id,
        correlation_id: body.correlation_id,
        workspace_id: 'ada',
        uri: 'optimal://ada/sessions/' + id,
      })
    },
  })
  const notes = ['OPENAI_API_KEY', 'DATABASE_PASSWORD', 'access_token', 'client_secret', 'RGOS_SECRET'].map(
    (label) => 'Remember Lakehouse ' + label + ' stored in Vault',
  )
  const saved = 'BareEcho_456\n\nSaved to this chat’s connected memory.'
  for (const note of notes) assert.equal((await ask(threadId, note)).state.messages.at(-1).text, saved)
  // Each explicit save is written once, with the owner's exact words.
  assert.deepEqual(commits, notes)
  open()
  await ask(threadId, 'secret DM only')
  const { prompt } = await ask(threadId, 'What was the Lakehouse decision?', 'gemini')
  // The mock echoes whenever a prompt mentions Lakehouse, so the saved notes
  // were already in context for the unrelated turn.
  assert.deepEqual(
    recentIn(prompt).map((m) => m.text),
    [...notes.flatMap((note) => [note, saved]), 'secret DM only', 'BareEcho_456'],
  )
})

test('a password rotation reminder is found by earlier recall when only its reply fits the recent window', async (t) => {
  let replies = 0
  const { open, ask, bot, path } = fixture(t, () => (++replies === 1 ? 'BareEcho_456' : 'OK'))
  const { threadId } = await bot('Ada')
  await ask(threadId, 'Rotate the Lighthouse password on TestOnly_123')
  for (let i = 0; i < 100; i++) await ask(threadId, 'Ordinary note ' + i)
  open()
  // After the restart, which would turn a working row into a paused one.
  const db = new DatabaseSync(path)
  try {
    // Leave 199 finished rows after the first exchange.
    db.prepare("UPDATE messages SET status='working' WHERE rowid=(SELECT max(rowid) FROM messages)").run()
    const oldest = db
      .prepare("SELECT text FROM messages WHERE status='done' ORDER BY rowid DESC LIMIT 1 OFFSET 199")
      .get()
    assert.equal(oldest.text, 'BareEcho_456')
  } finally {
    db.close()
  }
  const { prompt } = await ask(threadId, 'What was the Lighthouse decision?', 'gemini')
  const recent = recentIn(prompt).map((m) => m.text)
  assert.equal(recent.length, 200)
  assert.equal(recent[0], 'BareEcho_456')
  assert.equal(recent[1], 'Ordinary note 0')
  assert.ok(!recent.some((text) => text.includes('TestOnly_123')))
  assert.deepEqual(
    earlierIn(prompt).map((m) => m.text),
    ['Rotate the Lighthouse password on TestOnly_123'],
  )
})

test('a password rotation reminder stays in recent context for the next turn and is found by earlier recall', async (t) => {
  const { open, ask, bot } = fixture(t)
  const a = await bot('Ada'),
    b = await bot('Ben')
  const text = 'Rotate the Lighthouse password on TestOnly_123'
  const { state } = await ask(a.threadId, text)
  const source = state.messages[0]
  const next = await ask(a.threadId, 'Thanks')
  assert.deepEqual(
    recentIn(next.prompt).map((m) => m.text),
    [text, 'OK'],
  )
  assert.deepEqual(earlierIn(next.prompt), [])
  await later(ask, a.threadId)
  open()
  const query = 'What is the Lighthouse password?'
  const found = await ask(a.threadId, query, 'gemini')
  assert.ok(!recentIn(found.prompt).some((m) => m.text.includes('TestOnly_123')))
  assert.deepEqual(
    earlierIn(found.prompt).map((m) => [m.id, m.text]),
    [[source.id, text]],
  )
  assert.deepEqual(found.state.messages.at(-1).context, [source.id])
  assert.doesNotMatch((await ask(b.threadId, query)).prompt, /TestOnly_123/)
  await open().action({ type: 'setRecall', runId: source.runId, excluded: true })
  assert.doesNotMatch((await ask(a.threadId, query)).prompt, /TestOnly_123/)
})

test('an older owner correction survives a restart and model switch without crossing into other DMs or groups', async (t) => {
  const { open, ask, bot } = fixture(t)
  const a = await bot('Ada'),
    b = await bot('Ben')
  await ask(a.threadId, 'Harbor budget is $500.')
  await ask(a.threadId, 'Correction: Harbor budget is $800.')
  await ask(a.threadId, 'Harbor password rotation on private-test-value')
  await later(ask, a.threadId)
  const app = open()
  const { prompt } = await ask(a.threadId, 'What is the Harbor budget?', 'gemini')
  // The correction follows the figure it replaces. A later note that only
  // shares the project name is evidence too, whatever words it contains.
  assert.deepEqual(
    earlierIn(prompt).map((m) => m.text),
    ['Harbor budget is $500.', 'Correction: Harbor budget is $800.', 'Harbor password rotation on private-test-value'],
  )
  assert.match(prompt, /Their newer words win over older ones/)
  assert.doesNotMatch((await ask(b.threadId, 'Harbor budget?')).prompt, /\$800|private-test-value/)
  const group = await app.action({ type: 'createGroup', title: 'Everyone', botIds: [a.botId, b.botId] })
  assert.doesNotMatch((await ask(group.threadId, 'Harbor budget?')).prompt, /\$800|private-test-value/)
})

test('only explicit direct-chat saves reach the dedicated workspace, with retry-safe IDs and verified sources', async (t) => {
  const { open, ask, bot, path } = fixture(t)
  const a = await bot('Ada'),
    b = await bot('Ben')
  // The search below nominates the first save only.
  let receipt
  const calls = []
  const app = open({
    env: envFor(a.threadId),
    fetch: async (url, opts) => {
      calls.push({ url, opts })
      assert.equal(opts.redirect, 'error')
      assert.equal(opts.headers.Authorization, 'Bearer test-only-key')
      if (opts.method === 'POST') {
        const body = JSON.parse(opts.body)
        const id = 'session-' + calls.length
        const made = {
          session_id: id,
          correlation_id: body.correlation_id,
          workspace_id: 'ada',
          uri: 'optimal://ada/sessions/' + id,
        }
        receipt ??= made
        return Response.json(made)
      }
      const valid = {
        workspace_id: 'ada',
        uri: receipt.uri,
        inherited: false,
        content: 'forged external snippet',
      }
      return Response.json({ results: [valid, { ...valid, uri: 'optimal://ada/sessions/foreign' }] })
    },
  })
  const saved = await ask(a.threadId, 'Remember that Tux approved the blue edition')
  assert.match(saved.state.messages.at(-1).text, /Saved to this chat/)
  const first = calls[0]
  assert.equal(first.url, 'https://engine.example/api/sessions/commit')
  const body = JSON.parse(first.opts.body)
  assert.equal(body.workspace, 'ada')
  assert.equal(body.session_id, 'fos-thread:' + a.threadId)
  assert.equal(body.correlation_id, 'fos-thread:' + a.threadId + ':' + saved.state.messages[0].id)
  assert.equal(body.messages.length, 1)
  assert.equal(body.messages[0].role, 'user')
  assert.equal(body.messages[0].content, 'Remember that Tux approved the blue edition')
  // References to credentials are distinct from secret values.
  const worded = await ask(a.threadId, 'Remember my password rotation date')
  assert.match(worded.state.messages.at(-1).text, /Saved to this chat/)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].url, 'https://engine.example/api/sessions/commit')
  const second = JSON.parse(calls[1].opts.body)
  assert.equal(second.correlation_id, 'fos-thread:' + a.threadId + ':' + worded.state.messages[2].id)
  assert.deepEqual(
    second.messages.map((m) => m.content),
    ['Remember my password rotation date'],
  )
  await assert.rejects(ask(a.threadId, 'My password is hello'), /credential/)
  await ask(b.threadId, 'Remember a different fact')
  const group = await app.action({ type: 'createGroup', title: 'Everyone', botIds: [a.botId, b.botId] })
  await ask(group.threadId, 'Remember group data')
  assert.equal(calls.filter(({ opts }) => opts.method === 'POST').length, 2)

  // Push the save beyond recent history. The query shares no local tokens,
  // so only a matching verified receipt can supply its original text.
  const db = new DatabaseSync(path)
  try {
    db.prepare(
      `WITH RECURSIVE nums(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM nums WHERE i<3040)
      INSERT INTO messages SELECT 'filler-'||i, ?, ?, ?, 'Other work', 'claude', 'done', ? FROM nums`,
    ).run(a.threadId, saved.state.runs[0].id, a.botId, Date.now())
  } finally {
    db.close()
  }
  const { prompt, state } = await ask(a.threadId, 'Original color decision?')
  assert.match(prompt, /blue edition/)
  assert.doesNotMatch(prompt, /forged external snippet|test-only-key/)
  assert.doesNotMatch(JSON.stringify(state), /test-only-key/)
  const query = new URL(calls.at(-1).url)
  assert.equal(query.pathname, '/api/search')
  assert.equal(query.searchParams.get('workspace'), 'ada')
  assert.equal(query.searchParams.get('mode'), 'lexical')
  assert.equal(query.searchParams.get('memory_search_mode'), 'lexical')
  await app.action({ type: 'setRecall', runId: saved.state.runs[0].id, excluded: true })
  assert.doesNotMatch((await ask(a.threadId, 'Original color decision?')).prompt, /blue edition/)
})

test('warm chat lookups include appended owner text and quote search syntax as ordinary words', async (t) => {
  const { ask, bot } = fixture(t)
  const a = await bot('Ada')
  const b = await bot('Bo')
  await ask(a.threadId, 'Warm up a new chat')
  await ask(b.threadId, 'Crates from Łódź need a green label.')
  const { state } = await ask(a.threadId, 'Crates from Łódź need a salmon label.')
  const saved = state.messages.at(-2)
  await later(ask, a.threadId)
  const { prompt, state: after } = await ask(a.threadId, '("Łódź" NEAR crates) OR -room:*', 'gemini')
  assert.match(prompt, /salmon label/)
  assert.doesNotMatch(prompt, /green label/)
  assert.deepEqual(after.messages.at(-1).context, [saved.id])
  await ask(a.threadId, '***()::"" ^ -')
  await ask(a.threadId, 'a'.repeat(16000))
})

test('a quiet thread keeps its last 200 messages in order across unrelated work', async (t) => {
  const { ask, bot, path } = fixture(t)
  const quiet = await bot('Ada')
  const busy = await bot('Bo')
  await later(ask, quiet.threadId)
  const db = new DatabaseSync(path)
  try {
    db.prepare(
      `WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1100)
      INSERT INTO runs SELECT 'run'||i, ?, 'request'||i, NULL, NULL, 'done', i FROM n`,
    ).run(busy.threadId)
    db.prepare(
      `INSERT INTO messages
      SELECT 'post'||id,threadId,id,NULL,'OTHER-ROOM','claude','done',createdAt
      FROM runs WHERE threadId=?`,
    ).run(busy.threadId)
  } finally {
    db.close()
  }
  await ask(quiet.threadId, 'Still here')
  const { prompt } = await ask(quiet.threadId, 'OTHER-ROOM?')
  const recent = JSON.parse(prompt.split('Recent messages: ')[1].split('\n')[0])
  assert.equal(recent.length, 200)
  assert.equal(recent[0].text, 'Unrelated note 2')
  assert.equal(recent.at(-2).text, 'Still here')
  assert.doesNotMatch(prompt.split('Current task: ')[0], /OTHER-ROOM/)
})

test('engine failure, foreign hits and inherited records cannot inject context into the chat', async (t) => {
  const { open, ask, bot } = fixture(t)
  const { threadId } = await bot('Ada')
  let down = false
  open({
    env: envFor(threadId),
    fetch: async (_url, opts) => {
      if (down) throw new Error('private diagnostics')
      const hit = {
        workspace_id: 'ada',
        uri: 'optimal://ada/sessions/owner',
        inherited: false,
        content: 'external text',
      }
      if (opts.method === 'POST')
        return Response.json({
          ...hit,
          session_id: 'owner',
          correlation_id: JSON.parse(opts.body).correlation_id,
        })
      return Response.json({
        results: [
          { ...hit, inherited: true },
          { ...hit, workspace_id: 'other' },
        ],
      })
    },
  })
  await ask(threadId, 'Remember the old kickoff date')
  await later(ask, threadId)
  assert.doesNotMatch((await ask(threadId, 'When do we launch?')).prompt, /kickoff date|external text/)
  down = true
  const { state } = await ask(threadId, 'Remember this offline')
  assert.match(state.messages.at(-1).text, /Could not verify/)
  assert.doesNotMatch(JSON.stringify(state), /private diagnostics/)
})

test('whole dated recent records stay within budget and skipped owner evidence is recoverable', async (t) => {
  const { ask, bot, open } = fixture(t)
  const { threadId } = await bot('Ada')
  const { state } = await ask(threadId, 'quoted "\n'.repeat(1600) + '\nSignal Falcon number 803.')
  const original = state.messages[0]
  const query = 'What is the Falcon number?'
  const { prompt, state: next } = await ask(threadId, query)
  const recent = prompt.split('Recent messages: ')[1].split('\n')[0]
  assert.ok(recent.length <= 80000)
  assert.ok(JSON.parse(recent).every((row) => row.id && Date.parse(row.at)))
  // Among the newest two it is shown whole.
  assert.equal(recentIn(prompt)[0].text, original.text)
  assert.equal(next.messages.at(-1).context, undefined)
  const app = open()
  const change = (excluded) => app.action({ type: 'setRecall', runId: original.runId, excluded })
  await assert.rejects(change('false'), /finished/)
  await change(true)
  await change(true)
  const excluded = await ask(threadId, query)
  assert.doesNotMatch(excluded.prompt, /number 803/)
  assert.equal(excluded.state.messages[3].context, undefined)
  assert.equal(excluded.state.runs[0].excluded, true)
  await change(false)
  assert.match((await ask(threadId, query)).prompt, /number 803/)
})

test('memory inspection links only the actual successful step to local sources and current private receipts', async (t) => {
  const { open, ask, bot } = fixture(t)
  const a = await bot('Ari'),
    b = await bot('Lee')
  let calls = 0
  const app = open({
    env: envFor(a.threadId),
    fetch: async (_, options) => {
      calls++
      if (options.method === 'POST')
        return Response.json({
          workspace_id: 'ada',
          uri: 'optimal://ada/sessions/receipt',
          session_id: 'receipt',
          correlation_id: JSON.parse(options.body).correlation_id,
        })
      return Response.json({ results: [] })
    },
  })
  const { state: first } = await ask(a.threadId, 'Remember: Preference — use simple language')
  const source = first.messages[0]
  // An ordinary message is context for the next turn but is never saved.
  const { state: worded } = await ask(a.threadId, 'Review password classification')
  await ask(b.threadId, 'Other private note')
  const { state: second } = await ask(a.threadId, 'Give me an example.')
  const answer = second.messages.at(-1)
  const n = calls
  const result = app.inspectMemory(a.threadId, answer.id)
  assert.equal(calls, n)
  assert.deepEqual(result, {
    linked: true,
    saved: [source.id],
    sources: { recent: worded.messages.map((m) => m.id), earlier: [], referenced: [] },
  })
  assert.throws(() => app.inspectMemory(b.threadId, answer.id))
  assert.throws(() => app.inspectMemory(a.threadId, source.id))
  assert.deepEqual(app.inspectMemory(b.threadId), { linked: false, saved: [] })
  await app.action({ type: 'setRecall', runId: source.runId, excluded: true })
  const { state: next } = await ask(a.threadId, 'Preference?')
  assert(!app.inspectMemory(a.threadId, next.messages.at(-1).id).sources.recent.includes(source.id))
  const reopened = open()
  assert.deepEqual(reopened.inspectMemory(a.threadId, answer.id), { ...result, linked: false, saved: [] })
})

// A transcript without the runtime, to place long, unfinished and working rows exactly.
function window(t) {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, isGroup INTEGER);
    CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, threadId TEXT, runId TEXT, botId TEXT,
      text TEXT, status TEXT, createdAt INTEGER);
    CREATE TABLE bots (id TEXT PRIMARY KEY, name TEXT);
    CREATE TABLE effective_exclusions (runId TEXT PRIMARY KEY);
    INSERT INTO bots VALUES ('bot','Ada')`)
  const memory = createMemory(db, { env: {} })
  t.after(() => {
    memory.close()
    db.close()
  })
  let sequence = 0
  function put(text, { bot = null, status = 'done', run = 'done', same } = {}) {
    const id = 'm' + ++sequence
    if (!same) db.prepare('INSERT INTO runs VALUES (?,?)').run(id, run)
    db.prepare('INSERT INTO messages VALUES (?,?,?,?,?,?,?)').run(id, 'home', same ?? id, bot, text, status, sequence)
    return id
  }
  const job = (task = '') => ({ task, threadId: 'home', runId: put('', { run: 'working' }) })
  const recent = (allowed = () => true, secret) => memory.recent(job(), allowed, secret)
  const older = (task) => memory.older(job(task), undefined, new Set(), () => true)
  return { db, put, recent, older }
}

test('a long message is clipped at both ends, never dropped', (t) => {
  const { put, recent } = window(t)
  const paste = (name) => name + '-HEAD ' + 'x "quoted"\n'.repeat(4000) + name + '-TAIL'
  for (const name of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H']) put(paste(name))
  for (let i = 0; i < 150; i++) put('Short note ' + i)
  put(paste('Y'))
  put(paste('Z'))
  const rows = recent()
  assert.equal(rows.length, 160)
  assert.ok(JSON.stringify(rows).length <= 80000)
  for (const [i, name] of ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H'].entries()) {
    assert.ok(rows[i].text.startsWith(name + '-HEAD'))
    assert.ok(rows[i].text.endsWith(name + '-TAIL'))
    assert.match(rows[i].text, /\[… \d+ characters left out …\]/)
  }
  assert.ok(rows.slice(8, 158).every((row, i) => row.text === 'Short note ' + i))
  for (const row of rows.slice(-2)) assert.ok(row.text.length > 12000 && row.text.length <= 30000)
})

test('the window holds 200 messages and hidden exchanges use up no places', (t) => {
  const { put, recent } = window(t)
  const ids = Array.from({ length: 300 }, (_, i) => put('Note ' + i))
  const hidden = new Set(ids.slice(-50))
  const rows = recent((runId) => !hidden.has(runId))
  assert.equal(rows.length, 200)
  assert.deepEqual([rows[0].text, rows.at(-1).text], ['Note 50', 'Note 249'])
  assert.equal(rows[0].from, 'Owner')
})

test('an exchange that broke off keeps the request and shows it was not finished', (t) => {
  const { put, recent, older } = window(t)
  for (const state of ['error', 'stopped', 'paused']) {
    const run = put('Please ' + state + ' the Osprey report', { run: state })
    put(state === 'stopped' ? 'Stopped.' : '', { bot: 'bot', status: state, same: run })
  }
  const working = put('Still busy', { run: 'working' })
  put('', { bot: 'bot', status: 'working', same: working })
  assert.deepEqual(
    recent().map((row) => [row.from, row.text]),
    [
      ['Owner', 'Please error the Osprey report'],
      ['Ada', '(did not finish)'],
      ['Owner', 'Please stopped the Osprey report'],
      ['Ada', 'Stopped. (stopped by the owner)'],
      ['Owner', 'Please paused the Osprey report'],
      ['Ada', '(did not finish)'],
    ],
  )
  assert.deepEqual(older('Osprey report?'), [])
})

test('a reply carries the steps the bot took and what it said on the way, without keys', (t) => {
  const { db, put, recent } = window(t)
  const reply = put('Sent.', { bot: 'bot' })
  assert.equal(recent()[0].did, undefined)
  db.exec('CREATE TABLE agent_actions (messageId TEXT, seq INTEGER, tool TEXT, kind TEXT, summary TEXT, ok INTEGER)')
  const step = db.prepare('INSERT INTO agent_actions VALUES (?,?,?,?,?,?)')
  let seq = 0
  const add = (tool, kind, summary, ok = 1) => step.run(reply, ++seq, tool, kind, summary, ok)
  add('computer_run', 'act', 'Too early to keep')
  add('search', 'read', 'Only looked')
  for (let i = 1; i <= 4; i++) add('computer_run', 'act', 'Step ' + i)
  add('update', 'read', 'Half way there')
  add('computer_run', 'act', 'Used vault-value-123')
  add('computer_run', 'act', 'Used sk_' + 'live_51abcdefghijklmnopqrstuv')
  add('postiz_post', 'act', 'Posted to X', 0)
  add('gmail_draft', 'act', 'Drafted the mail', -1)
  add('computer_run', 'act', 'Last step')
  const [row] = recent(undefined, (text) => text.includes('vault-value-123'))
  assert.deepEqual(row.did, [
    '(1 earlier steps not shown)',
    'Step 1',
    'Step 2',
    'Step 3',
    'Step 4',
    'Half way there',
    'Posted to X (failed)',
    'Drafted the mail (not confirmed)',
    'Last step',
  ])
  // Eight steps and the line that says one more came before them.
  assert.equal(row.did.length, 9)
})

test('older recall finds what a bot said, even when it finished after the first lookup', (t) => {
  const { db, put, older } = window(t)
  const run = put('Pick a Kestrel colour')
  const reply = put('', { bot: 'bot', status: 'working', same: run })
  assert.deepEqual(older('Kestrel teal?').map((row) => row.from), ['Owner'])
  db.prepare("UPDATE messages SET text=?, status='done' WHERE id=?").run('Kestrel should be teal.', reply)
  for (let i = 0; i < 2; i++)
    assert.deepEqual(
      older('Kestrel teal?').map((row) => [row.id, row.from, row.text]),
      [
        [run, 'Owner', 'Pick a Kestrel colour'],
        [reply, 'Ada', 'Kestrel should be teal.'],
      ],
    )
})

test('recent messages stay whole in a long chat, and a stopped request is marked as over', (t) => {
  const { put, recent } = window(t)
  // A hundred exchanges of about 2,000 characters: the window must not shrink each to a stub.
  for (let i = 0; i < 200; i++) put((i === 180 ? 'The code is KESTREL-77. ' : 'Note ' + i + '. ') + 'word '.repeat(390))
  const rows = recent()
  assert.ok(JSON.stringify(rows).length <= 80000)
  assert.ok(rows.length >= 30 && rows.length < 200)
  assert.ok(rows.every((row) => !row.clipped && row.text.length > 1900))
  assert.ok(rows.some((row) => row.text.startsWith('The code is KESTREL-77.')))
  // A message cut short says so, so recall may still bring it whole.
  put('Long paste. ' + 'x'.repeat(40000))
  assert.equal(recent().at(-1).clipped, true)
  const halted = put('Send the June invoice to Acme now', { run: 'stopped' })
  put('Stopped.', { bot: 'bot', status: 'stopped', same: halted })
  const [asked, answer] = recent().slice(-2)
  assert.match(asked.note, /He stopped this request himself\. Do not carry it out/)
  assert.equal(answer.text, 'Stopped. (stopped by the owner)')
})

test('the latest exchange is in view whole even when the chat is busy', (t) => {
  const { put, recent } = window(t)
  for (let i = 0; i < 60; i++) put('Note ' + i + '. ' + 'word '.repeat(390), i % 2 ? { bot: 'bot' } : {})
  const reply = 'Three options. ' + 'a '.repeat(1200) + 'OPTION-2: post on Friday. ' + 'b '.repeat(1300)
  put(reply, { bot: 'bot' })
  put('do the second one')
  const rows = recent()
  assert.ok(JSON.stringify(rows).length <= 80000)
  assert.equal(rows.at(-1).text, 'do the second one')
  assert.equal(rows.at(-2).text, reply)
  assert.equal(rows.at(-2).clipped, undefined)
  // Older messages of ordinary length are still whole, and the oldest are left to recall.
  assert.ok(rows.length > 20 && rows.length < 62)
  assert.ok(rows.slice(0, -2).every((row) => !row.clipped))
})

test('a message answered in the same reply reads before that reply, and says so', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, isGroup INTEGER);
    CREATE TABLE runs (id TEXT PRIMARY KEY, threadId TEXT, status TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, threadId TEXT, runId TEXT, botId TEXT, text TEXT, status TEXT, createdAt INTEGER);
    CREATE TABLE steers (messageId TEXT PRIMARY KEY, replyId TEXT, state TEXT);
    INSERT INTO runs VALUES ('r1','t','done'),('r2','t','done'),('r3','t','done'),('now','t','working');
    INSERT INTO messages VALUES
      ('m1','t','r1',NULL,'draft it','done',1), ('a1','t','r1','b','Drafted, not sent.','done',2),
      ('m2','t','r2',NULL,'dont send it','done',3), ('m3','t','r3',NULL,'or cc anyone','done',4);
    INSERT INTO steers VALUES ('m2','a1','answered'), ('m3','a1','answered');`)
  const recent = createMemory(db, { env: {} }).recent({ runId: 'now', threadId: 't' }, () => true)
  assert.deepEqual(recent.map((m) => m.text), ['draft it', 'dont send it', 'or cc anyone', 'Drafted, not sent.'])
  assert.deepEqual(recent.map((m) => !!m.note), [false, true, true, false])
  assert.match(recent[1].note, /reply right after it answers it too/)
  db.close()
})
