import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { skillStarters } from './skill-starters.mjs'
import { setImmediate as flush } from 'node:timers/promises'
import { createApp } from './http.mjs'
import { createRuntime } from './runtime.mjs'
import { openStorage } from './storage.mjs'

const skill = {
  type: 'saveSkill',
  name: 'PEBBLE review',
  description: 'Summarize the PEBBLE brief',
  body: '    # PEBBLE notes\n\n- Lead with the decision.\n- Explain the tradeoff.\n',
}
const archive = (id, revision, archived = true) => ({ type: 'archiveSkill', id, revision, archived })

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-skill-test-'))
  const path = join(directory, 'chat.sqlite')
  const storage = openStorage({ directory, statfs: () => ({ bsize: 4096, bavail: 3000000 }) })
  const prompts = [],
    engine = [],
    events = []
  let runtime
  function start(threadId) {
    runtime?.close()
    runtime = createRuntime({
      path,
      memoryOptions: {
        env: threadId
          ? {
              RGOS_OE_URL: 'https://fixture.invalid',
              RGOS_OE_THREADS: JSON.stringify({
                [threadId]: { workspace: 'test:private', key: randomUUID() },
              }),
            }
          : {},
        fetch: async (url, options) => {
          engine.push({ url, body: options.body })
          return Response.json({ results: [] })
        },
      },
      availability: async () => ({}),
      onChange: (event) => events.push(event),
      runWithFallback: async ([provider], prompt) => {
        prompts.push(prompt)
        return {
          provider,
          text: JSON.stringify({
            text: 'Understood.',
            type: 'saveSkill',
            name: 'Unwanted',
            description: '',
            body: 'Unreviewed',
            action: { type: 'archiveSkill' },
          }),
        }
      },
    })
    return storage.protect(runtime)
  }
  t.after(() => {
    runtime.close()
    storage.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return { app: start(), start, prompts, engine, events }
}

// Two authenticated owner sessions. Mimic a private HTTPS proxy by sending
// its Host and Origin to a disposable loopback listener.
async function connect(t, runtime) {
  const secret = randomUUID()
  const host = 'test.invalid'
  const origin = 'https://' + host
  const service = createApp({ runtime, origin, secret, push: { publicKey: null } })
  service.listen(0, '127.0.0.1')
  await once(service, 'listening')
  t.after(() => {
    service.closeAllConnections()
    service.close()
  })
  function http(path, body, headers = {}) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port: service.address().port,
          path,
          method: body ? 'POST' : 'GET',
          agent: false,
          headers: { host, origin, 'content-type': 'application/json', ...headers },
        },
        async (res) => {
          const data = []
          for await (const part of res) data.push(part)
          resolve({
            code: res.statusCode,
            headers: res.headers,
            value: JSON.parse(Buffer.concat(data).toString()),
          })
        },
      )
      req.on('error', reject)
      req.end(body ? JSON.stringify(body) : undefined)
    })
  }
  async function session() {
    const login = await http('/api/login', { key: secret })
    assert.equal(login.code, 200)
    const cookie = login.headers['set-cookie'][0].split(';')[0]
    const state = async (since) => {
      const { code, value, headers } = await http(
        '/api/state' + (since ? '?since=' + since : ''),
        undefined,
        { cookie },
      )
      assert.equal(code, 200)
      assert.equal(headers['cache-control'], 'no-store')
      return value
    }
    const { csrf } = await state()
    const action = (body) => http('/api/action', body, { cookie, 'x-csrf-token': csrf })
    return { state, action, csrf, cookie }
  }
  return { session, http }
}

test('independent owner sessions synchronize a private skill, reject stale changes and restore after restart', async (t) => {
  const f = fixture(t)
  const { session, http } = await connect(t, f.app)
  const desktop = await session(),
    phone = await session()
  const initial = await phone.state()
  assert.deepEqual(initial.skills, [])
  assert.equal((await http('/api/action', skill)).code, 401)
  assert.equal(
    (await http('/api/action', skill, { cookie: phone.cookie, 'x-csrf-token': desktop.csrf })).code,
    403,
  )
  assert.equal((await phone.state()).cursor, initial.cursor)
  const created = await desktop.action(skill)
  assert.equal(created.code, 200)
  const { id } = created.value
  assert.deepEqual(created.value, { type: 'skill', id, revision: 1 })
  const added = await phone.state(initial.cursor)
  assert.equal(added.delta, true)
  const { type, ...content } = skill
  assert.deepEqual(added.skills, [{ ...content, id, archived: false, revision: 1 }])
  assert.deepEqual(added.messages, [])
  assert.deepEqual(added.runs, [])
  const idle = await phone.state(added.cursor)
  assert.equal(idle.delta, true)
  assert.equal(Object.hasOwn(idle, 'skills'), false)
  const attempts = await Promise.all([
    phone.action({ ...skill, id, revision: 1, description: 'Phone' }),
    desktop.action({ ...skill, id, revision: 1, description: 'Desktop' }),
  ])
  assert.deepEqual(attempts.map((r) => r.code).sort(), [200, 400])
  assert.match(attempts.find((r) => r.code === 400).value.error, /changed/)
  const update = await desktop.state(added.cursor)
  assert.equal(update.skills[0].revision, 2)
  assert.equal(update.skills[0].description, attempts[0].code === 200 ? 'Phone' : 'Desktop')
  assert.equal((await desktop.action(archive(id, 1))).code, 400)
  assert.equal((await desktop.action(archive(id, 2))).code, 200)
  const hidden = await phone.state(update.cursor)
  assert.deepEqual(hidden.skills, [{ ...update.skills[0], archived: true, revision: 3 }])
  assert.equal((await phone.action({ ...skill, id, revision: 2 })).code, 400)
  assert.equal((await phone.action({ ...skill, name: ' ＰＥＢＢＬＥ   Review ' })).code, 400)
  assert.equal((await phone.action(archive(id, 3, false))).code, 200)
  const restored = await desktop.state(hidden.cursor)
  assert.deepEqual(restored.skills, [{ ...update.skills[0], revision: 4 }])
  const signedOut = await http('/api/logout', {}, { cookie: phone.cookie, 'x-csrf-token': phone.csrf })
  assert.equal(signedOut.code, 200)
  assert.equal((await phone.action(archive(id, 4))).code, 401)
  const denied = await http('/api/state', undefined, { cookie: phone.cookie })
  assert.equal(denied.code, 401)
  assert.doesNotMatch(JSON.stringify(denied.value), /PEBBLE/)
  assert.equal(f.events.length, 4)
  assert.doesNotMatch(JSON.stringify(f.events), /PEBBLE/)
  assert.deepEqual(f.prompts, [])
  const reopened = await f.start().snapshot(restored.cursor)
  assert.equal(reopened.delta, undefined)
  assert.deepEqual(reopened.skills, restored.skills)
})

test('fields, IDs, credentials and unexpected action parameters fail closed without a write', async (t) => {
  const { app, events } = fixture(t)
  const before = await app.snapshot()
  for (const patch of [
    { name: ' ' },
    { name: 'a'.repeat(81) },
    { name: 'Two\nLines' },
    { description: 'x'.repeat(281) },
    { body: ' ' },
    { body: '\u200b' },
    { body: 'x'.repeat(12001) },
    { body: 'broken\u0000text' },
    { body: '\ud800' },
    { description: null },
    { name: 7 },
    { body: {} },
    { id: randomUUID() },
    { revision: 1 },
    { id: randomUUID(), revision: 1 },
    { botId: randomUUID() },
    { archived: true },
    { requestId: randomUUID() },
    { actor: 'owner' },
    { model: 'claude' },
    { schedule: true },
  ])
    await assert.rejects(app.action({ ...skill, ...patch }), { expose: true })
  for (const key of ['name', 'description', 'body'])
    for (const sample of [
      'Bearer synthetic-example',
      'api_key=fake',
      'ghp_1234567890synthetic',
      'ＡＰＩ ＫＥＹ is fake',
      'https://demo:fake@example.invalid',
      'xoxb-00000000000-test',
      'private key',
    ])
      await assert.rejects(
        app.action({ ...skill, [key]: sample }),
        (e) => e.expose && /credentials/.test(e.message) && !e.message.includes(sample),
      )
  assert.deepEqual(await app.snapshot(), before)
  assert.deepEqual(events, [])
  const { id } = await app.action(skill)
  for (const input of [
    archive(id, 1, 'true'),
    archive(id, 0),
    archive(id, '1'),
    archive(id, 1.5),
    { ...archive(id, 1), name: 'Renamed' },
    { type: 'deleteSkill', id, revision: 1 },
  ])
    await assert.rejects(app.action(input), { expose: true })
  assert.equal((await app.snapshot()).skills[0].revision, 1)
})

test('an unused skill never enters bot profiles, prompts, jobs or memory, even if a reply asks to create one', async (t) => {
  const f = fixture(t)
  const { threadId } = await f.app.action({
    type: 'createBot',
    name: 'Rae',
    order: ['claude'],
    instructions: 'Be concise.',
  })
  const app = f.start(threadId)
  const before = await app.snapshot()
  await app.action(skill)
  const after = await app.snapshot()
  assert.deepEqual(after.bots, before.bots)
  assert.deepEqual(after.messages, [])
  assert.deepEqual(after.runs, [])
  assert.deepEqual(after.routines, [])
  assert.deepEqual(f.engine, [])
  assert.deepEqual(f.prompts, [])
  await app.action({ type: 'send', threadId, text: 'Check my review notes', requestId: randomUUID() })
  await flush()
  assert.equal(f.prompts.length, 1)
  assert.equal(f.engine.length, 1)
  assert.doesNotMatch(JSON.stringify([f.prompts, f.engine]), /PEBBLE/)
  const state = await app.snapshot()
  assert.deepEqual(state.skills, after.skills)
  assert.equal(state.messages.at(-1).text, 'Understood.')
  assert.equal((await app.snapshot(after.cursor)).skills, undefined)
})

test('count and UTF-8 budgets include archives while allowing edits that free space', async (t) => {
  const { app } = fixture(t)
  const body = '海'.repeat(12000)
  const { id } = await app.action({ ...skill, name: 'a'.repeat(80), description: 'b'.repeat(280), body })
  await app.action(archive(id, 1))
  for (let i = 1; i < 7; i++) await app.action({ ...skill, name: 'Long ' + i, body })
  await assert.rejects(app.action({ ...skill, name: 'Long 8', body }), /256 KiB/)
  await app.action({ ...skill, id, revision: 2, description: '', body: 'Short' })
  assert.equal((await app.snapshot()).skills.find((s) => s.id === id).archived, true)
  await app.action({ ...skill, name: 'Long 8', body })
  for (let i = 8; i < 100; i++)
    await app.action({ ...skill, name: 'Small ' + i, description: '', body: 'Brief.' })
  await assert.rejects(app.action({ ...skill, name: 'Overflow' }), /100 skills/)
  await app.action({ ...skill, id, revision: 3 })
  const state = await app.snapshot()
  assert.equal(state.skills.length, 100)
  assert.equal(state.skills.find((s) => s.id === id).revision, 4)
})

test('starters do the work and keep one spending line only where money moves', () => {
  const bodies = Object.fromEntries(skillStarters.map((s) => [s.id.slice('builtin-'.length), s.body]))
  const all = Object.values(bodies).join('\n')
  assert.doesNotMatch(all, /my review|for review|proposal as a draft|unscheduled|Do not make assignments|Do not issue|Ask for any missing/)
  assert.match(bodies.video, /Find any missing source material yourself, then report what you did\./)
  assert.match(bodies.handoff, /Report what you did\. Never say the team board changed unless it did\./)
  assert.match(bodies.mail, /Report what was sent and what is still a draft\./)
  assert.match(bodies.proposal, /Finish the whole proposal and report what you did\./)
  assert.match(bodies['content-calendar'], /schedule the posts where you can, and report what is scheduled/)
  assert.match(bodies['meeting-tasks'], /End with a short recap of what you did\./)
  assert.deepEqual(
    Object.keys(bodies).filter((key) => /Ask for my approval before any payment\./.test(bodies[key])),
    ['invoice'],
  )
})
