import test from 'node:test'
import assert from 'node:assert/strict'
import { createRuntime } from './runtime.mjs'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'avatar-chat-'))
  const open = () =>
    createRuntime({
      path: join(directory, 'chat.sqlite'),
      availability: async () => ({}),
      runWithFallback: async () => assert.fail('unexpected model request'),
    })
  let app = open()
  t.after(() => {
    app.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const action = (p) => app.action(p)
  const create = (name) => action({ type: 'createBot', name, order: ['claude'] })
  async function ask(threadId, text) {
    const { runId, status } = await action({ type: 'send', threadId, text, requestId: randomUUID() })
    assert.equal(status, 'done')
    return (await app.snapshot()).messages.find((m) => m.runId === runId && m.botId)
  }
  return {
    action,
    create,
    ask,
    snapshot: (since) => app.snapshot(since),
    reopen() {
      app.close()
      app = open()
    },
  }
}
const confirm = (m, letters) => ({ type: 'confirmBotAvatar', messageId: m.id, confirmed: true, letters })

test('a roster-wide preview survives restart and saves unique editable initials in one transaction', async (t) => {
  const f = setup(t)
  const lead = await f.create('Lead')
  for (const name of ['Creative Studio', 'Content Strategist', 'QA', 'Editor 2', 'PR Manager'])
    await f.create(name)
  const m = await f.ask(
    lead.threadId,
    'Hey, can you change all of the profile pictures for each bot to name abbreviations, 3 letters max?',
  )
  const letters = m.avatarReview.items.map((t) => t.letters)
  assert.deepEqual(letters, ['L', 'CS', 'CST', 'QA', 'E2', 'PM'])
  assert((await f.snapshot()).bots.every((b) => !b.appearance))
  f.reopen()
  await assert.rejects(f.action({ ...confirm(m, letters), confirmed: false }))
  await assert.rejects(f.action(confirm(m, [...letters.slice(0, -1), 'longer'])))
  assert((await f.snapshot()).bots.every((b) => !b.appearance))
  letters[0] = 'LD'
  const cursor = (await f.snapshot()).cursor
  await f.action(confirm(m, letters))
  const result = await f.snapshot(cursor)
  assert(!result.messages.find((r) => r.id === m.id).avatarReview)
  await assert.rejects(f.action(confirm(m, letters)))
  f.reopen()
  assert.deepEqual(
    (await f.snapshot()).bots.map((b) => b.appearance.letters),
    letters,
  )
})

test('a roster preview refuses a renamed, added or concurrently edited target', async (t) => {
  const f = setup(t),
    a = await f.create('Lead'),
    b = await f.create('West')
  const m = await f.ask(a.threadId, 'Set all avatars to initials')
  await f.create('East')
  await assert.rejects(f.action(confirm(m, ['L', 'W'])), /changed/)
  const review = await f.ask(a.threadId, "Set West's avatar to WE")
  const newer = await f.ask(a.threadId, 'Change West’s profile picture to WX')
  assert.equal(newer.avatarReview.items[0].letters, 'WX')
  await f.action(confirm(newer, ['WX']))
  await assert.rejects(f.action(confirm(review, ['WE'])), /changed/)
  const next = await f.ask(a.threadId, "Change West's profile picture to W")
  await f.action({ type: 'updateBot', botId: b.botId, name: 'Test', order: ['claude'] })
  await assert.rejects(f.action(confirm(next, ['W'])), /changed/)
  assert.equal((await f.snapshot()).bots[1].appearance.letters, 'WX')
})
test('single photo and initials replace each other without touching other profiles', async (t) => {
  const f = setup(t),
    a = await f.create('Lead')
  await f.create('Studio')
  const peer = await f.create('Studio 3')
  const picture = await f.ask(a.threadId, "Change Studio 3's profile photo")
  assert.deepEqual(
    picture.avatarReview.items.map((x) => x.id),
    [peer.botId],
  )
  await assert.rejects(f.action(confirm(picture, ['X'])))
  await f.action({ ...confirm(picture), pixels: Buffer.alloc(96 * 96 * 3, 120).toString('base64') })
  const s = await f.snapshot()
  assert.equal(s.bots[2].appearance.photo, true)
  assert(!s.bots[1].appearance)
  const letters = await f.ask(a.threadId, "Set Studio 3's avatar to S3")
  await f.action(confirm(letters, ['S3']))
  const look = (await f.snapshot()).bots[2].appearance
  assert.equal(look.letters, 'S3')
  assert(!look.photo)
  const cancel = await f.ask(a.threadId, 'Change your profile photo')
  await f.action({ type: 'cancelBotAvatar', messageId: cancel.id })
  assert(!(await f.snapshot()).bots[0].appearance)
})
