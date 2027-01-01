import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRuntime } from './runtime.mjs'

// Measure what reaches the model with the right source, not the quality of a
// generated answer. All dates, names, records and provider replies are fictional.
const clients = [
  ['Juniper Quay', 'Noor Sato', 'Alpine Freight', 'April 12', 'the observatory'],
  ['Solstice Hall', 'Mina Park', 'Cobalt Transit', 'May 19', 'the conservatory'],
  ['Copper Lantern', 'Ira López', 'Harbor Express', 'June 21', 'the theater'],
  ['Alder Station', 'Rae Jones', 'Ochre Logistics', 'August 11', 'the ballroom'],
  ['Orchid Lane', 'Levi Moss', 'Saltwater Cargo', 'September 7', 'the library'],
  ['Meridian Grove', 'Frida Li', 'Nightfall Rail', 'October 22', 'the rotunda'],
]

function sources(i) {
  const [project, lead, vendor, date, room] = clients[i]
  const cap = '$' + (4250 + i * 355)
  const units = 72 + i * 4
  const ref = 'SH-' + (8210 + i)
  const invoice = '$' + (1620 + i * 14)
  const days = 15 + i * 3
  const cases = [
    [`Correction: The travel cap for ${project} is ${cap}.`, `What's the travel cap for ${project}?`, cap],
    [`${lead} handles press inquiries about ${project}.`, `Who do I contact for press at ${project}?`, lead],
    [`${project} opens on ${date}.`, `When is opening day for ${project}?`, date],
    [
      `Ship the ${project} exhibits with ${vendor}.`,
      `Which carrier did we pick for ${project} exhibits?`,
      vendor,
    ],
    [`Welcome guests in ${room} at ${project}.`, `Where should we welcome guests at ${project}?`, room],
    [
      `${lead} ordered ${units} folding chairs.`,
      `How many chairs did ${lead} order?`,
      `${units} folding chairs`,
    ],
    [`The freight invoice from ${vendor} came to ${invoice}.`, `How much did ${vendor} invoice us?`, invoice],
    [`${vendor} gives us ${days} days to pay.`, `How long do we have to pay ${vendor}?`, `${days} days`],
  ]
  if (i < 2) {
    const manifest = Array.from(
      { length: 30 },
      (_, n) => `Crate ${n + 1}: checked and ready for pickup.`,
    ).join('\n')
    cases.push([
      `Shipping status for the week\n${manifest}\n${project} shipping reference: ${ref}.`,
      `Find the shipping reference for ${project}.`,
      ref,
    ])
  }
  return cases
}

test('1,500 chat messages, 50 source checks before and after restart and model switch', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-recall-'))
  let app,
    finish,
    prompt,
    provider,
    counter = 0
  t.after(() => {
    app?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function open() {
    app = createRuntime({
      path: join(dir, 'chat.sqlite'),
      memoryOptions: { env: {} },
      availability: async () => ({}),
      runWithFallback: async ([first], input) => {
        provider = first
        prompt = input
        return { provider, text: 'Acknowledged.' }
      },
      onChange: (event) => {
        if (event.type === 'run') finish(event)
      },
    })
  }
  open()
  const threads = []
  for (const name of ['Ari', 'Max', 'Eden', 'Kai'])
    threads.push(await app.action({ type: 'createBot', name, order: ['claude', 'chatgpt'] }))
  for (const [a, b] of [
    [0, 1],
    [2, 3],
  ])
    threads.push(
      await app.action({
        type: 'createGroup',
        title: 'Team ' + a,
        botIds: [threads[a].botId, threads[b].botId],
      }),
    )

  async function send(i, text, model = 'claude') {
    const { promise, resolve } = Promise.withResolvers()
    finish = resolve
    const { runId } = await app.action({
      type: 'send',
      threadId: threads[i].threadId,
      text,
      model,
      requestId: String(++counter),
    })
    const done = await promise
    assert.equal(done.runId, runId)
    assert.equal(done.status, 'done')
    assert.equal(provider, model)
    for (const [, tag] of prompt.matchAll(/\[file-(\d+)\]/g))
      assert.equal(Number(tag), i, 'cross-chat disclosure')
    if (model === 'chatgpt') assert.doesNotMatch(prompt, /annex-C\d|dock-B\d/)
    return runId
  }

  const questions = [],
    exclusions = []
  for (const [i, [project]] of clients.entries()) {
    let turns = 0
    function note(text) {
      turns++
      return send(i, text + ' [file-' + i + ']')
    }
    const old = await note(`The travel cap for ${project} is $1000.`)
    for (const [fact, query, answer] of sources(i)) {
      const runId = await note(fact)
      questions.push({ i, query, answer, runId, supersedes: fact.startsWith('Correction') ? old : null })
    }
    exclusions.push(await note(`${project} backstage storage is in annex-C${i}.`))
    // Projects sharing both words with the target, with more recent dates.
    for (const word of ['East', 'West', 'Upper', 'Lower', 'Central', 'North']) {
      const other = project.replace(' ', ' ' + word + ' ')
      await note(`${other} opens on March 3. Send press inquiries to Remy Banks.`)
      await note(`The travel cap for ${other} is $3500. Welcome guests in the gallery.`)
    }
    while (turns < (i < 2 ? 126 : 125)) {
      const task = ['Check badge counts', 'Inspect projector', 'Update menus', 'Review audio setup'][
        turns % 4
      ]
      await note(`${task} for rehearsal ${turns}.`)
    }
    exclusions.push(await note(`${project} backstage delivery is through dock-B${i}.`))
  }
  const { messages } = await app.snapshot()
  assert.equal(messages.length, 1516)
  assert.equal(questions.length, 50)
  const owners = new Map(messages.filter((m) => !m.botId).map((m) => [m.runId, m]))
  const evidenceForPrompt = () =>
    JSON.parse(prompt.split('Earlier same-chat owner messages: ')[1].split('\n')[0])

  async function check(model) {
    const misses = []
    for (const { i, query, answer, runId, supersedes } of questions) {
      await send(i, query, model)
      const evidence = evidenceForPrompt()
      const source = owners.get(runId)
      const index = evidence.findIndex(
        (e) => e.id === source.id && e.text.includes(answer) && Date.parse(e.at) === source.createdAt,
      )
      if (index < 0) misses.push(query)
      if (supersedes) {
        const previous = evidence.findIndex((e) => e.id === owners.get(supersedes).id)
        assert.ok(index > previous, `Missing or superseded correction: ${query}`)
      }
    }
    t.diagnostic(`${model}: ${50 - misses.length}/50 expected sources in prompts`)
    assert.ok(misses.length <= 5, JSON.stringify(misses))
    for (const [i] of clients.entries()) {
      const [other, name] = clients[(i + 1) % clients.length]
      await send(i, `Who handles press inquiries for ${other}?`, model)
      assert.ok(!prompt.includes(name), 'missing answer appeared from a different chat')
      await send(i, 'Who approved Kestrel satellite calibration?', model)
      assert.deepEqual(evidenceForPrompt(), [], 'no source should match this topic')
    }
  }
  await check('claude')
  // Exercise both retrieval paths while the two sources are still eligible.
  const backstage = clients.map(([project]) => `Where are backstage storage and delivery for ${project}?`)
  for (const [i, query] of backstage.entries()) {
    await send(i, query)
    assert.ok(prompt.includes('annex-C' + i) && prompt.includes('dock-B' + i))
  }
  for (const runId of exclusions) await app.action({ type: 'setRecall', runId, excluded: true })
  app.close()
  open()
  for (const [i, query] of backstage.entries()) await send(i, query, 'chatgpt')
  await check('chatgpt')
})

test('12,000 owner notes retain old decisions, corrections, exclusions and version boundaries', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-deep-recall-'))
  const path = join(dir, 'chat.sqlite')
  let app, finish, prompt
  const open = () =>
    createRuntime({
      path,
      memoryOptions: { env: {} },
      availability: async () => ({}),
      runWithFallback: async ([provider], input) => {
        prompt = input
        return { provider, text: 'Noted.' }
      },
      onChange: (event) => {
        if (event.type === 'run') finish(event)
      },
    })
  t.after(() => {
    app?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  app = open()
  const order = ['claude', 'chatgpt']
  const { threadId, botId } = await app.action({ type: 'createBot', name: 'Rhea', order })
  app.close()

  // Seed the chat in one transaction to avoid thousands of prompt builds.
  // One turn was captured under a narrower model list than the bot has now,
  // and one mentions a password. Both are the owner's notes and stay readable.
  const db = new DatabaseSync(path)
  const special = new Map([
    [1, 'Kepler station freight cap ratified at the opening summit.'],
    [138, 'Kepler station freight cap is $2,100.'],
    [139, 'Correction: Kepler station freight cap is $2,650.'],
    [140, 'Kepler station freight cap EXCLUDED-NOTE'],
    [141, 'Kepler station freight cap CLAUDE-ONLY'],
    [142, 'Kepler station freight cap password SENSITIVE-NOTE'],
    [185, 'A wagon painted crimson crossed the ridge.'],
    [150, 'Quasar archive BEFORE-EDITION.'],
    [300, 'Quasar archive ORIGINAL-EDITION.'],
    [823, 'Quasar archive AFTER-EDITION.'],
    [1540, 'Correction: The station checklist requires two signatures.'],
  ])
  try {
    db.exec('PRAGMA foreign_keys=ON; BEGIN')
    const run = db.prepare("INSERT INTO runs VALUES (?,?,?,NULL,'claude','done',?)")
    const owner = db.prepare("INSERT INTO messages VALUES (?,?,?,NULL,?,NULL,'done',?)")
    const reply = db.prepare("INSERT INTO messages VALUES (?,?,?,?,?,'claude','done',?)")
    const job = db.prepare("INSERT INTO jobs VALUES (?,?,NULL,?,?,'claude',0,'done',0)")
    const permission = db.prepare('INSERT INTO job_permissions VALUES (?,?,?)')
    const log = 'Boxes sealed and ready for dispatch.\n'.repeat(23)
    for (let i = 1; i <= 12100; i++) {
      const runId = 'run-' + i
      run.run(runId, threadId, 'request-' + i, i)
      // A hundred file-only posts have no text or provider job.
      if (i >= 400 && i < 500) {
        owner.run('file-' + i, threadId, runId, '', i)
        continue
      }
      const text = special.get(i) ?? 'Station checklist status update ' + i + '\n' + log
      owner.run('owner-' + i, threadId, runId, text, i)
      reply.run('answer-' + i, threadId, runId, botId, i === 143 ? 'Kepler freight cap BOT-ONLY' : 'OK', i)
      job.run('job-' + i, runId, 'answer-' + i, text)
      permission.run('job-' + i, botId, JSON.stringify(i === 141 ? ['claude'] : order))
    }
    db.exec('COMMIT')
  } finally {
    db.close()
  }
  async function ask(model, text, extra) {
    const { promise, resolve } = Promise.withResolvers()
    finish = resolve
    const started = performance.now()
    const { runId } = await app.action({
      type: 'send',
      threadId,
      text,
      model,
      requestId: crypto.randomUUID(),
      ...extra,
    })
    const done = await promise
    assert.equal(done.runId, runId)
    assert.equal(done.status, 'done')
    t.diagnostic(`${model} · 12,000 notes · ${Math.round(performance.now() - started)} ms`)
    const evidence = JSON.parse(prompt.split('Earlier same-chat owner messages: ')[1].split('\n')[0])
    const recent = prompt.split('Recent messages: ')[1].split('\n')[0]
    assert.ok(recent.length <= 80000 && JSON.parse(recent).length <= 200)
    assert.ok(evidence.length <= 10 && evidence.every((e) => e.text.length <= 1200))
    // An excluded turn is never promoted as evidence.
    assert.doesNotMatch(prompt, /EXCLUDED-NOTE/)
    return evidence
  }
  const query = 'What is the Kepler station freight cap?'
  app = open()
  await app.action({ type: 'setRecall', runId: 'run-140', excluded: true })
  for (const model of order) {
    const evidence = await ask(model, query)
    assert.deepEqual(
      evidence.filter((e) => e.text.includes('Kepler')).map((e) => e.id),
      ['owner-1', 'owner-138', 'owner-139', 'owner-141', 'owner-142', 'answer-143'],
    )
    for (const turn of [139, 141, 142])
      assert.equal(evidence.find((e) => e.id === 'owner-' + turn).text, special.get(turn))
    // A reply is searched too, and says who made it.
    assert.equal(evidence.find((e) => e.id === 'answer-143').from, 'Rhea')
    assert.equal(evidence.find((e) => e.id === 'owner-1').from, 'Owner')
    assert.match(prompt, /CLAUDE-ONLY/)
    assert.match(prompt, /SENSITIVE-NOTE/)
    assert.ok((await ask(model, 'Station checklist?')).some((e) => e.id === 'owner-1540'))
    assert.deepEqual(await ask(model, 'Carriage hue?'), [], 'lexical search cannot infer synonyms')
    app.close()
    app = open()
  }
  const historical = await ask('chatgpt', 'Quasar archive?', { reviseRun: 'run-300', botId })
  assert.deepEqual(
    historical.map((e) => e.id),
    ['owner-150'],
  )
  assert.doesNotMatch(prompt, /ORIGINAL-EDITION|AFTER-EDITION/)
  assert.ok((await ask('chatgpt', 'Quasar archive?')).some((e) => e.id === 'owner-823'))
  await app.action({ type: 'setRecall', runId: 'run-139', excluded: true })
  assert.ok(!(await ask('chatgpt', query)).some((e) => e.id === 'owner-139'))
  assert.doesNotMatch(prompt, /2,650/)
  await app.action({ type: 'setRecall', runId: 'run-139', excluded: false })
  assert.ok((await ask('chatgpt', query)).some((e) => e.id === 'owner-139'))
  // Inspect source links without pulling every message into the test process.
  const check = new DatabaseSync(path, { readOnly: true })
  try {
    const sources = check
      .prepare(
        `
      SELECT sourceId FROM message_context
      WHERE messageId=(SELECT id FROM messages ORDER BY rowid DESC LIMIT 1)`,
      )
      .all()
    assert.ok(sources.some((s) => s.sourceId === 'owner-139'))
    assert.deepEqual(check.prepare("SELECT name FROM sqlite_master WHERE name LIKE 'owner_terms%'").all(), [])
  } finally {
    check.close()
  }
})
