import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setImmediate as flush } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'
async function setup(t) {
  const path = join(mkdtempSync(join(tmpdir(), 'rgos-reactions-')), 'chat.sqlite')
  const calls = []
  const start = () =>
    createRuntime({
      path,
      availability: async () => ({}),
      memoryOptions: { env: {} },
      runWithFallback: async ([provider], prompt) => {
        calls.push(prompt)
        return {
          provider,
          text: JSON.stringify({
            text: 'Here is the draft',
            reaction: '👍',
            botId: 'not-the-actor',
            messageId: 'not-the-target',
          }),
        }
      },
    })
  let app = start()
  t.after(() => app.close())
  const bot = await app.action({ type: 'createBot', name: 'Parker', order: ['claude'] })
  const send = async (text, requestId) => {
    await app.action({ type: 'send', threadId: bot.threadId, requestId, text })
    await flush()
  }
  await send('First note', 'one')
  return {
    get app() {
      return app
    },
    restart: () => {
      app.close()
      app = start()
    },
    send,
    calls,
    bot,
  }
}
test('owner and bot reactions have independent actors and remain in full and incremental transcripts', async (t) => {
  const f = await setup(t)
  const first = await f.app.snapshot()
  const [request, reply] = first.messages
  assert.deepEqual(request.reactions, [{ botId: f.bot.botId, emoji: '👍' }])
  assert.equal(reply.reactions, undefined)
  const choose = (emoji, active = true) =>
    f.app.action({ type: 'react', messageId: request.id, emoji, active })
  await choose('👍')
  await choose('👍')
  await choose('👩🏽‍💻')
  const delta = await f.app.snapshot(first.cursor)
  assert.deepEqual(delta.messages[0].reactions, [
    { botId: f.bot.botId, emoji: '👍' },
    { emoji: '👍' },
    { emoji: '👩🏽‍💻' },
  ])
  assert.equal(delta.messages[0].text, 'First note')
  await choose('👍', false)
  f.restart()
  const state = await f.app.snapshot()
  assert.deepEqual(state.messages[0].reactions, [{ botId: f.bot.botId, emoji: '👍' }, { emoji: '👩🏽‍💻' }])
  assert.equal(f.calls.length, 1)
  await f.send('Second note', 'two')
  assert.ok(!f.calls[1].includes('👩🏽‍💻'))
})
test('malformed, impersonated and invalid message reactions never modify the thread', async (t) => {
  const f = await setup(t)
  const state = await f.app.snapshot()
  const base = { type: 'react', active: true, messageId: state.messages[1].id, emoji: '🔥' }
  for (const bad of [
    { emoji: 'no' },
    { emoji: '😀😀' },
    { emoji: ' ' },
    { emoji: '✅\n' },
    { active: 'false' },
    { messageId: 'missing' },
    { botId: f.bot.botId },
    { active: null },
  ])
    await assert.rejects(f.app.action({ ...base, ...bad }))
  assert.deepEqual((await f.app.snapshot()).messages, state.messages)
  assert.equal(f.calls.length, 1)
})
