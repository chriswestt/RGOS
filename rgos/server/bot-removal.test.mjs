import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from './runtime.mjs'

test('a bot can remove a named peer outside its group after owner confirmation', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-roster-'))
  const open = () =>
    createRuntime({
      path: join(directory, 'chat.sqlite'),
      availability: async () => ({}),
      runWithFallback: async () => assert.fail('roster requests must work locally'),
    })
  let app = open()
  t.after(() => {
    app.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const create = (name) => app.action({ type: 'createBot', name, order: ['claude'] })
  const lead = await create('Lead'),
    peer = await create('Peer'),
    target = await create('Helper')
  const group = (ids) => app.action({ type: 'createGroup', title: 'Team', botIds: ids })
  const source = await group([lead.botId, peer.botId])
  const other = await group([peer.botId, target.botId])
  const send = (threadId, text) => app.action({ type: 'send', threadId, text, requestId: randomUUID() })
  const review = async () => {
    const { runId } = await send(source.threadId, 'Can you delete Helper bot?')
    const state = await app.snapshot()
    const card = state.messages.find((m) => m.runId === runId && m.botRemoval)
    assert.deepEqual(card.botRemoval, { id: target.botId, name: 'Helper' })
    assert.equal(card.botId, lead.botId)
    return {
      type: 'confirmBotRemoval',
      messageId: card.id,
      botId: target.botId,
      name: 'Helper',
      confirmed: true,
    }
  }
  const change = await review()
  const cursor = (await app.snapshot()).cursor
  await assert.rejects(app.action({ ...change, confirmed: false }), /Review/)
  assert.equal((await app.snapshot()).bots.length, 3)
  await app.action(change)
  const updated = await app.snapshot(cursor)
  assert.ok(!updated.delta)
  assert.equal(updated.bots.length, 2)
  assert.ok(!updated.threads.some((t) => t.id === target.threadId))
  assert.deepEqual(updated.threads.find((t) => t.id === other.threadId).botIds, [peer.botId])
  assert.ok(
    updated.messages.some((m) => m.id === change.messageId && !m.botRemoval && /Deleted Helper/.test(m.text)),
  )
  await assert.rejects(send(target.threadId, 'Hello'), /Unknown conversation/)
  assert.ok(!app.editorModels(target.botId))
  app.close()
  app = open()
  const replacement = await create('Helper')
  assert.equal((await app.action(change)).type, 'duplicate')
  assert.ok((await app.snapshot()).bots.some((b) => b.id === replacement.botId))
})
