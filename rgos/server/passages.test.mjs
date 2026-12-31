import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'
import { runWithFallback } from './providers.mjs'

function open(t, path = ':memory:') {
  const calls = []
  const app = createRuntime({
    path,
    availability: async () => ({}),
    memoryOptions: { env: {} },
    runWithFallback: (order, input, opts) =>
      runWithFallback(order, input, {
        ...opts,
        run: async (provider, prompt) => {
          calls.push({ provider, prompt })
          return app.reply?.(provider, prompt) ?? 'Acknowledged'
        },
      }),
  })
  t.after(() => app.close())
  async function dispatch(action) {
    const { runId } = await app.action(action)
    await setImmediate()
    const state = await app.snapshot()
    return state.runs.find((r) => r.id === runId)
  }
  return Object.assign(app, {
    calls,
    bot: (order = ['claude', 'gemini']) => app.action({ type: 'createBot', name: 'Ada', order }),
    send: (bot, text) => dispatch({ type: 'send', threadId: bot.threadId, text, requestId: randomUUID() }),
    resume: (runId) => dispatch({ type: 'resume', runId }),
  })
}

const quoted = (source, extra = {}) => ({
  type: 'send',
  threadId: source.threadId,
  text: 'Clarify this part',
  requestId: randomUUID(),
  replyTo: source.id,
  quoteRange: [8, 19],
  ...extra,
})
test('selected passages use normalized offsets, never route quoted mentions and preserve the exact text on revision', async (t) => {
  const app = open(t)
  const a = await app.bot()
  const b = await app.action({ type: 'createBot', name: 'Bob', order: ['claude', 'gemini'] })
  const group = await app.action({ type: 'createGroup', title: 'Group', botIds: [a.botId, b.botId] })
  await app.send(group, 'EXCLUDED_HEADER\r\n@everyone 🍏\nother words')
  const [source] = (await app.snapshot()).messages
  const cursor = (await app.snapshot()).cursor
  app.calls.length = 0
  const payload = quoted(source, { quoteRange: [16, 28] })
  const r = await app.action(payload)
  await setImmediate()
  assert.equal(app.calls.length, 1)
  assert.ok(app.calls[0].prompt.includes('"text":"@everyone 🍏"'))
  assert.doesNotMatch(app.calls[0].prompt, /EXCLUDED_HEADER|other words/)
  const delta = await app.snapshot(cursor)
  assert.equal(delta.delta, true)
  const owner = delta.messages.find((m) => m.runId === r.runId && !m.botId)
  assert.deepEqual(owner.quoteRange, [16, 28])
  assert.deepEqual(owner.context, [source.id])
  assert.equal((await app.action(payload)).type, 'duplicate')
  await assert.rejects(app.action({ ...payload, quoteRange: [16, 25] }), /already used/)
  const revision = quoted(source, {
    text: 'Try once more',
    botId: a.botId,
    reviseRun: r.runId,
    quoteRange: undefined,
  })
  await app.action(revision)
  await setImmediate()
  assert.equal((await app.action(revision)).type, 'duplicate')
  assert.ok(app.calls.at(-1).prompt.includes('"text":"@everyone 🍏"'))
  await assert.rejects(app.action({ ...revision, requestId: randomUUID(), quoteRange: [1, 4] }))
  await app.action({ type: 'setRecall', runId: source.runId, excluded: true })
  for (const m of (await app.snapshot()).messages) assert.equal(m.quoteRange, undefined)
  await assert.rejects(app.action(quoted(source, { quoteRange: [16, 28] })))
})
test('empty, malformed, split-surrogate, oversized and invalid selections cannot create a request', async (t) => {
  const app = open(t)
  const a = await app.bot()
  await app.send(a, ' 🍏 and ' + 'x'.repeat(4500))
  const [source] = (await app.snapshot()).messages
  for (const quoteRange of [
    [1, 2],
    [2, 4],
    [0, 1],
    [0, 0],
    ['1', 4],
    [0, 3.5],
    null,
    [-1, 2],
    [1, 5000],
    [0, 4001],
    [7000, 7001],
    [5, 4],
    [0, 3, 7],
    {},
    'bad',
  ]) {
    await assert.rejects(app.action(quoted(source, { quoteRange })), /passage/)
  }
  await assert.rejects(app.action(quoted(source, { replyTo: undefined, quoteRange: [1, 3] })), /passage/)
  assert.equal((await app.snapshot()).messages.length, 2)
})
test('a selected passage is permission checked again after pause, restore and manual retry', async (t) => {
  const app = open(t)
  const a = await app.bot()
  await app.send(a, 'example selected passage')
  const [source] = (await app.snapshot()).messages
  app.reply = () => {
    throw Object.assign(Error(), { code: 'quota' })
  }
  const r = await app.action(quoted(source, { quoteRange: [8, 16] }))
  await setImmediate()
  const count = app.calls.length
  await app.action({ type: 'setRecall', runId: source.runId, excluded: true })
  assert.equal((await app.resume(r.runId)).status, 'paused')
  assert.equal(app.calls.length, count)
  app.reply = undefined
  await app.action({ type: 'setRecall', runId: source.runId, excluded: false })
  assert.equal((await app.resume(r.runId)).status, 'done')
  assert.ok(app.calls.at(-1).prompt.includes('"text":"selected"'))
})

test('page revisions quote one source and cannot delegate, plan, request a computer or recall chat history', async (t) => {
  const app = open(t)
  const a = await app.bot()
  const b = await app.action({ type: 'createBot', name: 'Jo', order: ['claude'] })
  const group = await app.action({ type: 'createGroup', title: 'Desk', botIds: [a.botId, b.botId] })
  app.reply = () => 'OMITTED first section\n\n## Editor\n\nA quiet day.'
  await app.send(group, 'PRIVATE chat history')
  const [owner, source] = (await app.snapshot()).messages
  const edit = quoted(source, {
    type: 'editPage',
    botId: a.botId,
    quoteRange: [source.text.indexOf('##'), source.text.length],
  })
  for (const extra of [
    { botId: b.botId },
    { botId: null },
    { replyTo: owner.id },
    { replyTo: undefined },
    { vision: true },
    { reviseRun: source.runId },
  ]) {
    await assert.rejects(app.action({ ...edit, ...extra }))
  }
  app.calls.length = 0
  app.reply = () =>
    JSON.stringify({
      text: '## Edited',
      handoffs: [{ botId: b.botId, task: 'Another review' }],
      steps: [{ model: 'gemini', task: 'Review' }],
      computer: 'youtube',
    })
  const { runId } = await app.action(edit)
  await setImmediate()
  assert.equal(app.calls.length, 1)
  assert.match(app.calls[0].prompt, /A quiet day/)
  assert.doesNotMatch(app.calls[0].prompt, /PRIVATE|OMITTED|Another review/)
  assert.equal((await app.action(edit)).type, 'duplicate')
  await assert.rejects(app.action({ ...edit, type: 'send' }), /already used/)
  const messages = (await app.snapshot()).messages.filter((m) => m.runId === runId)
  assert.equal(messages.length, 2)
  assert.equal(messages[1].text, '## Edited')
  assert.equal(messages[1].computer, undefined)
  assert.equal(messages[1].status, 'done')
  await app.action({ type: 'setRecall', runId: source.runId, excluded: true })
  await assert.rejects(app.action({ ...edit, requestId: randomUUID() }), /excluded/)
})
test('restarting a paused page edit retains its source check and direct-only mode', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-page-edit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'pages.db')
  const app = open(t, path)
  const bot = await app.bot(['claude'])
  await app.send(bot, 'HISTORY')
  const [, source] = (await app.snapshot()).messages
  app.reply = () => {
    throw Object.assign(Error(), { code: 'quota' })
  }
  const edit = quoted(source, { botId: bot.botId, type: 'editPage', quoteRange: undefined })
  const { runId } = await app.action(edit)
  await setImmediate()
  assert.equal(app.taskDetails(runId).status, 'paused')
  app.close()
  const restarted = open(t, path)
  await restarted.action({ type: 'setRecall', runId: source.runId, excluded: true })
  assert.equal((await restarted.resume(runId)).status, 'paused')
  assert.equal(restarted.calls.length, 0)
  await restarted.action({ type: 'setRecall', runId: source.runId, excluded: false })
  restarted.reply = () => JSON.stringify({ text: 'Updated', computer: 'youtube' })
  assert.equal((await restarted.resume(runId)).status, 'done')
  assert.equal(restarted.calls.length, 1)
  assert.match(restarted.calls[0].prompt, /Acknowledged/)
  assert.doesNotMatch(restarted.calls[0].prompt, /HISTORY/)
  assert.equal((await restarted.snapshot()).messages.at(-1).computer, undefined)
})
