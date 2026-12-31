import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from './runtime.mjs'

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-specialists-'))
  let app, fail, paused
  const calls = []
  function open() {
    app?.close()
    app = createRuntime({
      path: join(dir, 'chat.sqlite'),
      memoryOptions: { env: {} },
      availability: async () => ({}),
      async runWithFallback(order, prompt) {
        calls.push({ order, prompt })
        if (paused) await paused.promise
        if (fail && prompt.includes('Zoe')) {
          const code = fail
          fail = undefined
          throw Object.assign(Error(), { code })
        }
        const name = JSON.parse(prompt.split('Your profile and pinned instructions: ')[1].split('\n')[0]).name
        return {
          provider: order[0],
          text: JSON.stringify({
            text: 'Review from ' + name,
            computer: 'login',
            handoffs: [{ botId: 'ineligible', task: 'other' }],
          }),
        }
      },
    })
  }
  open()
  t.after(() => {
    app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  async function make(name, order) {
    const { threadId, botId: id } = await app.action({
      type: 'createBot',
      name,
      order,
      instructions: 'Role of ' + name,
    })
    return { threadId, member: { id, name, order, revision: null } }
  }
  const lead = await make('Eli', ['claude', 'gemini', 'chatgpt'])
  const a = await make('Zoe', ['gemini', 'claude']),
    b = await make('Kim', ['claude', 'grok'])
  const payload = {
    type: 'askSpecialists',
    threadId: lead.threadId,
    text: 'Check this launch brief',
    members: [lead.member, a.member, b.member],
    requestId: randomUUID(),
    confirmed: true,
  }
  async function finish(runId, status = 'done') {
    for (let i = 0; i < 100; i++) {
      const state = await app.snapshot()
      if (state.runs.find((run) => run.id === runId)?.status === status) return state
      await delay(4)
    }
    assert.fail('Did not finish as ' + status)
  }
  return {
    open,
    send: (data = payload) => app.action(data),
    snapshot: () => app.snapshot(),
    payload,
    finish,
    calls,
    fail: (code) => {
      fail = code
    },
    hold: () => {
      paused = Promise.withResolvers()
      return paused
    },
  }
}
test('specialists run independently, never inherit private chat, combine once and cannot create nested work', async (t) => {
  const f = await fixture(t)
  await f.finish(
    (
      await f.send({
        type: 'send',
        threadId: f.payload.threadId,
        requestId: 'owner',
        text: 'Private history',
      })
    ).runId,
  )
  f.calls.length = 0
  const gate = f.hold()
  const { runId } = await f.send()
  assert.equal((await f.send()).type, 'duplicate')
  assert.equal(f.calls.length, 2)
  assert(
    f.calls.every(
      (c) =>
        c.prompt.endsWith('Check this launch brief') &&
        !c.prompt.includes('Private history') &&
        !c.prompt.includes('Role of Eli'),
    ),
  )
  gate.resolve()
  const state = await f.finish(runId)
  assert.equal(f.calls.length, 3)
  assert(f.calls.every((c) => JSON.stringify(c.order) === '["claude"]'))
  const final = f.calls.at(-1).prompt
  assert.match(final, /Review from Kim/)
  assert.match(final, /Review from Zoe/)
  assert.doesNotMatch(final, /Role of Kim|Role of Zoe|Private history/)
  assert.equal(state.threads.filter((x) => x.group).length, 1)
  const sent = state.messages.filter((m) => m.runId === runId)
  assert(sent.every((m) => m.status === 'done' && !m.computer))
  assert.equal(sent.at(-1).threadId, f.payload.threadId)
  f.open()
  assert.equal((await f.send()).runId, runId)
  await assert.rejects(f.send({ ...f.payload, text: 'Other' }), /already used/)
  assert.equal(f.calls.length, 3)
})
test('lost specialist replies pause the workflow. Restart resumes unfinished work only', async (t) => {
  const f = await fixture(t)
  f.fail('quota')
  const { runId } = await f.send()
  const paused = await f.finish(runId, 'paused')
  assert(paused.messages.some((m) => m.threadId === f.payload.threadId && m.status === 'paused'))
  f.open()
  await f.send({ type: 'resume', runId })
  await f.finish(runId)
  assert.equal(f.calls.filter((c) => c.prompt.includes('Role of Kim')).length, 1)
  assert.equal(f.calls.filter((c) => c.prompt.includes('Role of Eli')).length, 1)
})
test('consent, brief and roster failures leave no group, job or provider calls', async (t) => {
  const f = await fixture(t)
  const [lead, a, b] = f.payload.members
  for (const change of [
    { confirmed: false },
    { members: [lead] },
    { members: [a, b] },
    { members: [lead, a, a] },
    { members: [lead, { ...a, name: 'Unexpected' }] },
    { members: [lead, { ...b, order: ['grok'] }] },
    { text: ' ' },
    { instructions: 'private' },
  ])
    await assert.rejects(f.send({ ...f.payload, ...change }))
  await assert.rejects(
    f.send({ ...f.payload, text: 'x'.repeat(4001) }),
    /Review a brief of up to 4,000 characters and select one to four specialists\./,
  )
  await f.send({ ...a, type: 'updateBot', botId: a.id, instructions: 'Role of Zoe', order: ['gemini'] })
  await assert.rejects(f.send({ ...f.payload, members: [lead, { ...a, order: ['gemini'] }, b] }), /common/)
  assert.equal(f.calls.length, 0)
  assert.equal((await f.snapshot()).threads.length, 3)
})
test('a brief that mentions credentials is reviewed by each specialist and combined once', async (t) => {
  const f = await fixture(t)
  const text = 'Check the API key: example rotation plan and our password policy'
  const { runId } = await f.send({ ...f.payload, text })
  const state = await f.finish(runId)
  assert.equal(f.calls.length, 3)
  assert(f.calls.every((c) => c.prompt.endsWith('Current task: ' + text)))
  assert(f.calls.every((c) => JSON.stringify(c.order) === '["claude"]'))
  assert.match(f.calls.at(-1).prompt, /Review from Zoe/)
  assert.match(f.calls.at(-1).prompt, /Review from Kim/)
  assert.equal(state.threads.filter((x) => x.group).length, 1)
  assert.equal(state.messages.filter((m) => m.runId === runId).at(-1).text, 'Review from Eli')
  assert.equal((await f.send({ ...f.payload, text })).type, 'duplicate')
  assert.equal(f.calls.length, 3)
})
test('revoking a shared model while work runs prevents publication and synthesis', async (t) => {
  const f = await fixture(t)
  const gate = f.hold()
  const { runId } = await f.send()
  const bot = f.payload.members[2]
  await f.send({ ...bot, type: 'updateBot', botId: bot.id, instructions: 'Role of Kim', order: ['grok'] })
  gate.resolve()
  const state = await f.finish(runId, 'paused')
  assert.equal(f.calls.length, 2)
  assert(!state.messages.some((m) => m.text.startsWith('Review from')))
})

test('changed instructions invalidate both an old review and an in-flight answer, even after a restart', async (t) => {
  const f = await fixture(t)
  const gate = f.hold()
  const { runId } = await f.send()
  const bot = f.payload.members[1]
  await f.send({ ...bot, type: 'updateBot', botId: bot.id, instructions: 'Different job description' })
  gate.resolve()
  const state = await f.finish(runId, 'error')
  assert(state.messages.some((m) => m.text.includes('profile changed')))
  assert(!state.messages.some((m) => m.text.startsWith('Review from')))
  f.open()
  const next = { ...f.payload, requestId: randomUUID() }
  await assert.rejects(f.send(next), /changed/)
  next.members = next.members.map((m) => ({ ...m, revision: state.profileRevisions[m.id] ?? null }))
  await f.finish((await f.send(next)).runId)
})
