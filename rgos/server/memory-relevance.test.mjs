import test from 'node:test'
import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { createMemory } from './memory.mjs'
import { createRuntime } from './runtime.mjs'

// Exercise the same disposable transcript index on thousands of unrelated
// turns without invoking a subscription or an external memory engine.
function fixture(t) {
  const db = new DatabaseSync(':memory:')
  db.exec(`CREATE TABLE threads (id TEXT PRIMARY KEY, isGroup INTEGER);
    CREATE TABLE runs (id TEXT PRIMARY KEY, status TEXT);
    CREATE TABLE messages (id TEXT PRIMARY KEY, threadId TEXT, runId TEXT, botId TEXT,
      text TEXT, status TEXT, createdAt INTEGER);
    CREATE TABLE effective_exclusions (runId TEXT PRIMARY KEY);
    CREATE INDEX by_run ON messages(runId)`)
  const memory = createMemory(db, { env: {} })
  t.after(() => {
    memory.close()
    db.close()
  })
  const run = db.prepare("INSERT INTO runs VALUES (?, 'done')")
  const message = db.prepare("INSERT INTO messages VALUES (?,?,?,NULL,?,'done',?)")
  let sequence = 0
  function put(text, thread = 'home') {
    const id = String(++sequence)
    run.run(id)
    message.run(id, thread, id, text, sequence)
    return id
  }
  function age() {
    for (let i = 0; i < 2000; i++) put('Exported video file ' + i)
  }
  function find(task, historyBefore) {
    const job = { task, threadId: 'home', runId: put(''), historyBefore }
    const results = memory.older(job, undefined, new Set(), () => true)
    assert.ok(results.length <= 10 && results.every(({ text }) => text.length <= 1200))
    return results
  }
  return { put, age, find }
}

test('older business notes survive different wording in both directions with their exact original source', (t) => {
  const { put, age, find } = fixture(t)
  const pairs = [
    ['Price is $70.', 'Cost?'],
    ['Costs remain at $80.', 'What are the prices?'],
    ['Remember: The client is Laika.', 'Customer?'],
    ['The customers are Alex and Martha.', 'Who are our clients?'],
    ['Our supplier is Tidal.', 'Vendor?'],
    ['The vendors are Sun and Sea.', 'Who are our suppliers?'],
    ['Delivery checklist. '.repeat(100) + 'Due date is April 5.', 'Deadline?'],
    ['Deadline is Friday.', 'Due date?'],
  ]
  const ids = pairs.map(([note]) => put(note))
  age()
  const missing = []
  pairs.forEach(([note, question], i) => {
    const found = find(question).find(({ id }) => id === ids[i])
    if (!found || !found.text.endsWith(note.slice(-16)) || !note.includes(found.text)) missing.push(question)
  })
  t.diagnostic(`${pairs.length - missing.length}/${pairs.length} correct source excerpts`)
  assert.deepEqual(missing, [])
})

test('corrections survive a noisy project log and stay out of older revisions', (t) => {
  const { put, age, find } = fixture(t)
  const first = put('Cedars original due date is November 11th.')
  const revision = put('Cedars status?')
  const update = put('Correction: Cedars due date is November 14th.')
  for (let n = 0; n < 1000; n++) {
    put('Cedars progress on sprint ' + n)
    put('Deadline reminder for another region ' + n)
  }
  age()
  const query = 'Cedars deadline?'
  const ids = find(query).map(({ id }) => id)
  assert.ok(ids.includes(first) && ids.indexOf(update) > ids.indexOf(first))
  assert.deepEqual(
    find(query, revision).map(({ id }) => id),
    [first],
  )
})

test('lookups respect reference codes, word boundaries, phrase boundaries and other chats', (t) => {
  const { put, age, find } = fixture(t)
  const exact = put('The price for AB-410 is $80.')
  put('Correction: the price for AB-410 is $900.', 'elsewhere')
  // Wording about credentials is the owner's own and is searched like any note.
  const worded = put('The AB-410 price is private. password: example')
  for (let n = 0; n < 40; n++) {
    put('Correction: customer AB-410' + n + ' cost is $700.')
    put('The other price for CD-410 is $440.')
  }
  put('Due to the weather, date changes are possible.')
  put('Check the download of the supervendor archive.')
  age()
  assert.deepEqual(
    find('AB-410 cost?').map(({ id }) => id),
    [exact, worded],
  )
  assert.deepEqual(find('AB-419 cost?'), [])
  assert.deepEqual(find('Deadline?'), [])
  assert.deepEqual(find('Who is the supplier?'), [])
  assert.deepEqual(
    find('What is the Tundra cost?').filter((item) => item.id === exact),
    [],
  )
})

test('exact wording and ticket matches keep their place amid more common equivalents', (t) => {
  const { put, age, find } = fixture(t)
  function noise(offset) {
    for (let i = offset; i < offset + 60; i++) {
      put('Costs for AB-' + i + ' are $14.')
      put('Costs for CD-410 are $' + i + '.')
    }
  }
  noise(100)
  const target = put(
    'AB and CD cost 410 points.\n' + 'Previous report. '.repeat(96) + 'Price for AB-410 is $530.',
  )
  noise(200)
  age()
  assert.ok(find('What is the price?').some(({ id }) => id === target))
  assert.match(find('What is the AB-410 cost?')[0].text, /AB-410 is \$530/)
  assert.deepEqual(
    find('What is the AB-410 cost?').map(({ id }) => id),
    [target],
  )
})

test('alternative wording obeys exclusions and survives a model change in the real chat worker', async (t) => {
  let prompt = ''
  const app = createRuntime({
    path: ':memory:',
    memoryOptions: { env: {} },
    availability: async () => ({}),
    runWithFallback: async ([provider], input) => {
      prompt = input
      return { provider, text: 'Okay.' }
    },
  })
  t.after(() => app.close())
  const { botId, threadId } = await app.action({ type: 'createBot', name: 'June', order: ['claude'] })
  async function send(text) {
    const { runId } = await app.action({ type: 'send', threadId, text, requestId: randomUUID() })
    await setImmediate()
    return runId
  }
  await send('Our supplier is Cassiopeia.')
  await app.action({ type: 'updateBot', botId, name: 'June', order: ['claude', 'chatgpt'] })
  const later = await send('Our supplier is Andromeda.')
  for (let i = 0; i < 101; i++) await send('Processed review ' + i)
  const earlier = () => prompt.split('Earlier same-chat owner messages: ')[1].split('\n')[0]
  // A note from before the bot gained a model is found like a later one.
  await send('Vendor?')
  assert.match(earlier(), /Cassiopeia.*Andromeda/)
  await app.action({ type: 'updateBot', botId, name: 'June', order: ['gemini'] })
  await send('Vendor?')
  assert.match(earlier(), /Cassiopeia.*Andromeda/)
  await app.action({ type: 'setRecall', runId: later, excluded: true })
  await send('Vendor?')
  assert.match(earlier(), /Cassiopeia/)
  assert.doesNotMatch(prompt, /Andromeda/)
  await app.action({ type: 'setRecall', runId: later, excluded: false })
  await send('Vendor?')
  assert.match(earlier(), /Cassiopeia.*Andromeda/)
})
