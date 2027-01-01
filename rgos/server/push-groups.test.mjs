import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from './runtime.mjs'

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-group-notify-'))
  let runtime
  t.after(() => {
    runtime?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const events = []
  const activate = () => {
    runtime?.close()
    runtime = createRuntime({
      path: join(dir, 'group.sqlite'),
      memoryOptions: { env: {} },
      availability: async () => ({}),
      onChange(event) {
        if (event.type === 'run') events.push(...runtime.alertsFor(event))
      },
      runWithFallback: async ([provider], prompt) => {
        const task = prompt.split('Current task: ').at(-1).replace('Tell Beta to help. ', '')
        if (task === 'hold') throw Object.assign(Error('sensitive failure'), { code: 'unavailable' })
        let text = 'private reply'
        if (
          ['delegate', 'elsewhere', 'blocked elsewhere'].includes(task) &&
          !prompt.includes('Return the final answer now')
        ) {
          text = JSON.stringify({
            text: 'private plan',
            handoffs: [{ botId: b.botId, task: task === 'blocked elsewhere' ? 'hold' : 'helper' }],
            ...(task.endsWith('elsewhere') ? { groupTitle: 'Elsewhere' } : {}),
          })
        }
        if (task === 'helper') text = 'private helper result'
        return { provider, text, attempts: [] }
      },
    })
  }
  activate()
  const add = (name) => runtime.action({ type: 'createBot', name, order: ['claude'] })
  const a = await add('Alpha'),
    b = await add('Beta')
  const { threadId } = await runtime.action({
    type: 'createGroup',
    title: 'Film',
    botIds: [a.botId, b.botId],
  })
  const settings = (one, two) => ({ [a.botId]: one, [b.botId]: two })
  const save = (settings, expected = null, id = threadId) =>
    runtime.action({ type: 'setGroupAlerts', threadId: id, settings, expected })
  const send = async (text, id = threadId) => {
    const { cursor } = await runtime.snapshot()
    // A handoff needs the owner's word.
    const asked = /delegate|elsewhere/.test(text) ? 'Tell Beta to help. ' + text : text
    const payload = { type: 'send', threadId: id, text: asked, requestId: randomUUID() }
    const { runId } = await runtime.action(payload)
    await t.waitFor(async () => {
      const result = await runtime.snapshot(cursor)
      assert.ok(['done', 'paused'].includes(result.runs.find((r) => r.id === runId)?.status))
    })
    await runtime.action(payload)
    const delta = await runtime.snapshot(cursor)
    assert.equal(delta.delta, true)
    const selected = events.filter((e) => e.runId === runId)
    for (const event of selected) {
      assert.doesNotMatch(JSON.stringify(event), /private|sensitive|helper/)
      const target = delta.messages.find((m) => m.id === event.messageId)
      assert.equal(target.runId, runId)
      assert.equal(target.threadId, id)
      assert.equal(target.status, event.status)
      if (event.speaker) assert.equal(event.speaker, target.botId === a.botId ? 'Alpha' : 'Beta')
    }
    const run = delta.runs.find((r) => r.id === runId)
    if (run.alertTargets)
      assert.deepEqual(
        run.alertTargets.map((t) => t.messageId),
        selected.map((e) => e.messageId),
      )
    return { selected, delta, run }
  }
  const resume = (runId) => runtime.action({ type: 'resume', runId })
  return { activate, send, save, resume, a, b, threadId, settings, read: () => runtime.snapshot(), events }
}

test('only real group members can be configured, stale changes fail without reverting mutes', async (t) => {
  const f = await fixture(t)
  const choices = f.settings('all', 'mute')
  for (const invalid of [{}, [], false, 'mine', { ...choices, outsider: 'mine' }, f.settings('bad', 'all')]) {
    await assert.rejects(f.save(invalid), /option/)
  }
  await assert.rejects(f.save(choices, null, f.a.threadId), /group/)
  await f.save(choices)
  await f.save(choices)
  await assert.rejects(f.save(f.settings('all', 'all')), /another device/)
  const before = await f.read()
  assert.equal(before.runs.length, 0)
  assert.equal(before.messages.length, 0)
  assert.deepEqual(before.threads.find((t) => t.id === f.threadId).alerts, choices)
  assert.equal(before.threads.find((t) => t.id === f.a.threadId).alerts, undefined)
  assert.deepEqual(f.events, [])
})

test('pauses keep durable message IDs for private handoffs', async (t) => {
  const f = await fixture(t)
  const repeat = async (id) => {
    const before = f.events.length
    await f.resume(id)
    await t.waitFor(() => assert.equal(f.events.length, before + 1))
    const state = await f.read()
    assert.equal(f.events.at(-1).status, 'paused')
    return state
  }
  const direct = await f.send('hold', f.a.threadId)
  const target = direct.selected[0].messageId
  assert.ok(target)
  assert.deepEqual(direct.run.alertTargets, [{ messageId: target }])
  await repeat(direct.run.id)
  assert.equal(f.events.at(-1).messageId, target)
  const blocked = await f.send('blocked elsewhere')
  const marker = (s) =>
    s.messages.find((m) => m.threadId === f.threadId && m.runId === blocked.run.id && m.status === 'paused')
      ?.id
  const temporary = marker(blocked.delta)
  assert.ok(temporary)
  assert.deepEqual(blocked.run.alertTargets, [{ messageId: temporary }])
  assert.equal(blocked.selected.length, 1)
  assert.equal(blocked.selected[0].threadId, f.threadId)
  assert.equal(blocked.selected[0].messageId, temporary)
  const next = await repeat(blocked.run.id)
  assert.ok(marker(next))
  assert.equal(marker(next), temporary)
  assert.deepEqual(f.events.at(-1), blocked.selected[0])
  assert.deepEqual(next.runs.find((r) => r.id === blocked.run.id).alertTargets, [{ messageId: temporary }])
})

test('group notifications resolve exact final jobs and distinguish owner requests from delegated replies', async (t) => {
  const f = await fixture(t)
  const summary = await f.send('@everyone first')
  assert.equal(summary.selected.length, 1)
  assert.equal(summary.selected[0].speaker, undefined)
  assert.equal(summary.selected[0].label, 'Film')
  const mine = f.settings('mine', 'mine'),
    all = f.settings('all', 'all')
  await f.save(mine)
  assert.deepEqual(
    (await f.send('@everyone private work')).selected.map((e) => e.speaker),
    ['Alpha', 'Beta'],
  )
  const lead = await f.send('delegate')
  assert.equal(lead.selected.length, 1)
  assert.equal(lead.selected[0].speaker, 'Alpha')
  assert.equal(lead.selected[0].messageId, lead.delta.messages.at(-1).id)
  await f.save(all, mine)
  const both = await f.send('delegate')
  assert.deepEqual(
    both.selected.map((e) => e.speaker),
    ['Beta', 'Alpha'],
  )
  assert.equal(both.selected[1].messageId, both.delta.messages.at(-1).id)
  const other = await f.send('elsewhere')
  assert.equal(new Set(other.delta.messages.map((m) => m.threadId)).size, 1)
  assert.deepEqual(
    other.selected.map((e) => e.speaker),
    ['Beta', 'Alpha'],
  )
  const mute = f.settings('mute', 'mute')
  await f.save(mute, all)
  assert.deepEqual((await f.send('@everyone silent')).selected, [])
  const dm = await f.send('private dm', f.a.threadId)
  assert.equal(dm.selected.length, 1)
  assert.equal(dm.selected[0].label, 'Alpha')
  const count = f.events.length
  f.activate()
  assert.equal(f.events.length, count)
  const state = await f.read()
  assert.deepEqual(state.threads.find((t) => t.id === f.threadId).alerts, mute)
  assert.deepEqual(state.runs.find((r) => r.id === both.run.id).alertTargets, both.run.alertTargets)
  assert.deepEqual((await f.send('@Beta silent again')).selected, [])
  const paused = await f.send('hold')
  assert.equal(paused.selected.length, 1)
  assert.equal(paused.selected[0].status, 'paused')
  assert.equal(paused.selected[0].speaker, undefined)
  await f.save(null, mute)
  assert.equal((await f.send('@everyone summary restored')).selected.length, 1)
})
