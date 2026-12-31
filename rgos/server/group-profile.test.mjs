import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRuntime } from './runtime.mjs'

const emblem = { icon: 'Pilot', shape: 'Hexagon', color: '#3064d8' }
const glyph = { icon: 'BotCloud', shape: 'Circle', color: '#1e87fc' }

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-group-profile-'))
  const path = join(dir, 'chat.sqlite')
  const calls = [],
    events = []
  let app
  t.after(() => {
    app?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  function start() {
    app?.close()
    app = createRuntime({
      path,
      memoryOptions: { env: {} },
      availability: async () => ({}),
      onChange(event) {
        events.push(event)
      },
      async runWithFallback([provider], prompt) {
        calls.push(prompt)
        return { provider, text: 'A reply' }
      },
    })
  }
  start()
  const action = (data) => app.action(data)
  const snapshot = (cursor) => app.snapshot(cursor)
  const bot = (name) => action({ type: 'createBot', name, order: ['claude'] })
  const a = await bot('North'),
    b = await bot('West')
  const botIds = [a.botId, b.botId]
  const { threadId } = await action({ type: 'createGroup', title: 'Crew', botIds })
  const read = async () => (await snapshot()).threads.find((thread) => thread.id === threadId)
  const edit = (patch) =>
    action({
      type: 'editGroup',
      threadId,
      expectedTitle: 'Crew',
      expectedAvatar: null,
      title: 'Crew',
      groupAvatar: emblem,
      ...patch,
    })
  return { action, snapshot, threadId, a, b, botIds, read, edit, calls, events, start, path }
}

test('a group rename and icon change survive restart and reset without disturbing chats, permissions or mutes', async (t) => {
  const f = await fixture(t)
  const { threadId } = f
  const settings = { [f.a.botId]: 'mute', [f.b.botId]: 'mine' }
  await f.action({ type: 'setGroupAlerts', threadId, settings, expected: null })
  await f.action({ type: 'send', threadId, text: 'Draft one line.', requestId: 'one' })
  await t.waitFor(async () => assert.equal((await f.snapshot()).runs[0].status, 'done'))
  const before = await f.snapshot()
  const prior = await f.read()
  assert.equal(Object.hasOwn(prior, 'groupAvatar'), false)
  const event = await f.edit({ title: '  New crew 🎥  ' })
  assert.deepEqual(event, { type: 'thread', threadId })
  assert.deepEqual(f.events.at(-1), event)
  const current = { ...prior, title: 'New crew 🎥', groupAvatar: emblem }
  const after = await f.snapshot()
  assert.deepEqual(
    after.threads,
    before.threads.map((thread) => (thread.id === threadId ? current : thread)),
  )
  for (const field of ['runs', 'messages', 'bots', 'profileRevisions'])
    assert.deepEqual(after[field], before[field])
  const delta = await f.snapshot(before.cursor)
  assert.equal(delta.delta, true)
  assert.deepEqual(delta.threads, after.threads)
  assert.deepEqual(delta.messages, [])
  assert.deepEqual(delta.runs, [])
  f.start()
  assert.deepEqual(await f.read(), current)
  await f.edit({
    expectedTitle: current.title,
    title: current.title,
    expectedAvatar: { color: emblem.color, shape: emblem.shape, icon: emblem.icon },
    groupAvatar: null,
  })
  f.start()
  assert.deepEqual(await f.read(), { ...prior, title: current.title })
  assert.equal(f.calls.length, 1)
})

test('concurrent changes check both the original title and avatar before accepting either write', async (t) => {
  const f = await fixture(t)
  const [icon, rename] = await Promise.allSettled([f.edit(), f.edit({ title: 'Stale', groupAvatar: null })])
  assert.equal(icon.status, 'fulfilled')
  assert.equal(rename.status, 'rejected')
  assert.match(rename.reason.message, /group changed/)
  assert.equal((await f.read()).title, 'Crew')
  await f.edit({ expectedAvatar: emblem, title: 'Saved' })
  await assert.rejects(f.edit({ expectedAvatar: emblem, groupAvatar: glyph }), /group changed/)
  await assert.rejects(
    f.edit({ expectedTitle: 'Saved', expectedAvatar: glyph, groupAvatar: null }),
    /group changed/,
  )
  const latest = await f.read()
  assert.equal(latest.title, 'Saved')
  assert.deepEqual(latest.groupAvatar, emblem)
  const db = new DatabaseSync(f.path)
  try {
    db.exec(
      "CREATE TRIGGER fixture BEFORE UPDATE ON group_appearance BEGIN SELECT RAISE(ABORT, 'simulated storage failure'); END;",
    )
    await assert.rejects(
      f.edit({ expectedTitle: 'Saved', expectedAvatar: emblem, title: 'Partial', groupAvatar: glyph }),
      /simulated storage failure/,
    )
  } finally {
    db.close()
  }
  assert.deepEqual(await f.read(), latest)
})

test('profile edits reject direct chats, member changes, unsafe names, arbitrary fields and image data', async (t) => {
  const f = await fixture(t)
  const before = await f.snapshot()
  const rejected = (patch) => assert.rejects(f.edit(patch), { expose: true })
  await rejected({ threadId: f.a.threadId, expectedTitle: 'North' })
  await rejected({ threadId: 'unknown' })
  for (const key of [
    'botIds',
    'members',
    'isGroup',
    'order',
    'instructions',
    'appearance',
    'expectedMembers',
  ]) {
    await rejected({ [key]: f.botIds.slice().reverse() })
  }
  for (const title of [
    null,
    [],
    '  ',
    'x'.repeat(101),
    '\u200b',
    'a\nb',
    'a\u0000b',
    'a\u202eb',
    'one\u2028two',
    '\ud800',
  ]) {
    await rejected({ title })
  }
  for (const invalid of [
    undefined,
    '',
    false,
    [],
    {},
    { ...glyph, icon: 'Unknown' },
    { ...glyph, shape: 'Square' },
    { ...glyph, color: '#455366' },
    { ...glyph, color: 'url(https://example.invalid)' },
    { ...glyph, icon: [glyph.icon] },
    { ...glyph, pixels: 'base64' },
    { ...glyph, robot: {} },
    { ...glyph, photo: 'data:image/jpeg;base64,abcd' },
    { ...glyph, botIds: [] },
  ]) {
    await rejected({ groupAvatar: invalid })
    await rejected({ expectedAvatar: invalid })
  }
  const after = await f.snapshot()
  assert.deepEqual(after.threads, before.threads)
  assert.deepEqual(after.bots, before.bots)
  assert.deepEqual(after.runs, [])
  assert.deepEqual(f.calls, [])
})

test('a pre-existing auto-named group can keep a long title or replace it with a normal name', async (t) => {
  const f = await fixture(t)
  const title = 'a'.repeat(64) + ' + ' + 'b'.repeat(64)
  const db = new DatabaseSync(f.path)
  try {
    db.prepare('UPDATE threads SET title=? WHERE id=?').run(title, f.threadId)
  } finally {
    db.close()
  }
  await f.edit({ title, expectedTitle: title })
  assert.equal((await f.read()).title, title)
  await assert.rejects(
    f.edit({ expectedTitle: title, expectedAvatar: emblem, title: title + '!' }),
    /100 characters/,
  )
  await f.edit({ expectedTitle: title, expectedAvatar: emblem, title: 'Renamed' })
  assert.equal((await f.read()).title, 'Renamed')
})

test('bot and group pickers accept the same new glyphs, new colors and original style options', async (t) => {
  const f = await fixture(t)
  const glyphs = [
    'BotRound',
    'BotCloud',
    'BotSquare',
    'BotSpark',
    'BotClover',
    'BotDrop',
    'BotStar',
    'BotEgg',
    'BotPill',
    'BotTriangle',
    'BotArch',
    'BotSun',
    'BotHex',
    'BotFrost',
  ]
  const colors = [
    '#ffffff',
    '#a36d3a',
    '#fe3241',
    '#fc670e',
    '#f69412',
    '#14c16f',
    '#14baa5',
    '#1e87fc',
    '#925dfc',
    '#fd369b',
    '#777777',
  ]
  const legacy = [
    '#3064d8',
    '#5855ba',
    '#763ded',
    '#b82261',
    '#d72038',
    '#e16b16',
    '#b17a0e',
    '#26804d',
    '#096e66',
    '#0c8eac',
  ]
  const options = [
    ...glyphs.map((icon, i) => ({ icon, shape: 'Circle', color: colors[i % colors.length] })),
    ...legacy.map((color) => ({ ...emblem, color })),
    { ...glyph, shape: 'Flower' },
    { ...emblem, color: '#ffffff' },
  ]
  let version = null,
    expectedAvatar = null
  const save = (style) =>
    f.action({
      type: 'updateBot',
      botId: f.a.botId,
      name: 'North',
      order: ['claude'],
      appearance: { ...style, confirmed: true, version },
    })
  for (const style of options) {
    await save(style)
    await f.edit({ expectedAvatar, groupAvatar: style })
    const state = await f.snapshot()
    const saved = state.bots.find((b) => b.id === f.a.botId).appearance
    version = saved.version
    assert.deepEqual(saved, { ...style, version })
    expectedAvatar = state.threads.find((thread) => thread.id === f.threadId).groupAvatar
    assert.deepEqual(expectedAvatar, style)
  }
  await assert.rejects(save({ ...glyph, icon: 'BotURL' }), { expose: true })
  await save({ ...glyph, color: '#455366' }) // Old bot fallback remains accepted.
  assert.deepEqual(f.calls, [])
})
