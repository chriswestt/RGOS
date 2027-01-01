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
  const create = (name, appearance) => action({ type: 'createBot', name, order: ['claude'], appearance })
  async function ask(threadId, text) {
    const { runId, status } = await action({ type: 'send', threadId, text, requestId: randomUUID() })
    assert.equal(status, 'done')
    return (await app.snapshot()).messages.find((m) => m.runId === runId && m.botId)
  }
  return {
    action,
    create,
    ask,
    photo: (version) => app.avatarPhoto(version),
    snapshot: (since) => app.snapshot(since),
    reopen() {
      app.close()
      app = open()
    },
  }
}
const confirm = (m, letters) => ({ type: 'confirmBotAvatar', messageId: m.id, confirmed: true, letters })
const tile = { version: null, confirmed: true, shape: 'Tile', color: '#763ded' }

test('a comparison with the team makes a circle preview for only the named bot', async (t) => {
  const f = setup(t)
  const lead = await f.create('Lead')
  const studio = await f.create('Studio', { ...tile, letters: 'FX' })
  const before = (await f.snapshot()).bots
  const review = await f.ask(lead.threadId, 'Make Studio a circle like everybody else, not a square. Profile pic.')
  assert.equal(review.avatarReview.shapeOnly, true)
  assert.equal(review.avatarReview.batch, false)
  assert.deepEqual(review.avatarReview.items.map((item) => item.id), [studio.botId])
  assert.equal(review.avatarReview.items[0].shape, 'Circle')
  await assert.rejects(f.action({ ...confirm(review), confirmed: false }))
  await assert.rejects(f.action(confirm(review, ['NEW'])))
  await assert.rejects(f.action({ ...confirm(review), pixels: Buffer.alloc(96 * 96 * 3).toString('base64') }))
  assert.deepEqual((await f.snapshot()).bots, before)
  f.reopen()
  await f.action(confirm(review))
  const [unchanged, updated] = (await f.snapshot()).bots
  assert.deepEqual(unchanged, before[0])
  assert.equal(updated.appearance.letters, 'FX')
  assert.equal(updated.appearance.color, tile.color)
  assert.equal(updated.appearance.shape, 'Circle')
  await assert.rejects(f.action(confirm(review)), /closed/)
})

test('rounding a saved photo keeps its pixels, rejects stale reviews and respects cancellation', async (t) => {
  const f = setup(t)
  const bot = await f.create('Design', { ...tile, pixels: Buffer.alloc(96 * 96 * 3, 123).toString('base64') })
  const before = (await f.snapshot()).bots[0].appearance
  const image = f.photo(before.version)
  const ask = () => f.ask(bot.threadId, 'Make your avatar round.')
  const cancel = await ask()
  await f.action({ type: 'cancelBotAvatar', messageId: cancel.id })
  assert.deepEqual((await f.snapshot()).bots[0].appearance, before)
  const stale = await ask()
  await f.action(confirm(await ask()))
  await assert.rejects(f.action(confirm(stale)), /changed/)
  const saved = (await f.snapshot()).bots[0].appearance
  assert.equal(saved.shape, 'Circle')
  assert.equal(saved.color, tile.color)
  assert.equal(saved.photo, true)
  assert.deepEqual(f.photo(saved.version), image)
})

test('circle requests cannot target a team, an ambiguous recipient or a built-in icon', async (t) => {
  const f = setup(t)
  const lead = await f.create('Lead', { ...tile, letters: 'L' })
  const studio = await f.create('Studio', { ...tile, letters: 'FX' })
  await f.create('Art', { ...tile, icon: 'BotSquare' })
  const group = await f.action({ type: 'createGroup', title: 'Team', botIds: [lead.botId, studio.botId] })
  const before = (await f.snapshot()).bots
  for (const phrase of [
    'Set all avatars to circles',
    'Make your avatar and Studio’s avatar circular',
    'Change Studio’s profile picture from a circle to a square',
    'Make Art’s avatar a circle',
  ]) assert.equal((await f.ask(lead.threadId, phrase)).avatarReview, undefined)
  assert.equal((await f.ask(group.threadId, 'Make your avatar round')).avatarReview, undefined)
  assert.deepEqual((await f.snapshot()).bots, before)
})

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
