import assert from 'node:assert/strict'
import test from 'node:test'
import { mergeSnapshot } from '../../web/rgos/client.ts'
import { preview } from '../../web/rgos/optimistic.ts'

const providers = Object.fromEntries(
  ['claude', 'gemini', 'grok', 'chatgpt'].map((id) => [id, { ready: true, reason: '' }]),
)
const message = (id, runId, status, more = {}) => ({
  id,
  runId,
  threadId: 'home',
  botId: 'ada',
  status,
  text: 'Text ' + id,
  createdAt: 1,
  ...more,
})
const state = () => ({
  providers,
  bots: [
    { id: 'ada', name: 'Ada', instructions: 'Old', order: ['claude'] },
    { id: 'bo', name: 'Bo', instructions: '', order: ['grok'] },
  ],
  threads: [
    { id: 'home', title: 'Ada', botIds: ['ada'], group: false, updatedAt: 1 },
    { id: 'team', title: 'Ada', botIds: ['ada', 'bo'], group: true, updatedAt: 1 },
  ],
  runs: [
    { id: 'r1', threadId: 'home', status: 'done', createdAt: 1 },
    { id: 'r2', threadId: 'home', status: 'working', queued: true, createdAt: 2 },
    { id: 'r3', threadId: 'home', status: 'paused', createdAt: 3 },
  ],
  messages: [
    message('m1', 'r1', 'done'),
    message('q2', 'r2', 'done', { botId: null }),
    message('m2', 'r2', 'working', { progress: { phase: 'answer', started: 1 } }),
    message('m3', 'r3', 'paused'),
  ],
})
const run = (view, id) => view.runs.find((row) => row.id === id)
const row = (view, id) => view.messages.find((item) => item.id === id)

test('a read keeps the same object for everything that did not change', () => {
  const first = mergeSnapshot(undefined, state())
  const fresh = state()
  fresh.threads[0].updatedAt = 9
  const next = mergeSnapshot(first, { ...fresh, runs: [], messages: [], delta: true })
  assert.equal(next.bots, first.bots)
  assert.equal(next.providers, first.providers)
  assert.equal(next.messages, first.messages)
  assert.notEqual(next.threads, first.threads)
  assert.equal(next.threads[1], first.threads[1])
  assert.equal(next.threads[0].updatedAt, 9)
  // Removed, added and reordered entries must never be mistaken for the old list.
  const reordered = mergeSnapshot(first, { ...state(), bots: state().bots.reverse() })
  assert.deepEqual(reordered.bots.map((bot) => bot.id), ['bo', 'ada'])
  assert.deepEqual(mergeSnapshot(first, { ...state(), bots: state().bots.slice(1) }).bots.map((b) => b.id), ['bo'])
})

test('Stop shows at once, only on open work of that task', () => {
  const before = state()
  const view = preview({ type: 'stop', runId: 'r2' })(before)
  assert.deepEqual(run(view, 'r2'), { id: 'r2', threadId: 'home', status: 'stopped', createdAt: 2 })
  assert.equal(row(view, 'm2').status, 'stopped')
  assert.equal(row(view, 'm2').text, 'Stopped.')
  assert.equal(row(view, 'm2').progress, undefined)
  assert.equal(row(view, 'q2'), before.messages[1])
  assert.equal(row(view, 'm3'), before.messages[3])
  // A task that finished first keeps its answer.
  assert.deepEqual(preview({ type: 'stop', runId: 'r1' })(before), before)
  assert.equal(run(preview({ type: 'resume', runId: 'r3' })(before), 'r3').status, 'working')
  assert.deepEqual(preview({ type: 'resume', runId: 'r2' })(before), before)
  assert.deepEqual(before, state())
})

test('reactions repeat safely and leave a bot’s own reaction alone', () => {
  const add = preview({ type: 'react', messageId: 'm1', emoji: '👍', active: true })
  const remove = preview({ type: 'react', messageId: 'm1', emoji: '👍', active: false })
  const start = state()
  start.messages[0].reactions = [{ botId: 'ada', emoji: '👍' }]
  const once = add(start)
  assert.deepEqual(row(once, 'm1').reactions, [{ botId: 'ada', emoji: '👍' }, { emoji: '👍' }])
  assert.deepEqual(add(once), once)
  assert.deepEqual(row(remove(once), 'm1').reactions, [{ botId: 'ada', emoji: '👍' }])
})

test('renames reach the bot and its own chat, never a group of the same name', () => {
  const view = preview({ type: 'updateBot', botId: 'ada', name: 'Ada Two', instructions: 'New', order: ['grok'] })(state())
  assert.deepEqual(view.bots[0], { id: 'ada', name: 'Ada Two', instructions: 'New', order: ['grok'] })
  assert.deepEqual(view.threads.map((thread) => thread.title), ['Ada Two', 'Ada'])
  const group = preview({ type: 'editGroup', threadId: 'team', title: 'Crew', groupAvatar: null })(state())
  assert.deepEqual(group.threads.map((thread) => thread.title), ['Ada', 'Crew'])
})

test('actions with an unknown result are never shown early', () => {
  for (const type of ['send', 'compare', 'createBot', 'deleteBot', 'saveRoutine', 'answerQuestions'])
    assert.equal(preview({ type }), undefined)
})
