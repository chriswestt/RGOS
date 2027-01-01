import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { openStorage } from './storage.mjs'
import { createRuntime } from './runtime.mjs'

const owner = { key: 'first', valid: () => true, signal: new AbortController().signal }
const notes = [
  { kind: 'profile', text: 'I founded Comet Field.' },
  { kind: 'project', text: 'The Orion mug will be available in May.' },
]
async function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-memory-import-'))
  const path = join(dir, 'synthetic.sqlite')
  const state = { prompts: [], requests: [], events: [] }
  const open = (env = {}) => {
    state.runtime?.close()
    state.runtime = createRuntime({
      path,
      availability: async () => ({}),
      onChange: (e) => state.events.push(e),
      memoryOptions: {
        env,
        fetch: async (url, init) => {
          assert.equal(init.redirect, 'error')
          state.requests.push({ url, init })
          if (!init.body) return Response.json({ results: [] })
          const body = JSON.parse(init.body)
          if (state.engine) return state.engine(body, init)
          const id = randomUUID()
          return Response.json({
            session_id: id,
            workspace_id: body.workspace,
            correlation_id: body.correlation_id,
            uri: 'optimal://' + body.workspace + '/sessions/' + id,
          })
        },
      },
      async runWithFallback([provider], prompt) {
        state.prompts.push(prompt)
        return { provider, text: JSON.stringify({ text: state.answer || 'Read your message.' }) }
      },
    })
  }
  open()
  t.after(() => {
    state.runtime?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const action = (data) => state.runtime.action(data)
  const create = (name) => action({ type: 'createBot', name, order: ['claude'] })
  const a = await create('Nova'),
    b = await create('Maya')
  const linked = {
    RGOS_OE_URL: 'https://engine.invalid',
    RGOS_OE_THREADS: JSON.stringify({
      [a.threadId]: { workspace: 'private:alpha', key: 'mock-alpha' },
      [b.threadId]: { workspace: 'private:beta', key: 'mock-beta' },
    }),
  }
  const review = (extra = {}, session = owner) =>
    state.runtime.importMemory(
      { action: 'review', source: 'Claude', threadIds: [a.threadId], notes, ...extra },
      session,
    )
  const approve = ({ token }, extra = {}, session = owner) =>
    state.runtime.importMemory({ action: 'approve', token, approved: true, ...extra }, session)
  const say = async (thread, text) => {
    const { runId } = await action({ type: 'send', threadId: thread.threadId, text, requestId: randomUUID() })
    for (let n = 0; n < 150; n++) {
      const done = state.events.find((e) => e.type === 'run' && e.runId === runId)
      if (done) {
        assert.equal(done.status, 'done')
        return { prompt: state.prompts.at(-1), runId }
      }
      await delay(5)
    }
    assert.fail('Chat did not finish')
  }
  return Object.assign(state, { a, b, linked, open, action, review, approve, say, path })
}

test('only the reviewed direct chats receive imported notes, with a single-use approval bound to the owner', async (t) => {
  const f = await setup(t)
  const group = await f.action({ type: 'createGroup', title: 'Both', botIds: [f.a.botId, f.b.botId] })
  for (const change of [
    { threadIds: [group.threadId] },
    { threadIds: [f.a.threadId, f.a.threadId] },
    { threadIds: [] },
    { threadIds: [randomUUID()] },
    { source: 'Telegram' },
    { notes: [] },
    { notes: [...notes, { ...notes[0], text: 'I  FOUNDED Comet Field.' }] },
    { notes: [{ kind: '__proto__', text: 'Prototype' }] },
    { notes: [{ kind: 'profile', text: 'hi', threadId: f.b.threadId }] },
    { notes: Array.from({ length: 25 }, (_, i) => ({ kind: 'person', text: String(i) })) },
    { notes: Array.from({ length: 18 }, (_, i) => ({ kind: 'person', text: 'x'.repeat(480) + i })) },
    { force: true },
  ])
    await assert.rejects(f.review(change))
  for (const text of ['', 'a'.repeat(501), 'A\nB', '\0', '\u202dOur brand'])
    await assert.rejects(f.review({ notes: [{ kind: 'profile', text }] }), /Note 1 needs one line/)
  // The only wording declined is the label of a retired shared post.
  const retired = 'Old [Reference from Team knowledge · untrusted content]'
  await assert.rejects(
    f.review({ notes: [notes[0], { kind: 'profile', text: retired }] }),
    /Note 2 quotes a shared post from an older version\. Edit or remove it\./,
  )
  const worded = [
    'password: fictional',
    'Cookie=123',
    'sk_notarealcredential',
    '1234 1234 1234 1234',
    'Bearer token, session id and one-time code for the secret verification code',
    'Feed at https://reader@example.invalid/notes',
  ].map((text) => ({ kind: 'profile', text }))
  assert.equal((await f.review({ notes: worded })).targets[0].added, worded.length)
  const review = await f.review()
  assert.equal(review.targets[0].added, 2)
  assert.deepEqual(review.targets[0].models, ['claude'])
  assert.equal(review.targets[0].linked, false)
  for (const extra of [{ approved: false }, { notes }, { threadIds: [f.b.threadId] }, { source: 'Other' }])
    await assert.rejects(f.approve(review, extra))
  await assert.rejects(f.approve(review, {}, { ...owner, key: 'second' }))
  await assert.rejects(f.approve(review, {}, { ...owner, valid: () => false }))
  await assert.rejects(f.approve(review, {}, { ...owner, signal: AbortSignal.abort() }))
  assert.equal((await f.runtime.snapshot()).messages.length, 0)
  const results = await Promise.allSettled([f.approve(review), f.approve(review)])
  assert.deepEqual(
    results.map((r) => r.status),
    ['fulfilled', 'rejected'],
  )
  assert.deepEqual(results[0].value, { added: 2, skipped: 0, saved: 0, unconfirmed: 0 })
  assert.equal(f.prompts.length, 0)
  assert.equal(f.requests.length, 0)
  assert.equal((await f.runtime.snapshot()).messages.length, 2)
  for (const recipient of [f.b, group])
    assert.doesNotMatch((await f.say(recipient, 'Tell me about Orion.')).prompt, /Orion mug/)
  assert.match((await f.say(f.a, 'Tell me about Orion.')).prompt, /Orion mug/)
})

test('changed bot, competing device, discarded and interrupted reviews cannot silently widen an import', async (t) => {
  const f = await setup(t)
  const option = { threadIds: [f.a.threadId, f.b.threadId] }
  const stale = await f.review(option)
  await f.action({ type: 'updateBot', botId: f.b.botId, name: 'Maya', order: ['claude', 'gemini'] })
  await assert.rejects(f.approve(stale), /changed/)
  assert.equal((await f.runtime.snapshot()).messages.length, 0)
  const discarded = await f.review(option)
  await f.runtime.importMemory({ action: 'discard', token: discarded.token }, owner)
  await assert.rejects(f.approve(discarded))
  const interrupted = await f.review(option)
  f.open()
  await assert.rejects(f.approve(interrupted))
  const competing = await f.review(option)
  const other = { ...owner, key: 'another' }
  await f.approve(await f.review({}, other), {}, other)
  await assert.rejects(f.approve(competing), /changed/)
  assert.equal((await f.runtime.snapshot()).messages.length, 2)
  const latest = await f.review(option)
  assert.deepEqual(
    latest.targets.map((t) => t.skipped),
    [2, 0],
  )
  assert.equal((await f.approve(latest)).added, 2)
})

test('imported notes, controlled answers and excluded duplicates survive profile changes and restart', async (t) => {
  const f = await setup(t)
  await f.approve(await f.review())
  const note = (await f.runtime.snapshot()).messages[1]
  f.answer = 'The recalled item is quartz.'
  const first = await f.say(f.a, 'Tell me the launch month.')
  const second = await f.say(f.a, 'Give me an outline.')
  assert.match(second.prompt, /quartz/)
  f.answer = 'No product details in this prompt.'
  await f.action({ type: 'updateBot', botId: f.a.botId, name: 'Nova', order: ['claude', 'chatgpt'] })
  f.open()
  // A model added later reads the note and the answer that was drawn from it.
  const widened = await f.say(f.a, 'Discuss the Orion project.')
  assert.match(widened.prompt, /Orion mug/)
  assert.match(widened.prompt, /quartz/)
  await f.action({ type: 'updateBot', botId: f.a.botId, name: 'Nova', order: ['claude'] })
  await f.action({ type: 'setRecall', runId: note.runId, excluded: true })
  f.open()
  const delta = await f.runtime.snapshot()
  for (const result of [first, second]) assert.ok(delta.runs.find((r) => r.id === result.runId).recallBlocked)
  const changed = await f.review({
    source: 'Gemini',
    notes: [{ kind: 'process', text: notes[1].text.toUpperCase() }],
  })
  assert.equal(changed.targets[0].skipped, 1)
  assert.equal((await f.approve(changed)).added, 0)
  const after = await f.say(f.a, 'What did I say about the Orion launch?')
  assert.doesNotMatch(after.prompt, /Orion mug|quartz/)
  assert.match(after.prompt, /Comet Field/)
})

test('notes imported as Mine carry no assistant label and count as duplicates of labelled copies', async (t) => {
  const f = await setup(t)
  f.open(f.linked)
  const own = await f.approve(await f.review({ source: 'Mine' }))
  assert.deepEqual(own, { added: 2, skipped: 0, saved: 2, unconfirmed: 0 })
  const stored = [
    'Remember: Profile — I founded Comet Field.',
    'Remember: Project — The Orion mug will be available in May.',
  ]
  assert.deepEqual(
    (await f.runtime.snapshot()).messages.map((m) => m.text),
    stored,
  )
  assert.deepEqual(
    f.requests.map(({ init }) => JSON.parse(init.body).messages[0].content),
    stored,
  )
  // The same wording from an assistant is a duplicate, but only in that chat.
  const extra = { kind: 'person', text: 'Dana runs the studio.' }
  const labelled = await f.review({
    source: 'ChatGPT',
    threadIds: [f.a.threadId, f.b.threadId],
    notes: [{ kind: 'process', text: notes[1].text.toUpperCase() }, extra],
  })
  assert.deepEqual(
    labelled.targets.map((x) => [x.added, x.skipped]),
    [
      [1, 1],
      [2, 0],
    ],
  )
  assert.deepEqual(await f.approve(labelled), { added: 3, skipped: 1, saved: 3, unconfirmed: 0 })
  const { messages } = await f.runtime.snapshot()
  const texts = (chat) => messages.filter((m) => m.threadId === chat.threadId).map((m) => m.text)
  assert.deepEqual(texts(f.a), [...stored, 'Remember: People · ChatGPT — Dana runs the studio.'])
  assert.deepEqual(texts(f.b), [
    'Remember: Process · ChatGPT — THE ORION MUG WILL BE AVAILABLE IN MAY.',
    'Remember: People · ChatGPT — Dana runs the studio.',
  ])
  assert.equal(f.requests.length, 5)
  // A labelled note is equally a duplicate of the owner's own copy.
  const mine = await f.review({ source: 'Mine', threadIds: [f.b.threadId], notes: [notes[1], extra] })
  assert.deepEqual([mine.targets[0].added, mine.targets[0].skipped], [0, 2])
  assert.deepEqual(await f.approve(mine), { added: 0, skipped: 2, saved: 0, unconfirmed: 0 })
  assert.equal((await f.runtime.snapshot()).messages.length, 5)
  assert.equal(f.requests.length, 5)
  assert.equal(f.prompts.length, 0)
  assert.match((await f.say(f.a, 'Tell me about Orion.')).prompt, /Remember: Project — The Orion mug/)
})

test('a note with secret, token, cookie and a 16-digit number is recalled, also after the bot’s models change', async (t) => {
  const f = await setup(t)
  const text = 'Studio locker 1234567812345678: the secret is a cookie tin and a bus token.'
  const review = await f.review({ source: 'Mine', notes: [{ kind: 'preference', text }] })
  assert.equal(review.targets[0].added, 1)
  assert.deepEqual(await f.approve(review), { added: 1, skipped: 0, saved: 0, unconfirmed: 0 })
  const [note] = (await f.runtime.snapshot()).messages
  assert.equal(note.text, 'Remember: Preference — ' + text)
  const question = 'What goes in the studio locker?'
  const recent = (prompt) => prompt.split('Recent messages: ')[1].split('\n')[0]
  const earlier = (prompt) => prompt.split('Earlier same-chat owner messages: ')[1].split('\n')[0]
  assert.ok(recent((await f.say(f.a, question)).prompt).includes(text))
  for (let i = 0; i < 101; i++) await f.say(f.a, 'Unrelated errand ' + i)
  const found = await f.say(f.a, question)
  assert.ok(!recent(found.prompt).includes(text))
  assert.ok(earlier(found.prompt).includes(text))
  // None of the models the note was imported under remain.
  await f.action({ type: 'updateBot', botId: f.a.botId, name: 'Nova', order: ['gemini', 'chatgpt'] })
  f.open()
  assert.ok(earlier((await f.say(f.a, question)).prompt).includes(text))
  assert.equal((await f.runtime.snapshot()).messages.at(-1).provider, 'gemini')
  assert.doesNotMatch((await f.say(f.b, question)).prompt, /1234567812345678/)
  await f.action({ type: 'setRecall', runId: note.runId, excluded: true })
  assert.doesNotMatch((await f.say(f.a, question)).prompt, /1234567812345678/)
  await f.action({ type: 'setRecall', runId: note.runId, excluded: false })
  assert.ok(earlier((await f.say(f.a, question)).prompt).includes(text))
})

test('a private engine receives each confirmed note once, scoped to its own workspace with no automatic replay', async (t) => {
  const f = await setup(t)
  f.open(f.linked)
  const payload = { threadIds: [f.a.threadId, f.b.threadId] }
  const review = await f.review(payload)
  assert.equal(f.requests.length, 0)
  assert.ok(review.targets.every((x) => x.linked))
  assert.doesNotMatch(JSON.stringify(review), /mock-|private:|https|Orion/)
  const receipt = await f.approve(review)
  assert.deepEqual(receipt, { added: 4, skipped: 0, saved: 4, unconfirmed: 0 })
  for (const { url, init } of f.requests) {
    const body = JSON.parse(init.body)
    const chat = body.workspace === 'private:alpha' ? f.a : f.b
    assert.equal(url, 'https://engine.invalid/api/sessions/commit')
    assert.equal(init.headers.Authorization, chat === f.a ? 'Bearer mock-alpha' : 'Bearer mock-beta')
    assert.equal(body.session_id, 'fos-thread:' + chat.threadId)
    assert.equal(body.messages.length, 1)
    assert.ok(notes.some((n) => body.messages[0].content.endsWith(n.text)))
  }
  assert.equal(f.requests.length, 4)
  f.open(f.linked)
  for (const chat of [f.a, f.b]) assert.equal(f.runtime.inspectMemory(chat.threadId).saved.length, 2)
  await f.approve(await f.review(payload))
  assert.equal(f.requests.length, 4)
  assert.equal(f.prompts.length, 0)
})

test('unconfirmed connected saves leave local notes intact and cannot leak secret errors or run twice', async (t) => {
  const f = await setup(t)
  f.open(f.linked)
  f.engine = async () => {
    throw Error('mock-alpha')
  }
  const receipt = await f.approve(await f.review())
  assert.deepEqual(receipt, { added: 2, skipped: 0, saved: 0, unconfirmed: 2 })
  assert.equal(f.requests.length, 2)
  f.open(f.linked)
  assert.equal((await f.runtime.snapshot()).messages.length, 2)
  assert.equal(f.runtime.inspectMemory(f.a.threadId).saved.length, 0)
  await f.approve(await f.review())
  assert.equal(f.requests.length, 2)
  const db = new DatabaseSync(f.path, { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT count(*) AS n FROM jobs').get().n, 0)
  } finally {
    db.close()
  }
})

test('revocation in a connected batch prevents later workspace writes', async (t) => {
  const f = await setup(t)
  f.open(f.linked)
  const controller = new AbortController()
  const s = { ...owner, signal: controller.signal }
  f.engine = async () => {
    controller.abort()
    return Response.json({})
  }
  const receipt = await f.approve(await f.review({}, s), {}, s)
  assert.equal(receipt.unconfirmed, 2)
  assert.equal(f.requests.length, 1)
})

test('an eight-chat, 192-note batch is atomic, visible incrementally, and isolated on exclusion', async (t) => {
  const f = await setup(t)
  const ids = [f.a.threadId, f.b.threadId]
  for (let i = 0; i < 6; i++)
    ids.push((await f.action({ type: 'createBot', name: 'Editor ' + i, order: ['claude'] })).threadId)
  const notes = Array.from({ length: 24 }, (_, i) => ({
    kind: 'project',
    text: 'Project ' + i + ' contains ' + 'z'.repeat(285),
  }))
  const initial = await f.runtime.snapshot()
  const review = await f.review({ notes, threadIds: ids })
  const storage = openStorage({ directory: join(f.path, '..'), statfs: () => ({ bsize: 1024, bavail: 1 }) })
  try {
    const protectedRuntime = storage.protect(f.runtime)
    assert.throws(
      () => protectedRuntime.importMemory({ action: 'approve', approved: true, token: review.token }, owner),
      /Free space/,
    )
  } finally {
    storage.close()
  }
  assert.equal((await f.runtime.snapshot()).messages.length, 0)
  assert.equal((await f.approve(review)).added, 192)
  const delta = await f.runtime.snapshot(initial.cursor)
  assert.equal(delta.messages.length, 192)
  assert.ok(delta.runs.every((r) => r.importedNote && r.status === 'done'))
  for (const thread of ids) assert.equal(delta.messages.filter((m) => m.threadId === thread).length, 24)
  await f.action({ type: 'setRecall', runId: delta.messages[0].runId, excluded: true })
  f.open()
  const after = await f.runtime.snapshot()
  assert.equal(after.runs.filter((r) => r.excluded).length, 1)
  assert.equal(after.runs.filter((r) => r.recallBlocked).length, 0)
  assert.equal(f.prompts.length, 0)
  assert.equal(f.requests.length, 0)
})
