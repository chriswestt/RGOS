import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { createApp } from './http.mjs'
import { createRuntime } from './runtime.mjs'
import { openStorage } from './storage.mjs'
import { createAttachments } from './attachments.mjs'

function merge(before, { delta, ...next }) {
  if (!delta) return next
  const changed = new Set(next.runs.map((r) => r.id))
  const present = new Set(next.messages.map((m) => m.id))
  const keep = before.messages.filter((m) => !changed.has(m.runId) || present.has(m.id))
  const update = (previous, current) => [
    ...new Map([...previous, ...current].map((item) => [item.id, item])).values(),
  ]
  return { ...next, messages: update(keep, next.messages), runs: update(before.runs, next.runs) }
}

const bot = (name) => ({ type: 'createBot', name, order: ['claude', 'chatgpt'] })
async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-state-'))
  const storage = openStorage({ directory, statfs: () => ({ bsize: 1024, bavail: 10 ** 7 }) })
  const attachments = createAttachments({ directory, storage })
  let runtime
  const f = {
    reply: () => 'Finished',
    restart() {
      runtime?.close()
      runtime = createRuntime({
        path: join(directory, 'chat.sqlite'),
        attachments,
        memoryOptions: { env: {} },
        availability: async () => ({}),
        runWithFallback: async ([provider], prompt) => ({ provider, text: await f.reply(prompt) }),
      })
    },
    action: (p) => runtime.action(p),
    send: (text, extra = {}) =>
      f.action({ type: 'send', threadId: f.threadId, text, requestId: randomUUID(), ...extra }),
    async state(since) {
      const url = f.url + '/api/state' + (since ? '?since=' + since : '')
      const response = await fetch(url)
      assert.equal(response.status, 200)
      assert.equal(response.headers.get('cache-control'), 'no-store')
      return response.json()
    },
    async compare(before) {
      const delta = await f.state(before.cursor)
      assert.equal(delta.delta, true)
      assert.deepEqual(merge(before, delta), await f.state())
      return delta
    },
  }
  f.restart()
  const server = createApp({
    runtime: storage.protect({ snapshot: (since) => runtime.snapshot(since), action: f.action }),
    attachments,
    push: { publicKey: null },
  })
  t.after(() => {
    server.close()
    server.closeAllConnections()
    attachments.close()
    runtime.close()
    storage.close()
    rmSync(directory, { recursive: true, force: true })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  f.url = 'http://127.0.0.1:' + server.address().port
  Object.assign(f, await f.action(bot('Alex')))
  return f
}

test('a refresh only sends touched exchanges, plus full chat, storage and provider metadata', async (t) => {
  const f = await fixture(t)
  await f.send('Old transcript marker.')
  const first = await f.state()
  assert.equal(first.delta, undefined)
  assert.equal(typeof first.cursor, 'string')
  const idle = await f.compare(first)
  assert.deepEqual(idle.messages, [])
  assert.deepEqual(idle.runs, [])
  assert.equal(idle.storage.state, 'ok')
  const other = await f.action(bot('Bea'))
  await f.action({ ...bot('New name'), type: 'updateBot', botId: f.botId })
  const metadata = await f.compare(first)
  assert.equal(metadata.threads.length, 2)
  assert.equal(metadata.bots[0].name, 'New name')
  assert.equal(metadata.messages.length, 0)
  const { promise, resolve } = Promise.withResolvers()
  f.reply = (prompt) => (prompt.endsWith('Wait') ? promise : 'Ready')
  const slow = await f.send('Wait')
  const working = await f.state()
  await f.send('Independent request', { threadId: other.threadId })
  const parallel = await f.compare(working)
  assert.equal(parallel.runs.length, 1)
  assert.equal(parallel.runs[0].threadId, other.threadId)
  resolve('Done waiting')
  await setImmediate()
  const done = await f.compare(merge(working, parallel))
  assert.equal(done.runs[0].id, slow.runId)
  assert.equal(done.messages.at(-1).text, 'Done waiting')
  const combined = await f.compare(first)
  assert.equal(combined.messages.length, 4)
  assert.doesNotMatch(JSON.stringify(combined), /Old transcript marker/)
})

test('a queued follow-up becomes active in incremental snapshots even when only its predecessor completes', async (t) => {
  const f = await fixture(t)
  const first = Promise.withResolvers()
  const next = Promise.withResolvers()
  const started = []
  f.reply = (prompt) => {
    started.push(prompt)
    return started.length === 1 ? first.promise : next.promise
  }
  const a = await f.send('Check examples')
  const b = await f.send('Check examples')
  const snapshot = await f.state()
  const reply = (state, id) => state.messages.find((m) => m.runId === id && m.botId)
  const task = (state, id) => state.runs.find((r) => r.id === id)
  assert.equal(started.length, 1)
  assert.equal(task(snapshot, a.runId).queued, undefined)
  assert.equal(reply(snapshot, a.runId).queued, undefined)
  assert.equal(task(snapshot, b.runId).queued, true)
  assert.equal(reply(snapshot, b.runId).queued, true)
  assert.ok(snapshot.messages.filter((m) => !m.botId).every((m) => !m.queued))
  first.resolve('First answer')
  await setImmediate()
  const delta = await f.compare(snapshot)
  assert.equal(started.length, 2)
  assert.equal(task(delta, a.runId).status, 'done')
  assert.equal(task(delta, b.runId).status, 'working')
  assert.equal(task(delta, b.runId).queued, undefined)
  assert.equal(reply(delta, b.runId).queued, undefined)
  next.resolve('Second answer')
  await setImmediate()
  const done = await f.compare(merge(snapshot, delta))
  assert.equal(task(done, b.runId).status, 'done')
  assert.equal(reply(done, b.runId).text, 'Second answer')
})

test('stopping a queued task cannot start it or leave stale waiting markers', async (t) => {
  const f = await fixture(t)
  const waiting = Promise.withResolvers()
  let calls = 0
  f.reply = () => {
    calls++
    return waiting.promise
  }
  await f.send('Pending request')
  const b = await f.send('Do not run')
  const before = await f.state()
  assert.equal(before.runs.at(-1).queued, true)
  await f.action({ type: 'stop', runId: b.runId })
  const stopped = await f.compare(before)
  assert.equal(stopped.runs.at(-1).status, 'stopped')
  assert.ok(stopped.runs.every((r) => !r.queued))
  assert.ok(stopped.messages.every((m) => !m.queued))
  waiting.resolve('Ready')
  await setImmediate()
  assert.equal(calls, 1)
})

test('source exclusion updates all dependent links, including restoration and skipped refreshes', async (t) => {
  const f = await fixture(t)
  const { runId } = await f.send('The Meadowstone order totals $384.')
  for (let i = 0; i < 101; i++) await f.send('Travel planning ' + i)
  await f.send('What is the Meadowstone total?')
  await f.send('Show the Meadowstone order.')
  const full = await f.state()
  const source = full.messages[0].id
  assert.equal(full.messages.filter((m) => m.context?.includes(source)).length, 2)
  await f.action({ type: 'setRecall', runId, excluded: true })
  const hidden = await f.compare(full)
  assert.equal(hidden.runs.length, 3)
  assert.equal(hidden.runs[0].excluded, true)
  assert.ok(!hidden.messages.some((m) => m.context?.includes(source)))
  await f.action({ type: 'setRecall', runId, excluded: false })
  const shown = await f.compare(merge(full, hidden))
  assert.equal(shown.runs[0].excluded, undefined)
  assert.equal(shown.messages.filter((m) => m.context?.includes(source)).length, 2)
  await f.compare(full)
})

test('resuming a private handoff updates the paused message in the original conversation', async (t) => {
  const f = await fixture(t)
  const helper = await f.action(bot('Helper'))
  const replies = [
    JSON.stringify({ text: 'Delegating', handoffs: [{ botId: helper.botId, task: 'Check details' }] }),
    null,
    'Details',
    'Final response',
  ]
  f.reply = () => {
    const value = replies.shift()
    if (!value) throw Object.assign(Error(), { code: 'unavailable' })
    return value
  }
  const start = await f.state()
  const { runId } = await f.send('Tell Helper to check the order')
  const paused = merge(start, await f.compare(start))
  assert.equal(paused.threads.length, 2)
  assert.equal(paused.runs[0].status, 'paused')
  const marker = paused.messages.find((m) => m.status === 'paused' && m.threadId === f.threadId)
  assert.ok(marker)
  await f.action({ type: 'resume', runId })
  const completed = await f.compare(paused)
  assert.equal(completed.runs[0].status, 'done')
  assert.ok(completed.messages.some((m) => m.id === marker.id && m.status === 'done'))
  assert.equal(completed.messages.at(-1).text, 'Final response')
})

test('ordered files, model sequences and query cursors survive mixed updates', async (t) => {
  const f = await fixture(t)
  await f.send('Earlier request.')
  const first = await f.state()
  const files = []
  for (const name of ['photo.bin', 'notes.bin']) {
    const response = await fetch(f.url + '/api/attachments', {
      method: 'POST',
      body: Buffer.from('Private bytes'),
      headers: { origin: f.url, 'x-csrf-token': first.csrf, 'x-rgos-name': name },
    })
    assert.equal(response.status, 201)
    files.unshift(await response.json())
  }
  await f.send('', { attachmentIds: files.map((file) => file.id) })
  const draft = await f.compare(first)
  assert.deepEqual(draft.messages[0].attachments, files)
  let sequence = true
  f.reply = () => {
    if (!sequence) return 'Final answer'
    sequence = false
    return JSON.stringify({ text: 'Plan', steps: [{ model: 'chatgpt', task: 'Finalize' }] })
  }
  await f.send('Finalize this plan.')
  const finished = await f.compare(merge(first, draft))
  assert.deepEqual(finished.messages.at(-1).route, ['claude', 'chatgpt'])
  assert.ok(!finished.messages.some((m) => m.attachments))
  await f.compare(first)
})

test('invalid, ambiguous, expired and pre-restart cursors safely return full state', async (t) => {
  const f = await fixture(t)
  await f.send('Previous turn')
  const first = await f.state()
  assert.deepEqual(await f.state('invalid'), first)
  assert.deepEqual(await f.state(first.cursor + '&since=' + first.cursor), first)
  for (let i = 0; i < 257; i++) await f.action({ ...bot('Name ' + i), type: 'updateBot', botId: f.botId })
  const current = await f.state()
  assert.deepEqual(await f.state(first.cursor), current)
  f.reply = () => new Promise(() => {})
  await f.send('Interrupted')
  const working = await f.state()
  f.restart()
  const restarted = await f.state(working.cursor)
  assert.notEqual(restarted.cursor, working.cursor)
  assert.equal(restarted.delta, undefined)
  assert.equal(restarted.messages.length, 4)
  assert.equal(restarted.runs.at(-1).status, 'paused')
  assert.deepEqual(restarted, await f.state())
})

test('excluding a quoted source reaches nested replies and later prompts across restart', async (t) => {
  const f = await fixture(t)
  let prompt
  f.reply = (p) => {
    prompt = p
    return p.includes('HiddenCedar') ? 'CopiedCedar' : 'Independent'
  }
  const first = await f.send('Keep the code HiddenCedar.')
  const initial = await f.state()
  const second = await f.send('Summarize it.', { replyTo: initial.messages[0].id, quoteRange: [14, 25] })
  const quote = (await f.state()).messages.at(-1).id
  f.reply = (p) => {
    prompt = p
    return 'DerivedCedar'
  }
  const third = await f.send('Use that summary.', { replyTo: quote })
  const before = await f.state()
  const newest = before.messages.at(-1).id
  await f.action({ type: 'setRecall', runId: first.runId, excluded: true })
  const hidden = await f.compare(before)
  assert.equal(hidden.runs.length, 3)
  assert.equal(hidden.runs.find((r) => r.id === third.runId).blockedBy, first.runId)
  for (const row of [second, third]) assert.ok(hidden.runs.find((r) => r.id === row.runId)?.recallBlocked)
  assert.ok(!hidden.messages.some((m) => m.context || m.quoteRange))
  f.restart()
  await assert.rejects(f.send('Can I use this?', { replyTo: newest }), /excluded|allowed model/)
  f.reply = (p) => {
    prompt = p
    return 'Fresh note'
  }
  await f.send('Can I use this?')
  await setImmediate()
  assert.doesNotMatch(prompt, /HiddenCedar|CopiedCedar|DerivedCedar|Summarize it|Use that summary/)
  const saved = await f.state()
  await f.action({ type: 'setRecall', runId: first.runId, excluded: false })
  const restored = await f.compare(saved)
  assert.equal(restored.runs.length, 3)
  assert.ok(!restored.runs.some((r) => r.recallBlocked))
  assert.deepEqual(restored.messages.find((m) => m.runId === third.runId && !m.botId).context, [quote])
  assert.deepEqual(restored.messages.find((m) => m.runId === second.runId && !m.botId).quoteRange, [14, 25])
  await f.send('Please summarize it.', { replyTo: newest })
  await setImmediate()
  assert.match(prompt, /DerivedCedar/)
})

test('a cited answer inherits all its source exclusions without removing unrelated notes', async (t) => {
  const f = await fixture(t)
  const a = await f.send('Northport skylight selected fern green.')
  const b = await f.send('Northport skylight selected 4 panels.')
  for (let n = 0; n < 101; n++) await f.send('Independent delivery ' + n)
  let last
  f.reply = (prompt) => {
    last = prompt
    return prompt.endsWith('What did we decide for the Northport skylight?')
      ? 'Combined evidence marker'
      : 'Fresh note'
  }
  const answer = await f.send('What did we decide for the Northport skylight?')
  const snapshot = await f.state()
  assert.equal(snapshot.messages.at(-1).context.length, 2)
  for (const row of [a, b]) await f.action({ type: 'setRecall', runId: row.runId, excluded: true })
  const hidden = await f.compare(snapshot)
  assert.ok(hidden.runs.find((r) => r.id === answer.runId).recallBlocked)
  assert.equal(hidden.messages.at(-1).context, undefined)
  await f.action({ type: 'setRecall', runId: a.runId, excluded: false })
  const half = await f.state()
  assert.ok(half.runs.find((r) => r.id === answer.runId).recallBlocked)
  assert.equal(half.runs.find((r) => r.id === answer.runId).blockedBy, b.runId)
  assert.deepEqual(half.messages.at(-1).context, [snapshot.messages[0].id])
  await f.send('Summarize recent events')
  await setImmediate()
  assert.match(last, /Independent delivery 100/)
  assert.doesNotMatch(last, /Combined evidence marker|4 panels/)
  await f.action({ type: 'setRecall', runId: b.runId, excluded: false })
  assert.equal((await f.state()).runs.find((r) => r.id === answer.runId).recallBlocked, undefined)
})
