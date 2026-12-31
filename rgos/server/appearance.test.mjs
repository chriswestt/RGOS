import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { hash } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { inflateSync, crc32 } from 'node:zlib'
import { createRuntime } from './runtime.mjs'

const bot = { type: 'createBot', name: 'Test bot', order: ['claude'] }
const style = { confirmed: true, version: null, color: '#763ded', shape: 'Hexagon' }
const pixels = Buffer.alloc(96 * 96 * 3, 0x73).toString('base64')
function fixture(t, path = ':memory:', calls = []) {
  const app = createRuntime({
    path,
    memoryOptions: { env: {} },
    availability: async () => ({}),
    async runWithFallback(order, prompt) {
      calls.push(prompt)
      return { provider: order[0], text: 'Done' }
    },
  })
  t.after(() => app.close())
  return app
}

test('an old profile gains a searchable display title without changing tasks, permissions or prompts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-titles-'))
  const path = join(dir, 'legacy.sqlite')
  const legacy = new DatabaseSync(path)
  legacy.exec(`CREATE TABLE bots (
    id TEXT PRIMARY KEY, name TEXT UNIQUE COLLATE NOCASE, instructions TEXT, models TEXT);
    CREATE TABLE threads (
    id TEXT PRIMARY KEY, title TEXT, isGroup INTEGER, members TEXT, updatedAt INTEGER);
    INSERT INTO bots VALUES ('existing','River','Use concise answers.','["claude"]');
    INSERT INTO threads VALUES ('direct','River',0,'["existing"]',1);`)
  legacy.close()
  const before = fixture(t, path)
  const profile = (await before.snapshot()).bots[0]
  assert.deepEqual(profile, {
    id: 'existing',
    name: 'River',
    instructions: 'Use concise answers.',
    order: ['claude'],
  })
  await before.action({ type: 'send', threadId: 'direct', text: 'First', requestId: 'one' })
  await setImmediate()
  const update = { type: 'updateBot', botId: profile.id, ...profile }
  const title = 'Landing page specialist'
  const prior = await before.snapshot()
  await before.action({ ...update, roleTitle: ' ' + title + ' ' })
  const after = await before.snapshot()
  assert.deepEqual(after.bots, [{ ...profile, roleTitle: title }])
  for (const field of ['threads', 'runs', 'messages']) assert.deepEqual(after[field], prior[field])
  before.close()
  const prompts = []
  const app = fixture(t, path, prompts)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  await app.action(update) // Earlier clients omit the new field.
  assert.deepEqual((await app.snapshot()).bots, after.bots)
  await app.action({ type: 'send', threadId: 'direct', text: 'Another', requestId: 'two' })
  await setImmediate()
  assert.equal(prompts.length, 1)
  assert.match(prompts[0], /Use concise answers/)
  assert(!prompts[0].includes(title))
  await app.action({ ...update, roleTitle: '   ' })
  assert.deepEqual((await app.snapshot()).bots, [profile])
})

test('a stale editor cannot restore old model access or overwrite a newer profile while saving an avatar', async (t) => {
  const app = fixture(t)
  const initial = {
    ...bot,
    order: ['gemini', 'claude'],
    instructions: 'Private instructions 🎨',
    roleTitle: 'Editor',
    roleShared: true,
  }
  const { botId } = await app.action(initial)
  const guard = ({ id, name, order, instructions, roleTitle = '', roleShared = false }) => ({
    id,
    name,
    order,
    roleTitle,
    roleShared,
    instructionsHash: hash('sha256', JSON.stringify(instructions)),
  })
  const read = async () => (await app.snapshot()).bots[0]
  const first = await read()
  const stale = {
    type: 'updateBot',
    botId,
    name: first.name,
    instructions: first.instructions,
    order: first.order,
    appearance: style,
    expectedProfile: guard(first),
  }
  const conflict = async (payload) => {
    const before = await app.snapshot()
    await assert.rejects(app.action(payload), { expose: true, message: /profile changed/ })
    const after = await app.snapshot()
    for (const field of ['bots', 'threads', 'profileRevisions'])
      assert.deepEqual(after[field], before[field])
  }
  for (const expectedProfile of [null, {}, { ...guard(first), id: 'wrong' }, { ...guard(first), order: null }])
    await conflict({ ...stale, expectedProfile })
  // Compare each field independently. Existing authorized callers without a
  // guard can still update, while the older UI draft must be rejected.
  const edit = { ...initial, type: 'updateBot', botId, expectedRoleTitle: initial.roleTitle }
  for (const patch of [
    { order: ['claude'] },
    { order: ['claude', 'gemini'] },
    { instructions: 'New private instructions.' },
    { name: 'Renamed' },
    { roleShared: false },
    { roleTitle: 'New role' },
  ]) {
    await app.action({ ...edit, ...patch })
    await conflict(stale)
    await app.action({ ...edit, expectedRoleTitle: (await read()).roleTitle })
  }
  await app.action({ ...stale, expectedProfile: guard(await read()) })
  assert.equal((await read()).appearance.color, style.color)
})

test('invalid role titles roll back profile and avatar changes together', async (t) => {
  const app = fixture(t)
  const roleTitle = 'X'.repeat(48)
  const { botId } = await app.action({ ...bot, roleTitle })
  const state = await app.snapshot()
  assert.equal(state.bots[0].roleTitle, roleTitle)
  for (const value of [null, 3, [], {}, roleTitle + 'a', 'x\ny', 'x\0', '\u2028', '\u202e', '\udc00']) {
    const bad = { ...bot, name: 'Other', roleTitle: value, appearance: style }
    await assert.rejects(app.action(bad), /role title/)
    await assert.rejects(app.action({ ...bad, type: 'updateBot', botId, order: ['grok'] }), /role title/)
  }
  const current = await app.snapshot()
  assert.deepEqual(current.bots, state.bots)
  assert.deepEqual(current.threads, state.threads)
})

test('strict style, image and consent validation is atomic with bot edits', async (t) => {
  const app = fixture(t)
  for (const appearance of [
    null,
    [],
    {},
    { ...style, confirmed: false },
    { ...style, version: undefined },
    { ...style, confirmed: 'yes' },
    { ...style, icon: '<svg/>' },
    { ...style, icon: 'x'.repeat(512) },
    { ...style, shape: 'Triangle' },
    { ...style, color: 'url(https://example.invalid)' },
    { ...style, shape: ['Circle'] },
    { ...style, photo: 'data:image/svg+xml;base64,PHN2Zy8+' },
    { ...style, pixels: 'data:image/jpeg;base64,' + pixels },
    { ...style, pixels: pixels.slice(0, -1) },
    { ...style, pixels: pixels + 'a' },
    { ...style, pixels: pixels.slice(1) + '=' },
    { ...style, pixels: 97 },
    { ...style, pixels, icon: 'Pilot' },
    { ...style, keepPhoto: true },
    { ...style, pixels, keepPhoto: true },
    { version: null, confirmed: true, remove: true },
  ])
    await assert.rejects(app.action({ ...bot, appearance }), { expose: true })
  const state = await app.snapshot()
  assert.deepEqual(state.bots, [])
  assert.deepEqual(state.threads, [])
  const created = await app.action({ ...bot, appearance: { ...style, icon: 'Pilot' } })
  const before = (await app.snapshot()).bots[0]
  const update = { ...bot, type: 'updateBot', botId: created.botId, name: 'Changed' }
  await assert.rejects(
    app.action({ ...update, appearance: { ...style, version: before.appearance.version, pixels: 'bad' } }),
    { expose: true },
  )
  await assert.rejects(app.action({ ...update, appearance: style }), /synced avatar changed/)
  assert.deepEqual((await app.snapshot()).bots[0], before)
  assert.equal((await app.snapshot()).threads[0].title, bot.name)
})

test('all role icons and shapes persist as bounded metadata, and an omitted update leaves them alone', async (t) => {
  const app = fixture(t)
  const { botId } = await app.action(bot)
  const update = { ...bot, type: 'updateBot', botId }
  let version = null
  for (const icon of [
    'Orbit',
    'Bloom',
    'Pilot',
    'Signal',
    'Prism',
    'Nova',
    'Peak',
    'Sail',
    'Scout',
    'Pixel',
    'Echo',
    'Owl',
    'Moon',
    'Sunbeam',
    'Comet',
    'Bolt',
    'Sprout',
    'Heart',
    'Waves',
    'Compass',
    'Rover',
    'Beacon',
    'Lens',
    'Byte',
    'Dash',
  ]) {
    for (const shape of [
      'Circle',
      'Rounded',
      'Hexagon',
      'Arch',
      'Crest',
      'Flower',
      'Tile',
      'Octagon',
      'Leaf',
      'Pebble',
      'Bubble',
      'Burst',
    ]) {
      await app.action({ ...update, appearance: { ...style, version, shape, icon } })
      const saved = (await app.snapshot()).bots[0].appearance
      assert.notEqual(saved.version, version)
      version = saved.version
      assert.deepEqual(saved, { version, color: style.color, icon, shape })
      assert.equal(app.avatarPhoto(version), undefined)
      await app.action({ ...update, instructions: 'Review' })
      assert.deepEqual((await app.snapshot()).bots[0].appearance, saved)
    }
  }
})

test('only cropped pixels survive encoding, restart and recoloring, with stale edits and removal protected', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-appearance-'))
  const path = join(dir, 'test.sqlite')
  const first = fixture(t, path)
  const { botId, threadId } = await first.action({ ...bot, appearance: { ...style, pixels } })
  const state = await first.snapshot()
  const { version } = state.bots[0].appearance
  assert.deepEqual(state.bots[0].appearance, { version, shape: style.shape, color: style.color, photo: true })
  assert(JSON.stringify(state.bots[0]).length < 512)
  const image = first.avatarPhoto(version)
  assert.deepEqual([...image.subarray(0, 8)], [137, 80, 78, 71, 13, 10, 26, 10])
  assert.equal(image.readUInt32BE(16), 96)
  assert.equal(image.readUInt32BE(20), 96)
  let offset = 8
  for (const name of ['IHDR', 'IDAT', 'IEND']) {
    const size = image.readUInt32BE(offset)
    assert.equal(image.toString('ascii', offset + 4, offset + 8), name)
    assert.equal(crc32(image.subarray(offset + 4, offset + 8 + size)), image.readUInt32BE(offset + 8 + size))
    if (name === 'IDAT') {
      const rows = inflateSync(image.subarray(offset + 8, offset + 8 + size))
      assert.equal(rows.length, 96 * 289)
      assert.equal(rows.filter((_, i) => i % 289).toString('base64'), pixels)
    }
    offset += 12 + size
  }
  assert.equal(offset, image.length)
  first.close()
  const calls = []
  const app = fixture(t, path, calls)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  assert.deepEqual(app.avatarPhoto(version), image)
  const edit = { ...bot, type: 'updateBot', botId }
  await app.action({ ...edit, appearance: { ...style, shape: 'Circle', version, keepPhoto: true } })
  const revised = (await app.snapshot(state.cursor)).bots[0].appearance
  assert.equal(revised.shape, 'Circle')
  assert.equal(app.avatarPhoto(version), undefined)
  assert.deepEqual(app.avatarPhoto(revised.version), image)
  await app.action({ type: 'send', threadId, text: 'Hi', requestId: 'one' })
  await setImmediate()
  assert.equal(calls.length, 1)
  assert.doesNotMatch(calls[0], /appearance|pixels|#763ded|\/api\/appearance\//)
  assert(!calls[0].includes(revised.version))
  const remove = { ...edit, appearance: { version, confirmed: true, remove: true } }
  await assert.rejects(app.action(remove), /synced avatar changed/)
  await app.action({ ...remove, appearance: { ...remove.appearance, version: revised.version } })
  assert.equal(app.avatarPhoto(revised.version), undefined)
  assert.equal((await app.snapshot()).bots[0].appearance, undefined)
})

const robot = {
  palette: 'orchid',
  shell: 'headset',
  eyes: 'curious',
  crown: 'satellite',
  mouth: 'grin',
  badge: 'diamond',
  pattern: 'bubbles',
}

test('a pre-parts database keeps old photos and ignores unsupported saved parts', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-legacy-robot-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'legacy.sqlite')
  const first = fixture(t, path)
  const { botId } = await first.action({ ...bot, appearance: { ...style, pixels } })
  const legacy = (await first.snapshot()).bots[0].appearance
  const image = first.avatarPhoto(legacy.version)
  first.close()
  // Reproduce the previous SQLite schema, with its real thumbnail bytes.
  const old = new DatabaseSync(path)
  old.exec('DROP TABLE bot_robot_parts')
  old.close()
  const upgraded = fixture(t, path)
  assert.deepEqual((await upgraded.snapshot()).bots[0].appearance, legacy)
  assert.deepEqual(upgraded.avatarPhoto(legacy.version), image)
  upgraded.close()
  const future = new DatabaseSync(path)
  future
    .prepare('INSERT INTO bot_robot_parts VALUES(?,?)')
    .run(botId, JSON.stringify({ ...robot, text: 'extra' }))
  future.close()
  const reopened = fixture(t, path)
  assert.deepEqual((await reopened.snapshot()).bots[0].appearance, legacy)
  assert.deepEqual(reopened.avatarPhoto(legacy.version), image)
})

test('only seven supported robot parts can accompany a fresh thumbnail', async (t) => {
  const app = fixture(t)
  const { botId } = await app.action({ ...bot, appearance: { ...style, pixels } })
  const before = (await app.snapshot()).bots[0]
  const update = { type: 'updateBot', botId, name: 'Changed', order: ['gemini'] }
  const base = { ...style, version: before.appearance.version }
  for (const patch of [
    { robot },
    { robot, keepPhoto: true },
    { robot, icon: 'Pilot' },
    { robot, pixels, prompt: 'Private description' },
    { pixels, robot: { ...robot, prompt: 'Private description' } },
    { pixels, robot: { ...robot, shell: '<svg/>' } },
    { pixels, robot: { ...robot, palette: ['orchid'] } },
    { pixels, robot: { ...robot, mouth: 'halo' } },
    { pixels, robot: { shell: 'headset' } },
    { pixels, robot: Object.values(robot) },
    { pixels, robot: JSON.stringify(robot) },
    { pixels, robot: null },
  ])
    await assert.rejects(app.action({ ...update, appearance: { ...base, ...patch } }), { expose: true })
  assert.deepEqual((await app.snapshot()).bots, [before])
})

test('editable parts survive restart and recolor but never follow a replacement, deletion or prompt', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-robot-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'test.sqlite')
  const first = fixture(t, path)
  const { botId, threadId } = await first.action({ ...bot, appearance: { ...style, pixels, robot } })
  const { appearance } = (await first.snapshot()).bots[0]
  assert.deepEqual(appearance.robot, robot)
  const image = first.avatarPhoto(appearance.version)
  first.close()
  const prompts = []
  const app = fixture(t, path, prompts)
  const current = async () => (await app.snapshot()).bots[0].appearance
  const update = { ...bot, type: 'updateBot', botId }
  await app.action(update)
  assert.deepEqual(await current(), appearance)
  const edit = async (patch) => {
    const { version } = await current()
    await app.action({ ...update, appearance: { ...style, ...patch, version } })
    return current()
  }
  const changed = await edit({ shape: 'Crest', keepPhoto: true })
  assert.deepEqual(changed.robot, robot)
  assert.deepEqual(app.avatarPhoto(changed.version), image)
  await app.action({ type: 'send', threadId, text: 'Hi', requestId: 'one' })
  await setImmediate()
  assert.equal(prompts.length, 1)
  assert.doesNotMatch(prompts[0], /orchid|headset|satellite|bubbles/)
  await assert.rejects(
    app.action({ ...update, appearance: { ...style, version: appearance.version, pixels } }),
    /synced avatar changed/,
  )
  assert.deepEqual(await current(), changed)
  assert.equal((await edit({ pixels })).robot, undefined)
  assert.equal((await edit({ keepPhoto: true })).robot, undefined)
  assert.deepEqual((await edit({ pixels, robot })).robot, robot)
  assert.equal((await edit({ icon: 'Pilot' })).robot, undefined)
  const restored = await edit({ pixels, robot })
  await app.action({ ...update, appearance: { version: restored.version, confirmed: true, remove: true } })
  assert.equal(await current(), undefined)
  app.close()
  const db = new DatabaseSync(path)
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM bot_robot_parts').get().n, 0)
  } finally {
    db.close()
  }
})

test('only opted-in specialties are visible, on any models, and old clients cannot implicitly share a new title', async (t) => {
  const prompts = []
  const app = fixture(t, ':memory:', prompts)
  const { threadId } = await app.action(bot)
  const profile = {
    ...bot,
    name: 'Ari',
    instructions: 'Private Ari operating notes',
    roleTitle: 'Content strategist',
  }
  const { botId } = await app.action({ ...profile, roleShared: true })
  const pax = { name: 'Pax', order: ['grok'], roleTitle: 'Other-model title' }
  const rae = { name: 'Rae', order: ['claude'] }
  pax.id = (await app.action({ ...bot, ...pax, roleShared: true })).botId
  rae.id = (await app.action({ ...bot, ...rae, roleTitle: 'Unshared title' })).botId
  const update = { ...profile, type: 'updateBot', botId, expectedRoleTitle: profile.roleTitle }
  async function prompt(id) {
    await app.action({ type: 'send', threadId, text: 'Which specialist could help?', requestId: id })
    await setImmediate()
    const p = prompts.at(-1)
    assert.doesNotMatch(p, /Private Ari operating notes|Unshared title|reportsTo/)
    const roster = JSON.parse(p.split('\nRoster: ')[1].split('\n')[0])
    // A peer on other models is listed with its own order and shared title.
    assert.deepEqual(roster.slice(2), [pax, rae])
    return roster.find((b) => b.id === botId)
  }
  assert.deepEqual(await prompt('first'), {
    id: botId,
    name: 'Ari',
    roleTitle: profile.roleTitle,
    order: ['claude'],
  })
  await assert.rejects(app.action({ ...update, roleShared: 'true' }), /sharing/)
  await assert.rejects(
    app.action({ ...update, roleShared: true, roleTitle: 'API key: not-a-key' }),
    /credentials/,
  )
  await app.action({ ...update, roleShared: false })
  assert.equal((await prompt('second')).roleTitle, undefined)
  await app.action({ ...update, roleShared: true })
  await app.action({ ...update, roleTitle: 'Another title' })
  assert.equal((await prompt('third')).roleTitle, undefined)
  await assert.rejects(app.action({ ...update, roleShared: true }), /changed/)
  const current = (await app.snapshot()).bots.find((b) => b.id === botId)
  assert.equal(current.roleTitle, 'Another title')
  assert.equal(current.roleShared, undefined)
})

test('shared roles and full model orders are listed whatever the model overlap, and the reply still arrives', async (t) => {
  const prompts = []
  const app = fixture(t, ':memory:', prompts)
  const { threadId } = await app.action({ ...bot, order: ['chatgpt', 'claude'] })
  const peers = [
    { name: 'Ari', order: ['claude'], roleTitle: 'Narrow role' },
    { name: 'Rae', order: ['claude', 'chatgpt'], roleTitle: 'Wide role' },
    { name: 'Pax', order: ['grok'], roleTitle: 'Separate role' },
  ]
  for (const peer of peers) await app.action({ ...bot, ...peer, roleShared: true })
  await app.action({ type: 'send', threadId, text: 'Plan', requestId: 'brief' })
  await setImmediate()
  assert.equal(prompts.length, 1)
  const roster = JSON.parse(prompts[0].split('\nRoster: ')[1].split('\n')[0])
  assert.deepEqual(
    roster.slice(1).map(({ id, ...peer }) => peer),
    peers,
  )
  // Listing a peer that uses other models must not withhold this bot's answer.
  const state = await app.snapshot()
  assert.equal(state.runs[0].status, 'done')
  assert.equal(state.messages.at(-1).text, 'Done')
  assert.equal(state.messages.at(-1).provider, 'chatgpt')
})
