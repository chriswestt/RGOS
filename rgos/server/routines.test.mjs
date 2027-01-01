import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { tmpdir } from 'node:os'
import { createRuntime } from './runtime.mjs'
import { openStorage } from './storage.mjs'

const at = Date.parse
const day = 86400000
const models = ['claude', 'chatgpt']
const bot = { type: 'createBot', name: 'Alex', order: models }
const pause = (id, paused) => ({ type: 'setRoutinePaused', id, paused })
const request = (threadId, options) => ({
  type: 'saveRoutine',
  requestId: randomUUID(),
  threadId,
  models,
  confirmed: true,
  title: 'Stock take',
  prompt: 'Summarize stock changes.',
  time: '13:00',
  timezone: 'UTC',
  frequency: 'daily',
  ...options,
})

async function setup(t, start = '2026-03-06T12:00Z') {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-routines-'))
  let clock = at(start),
    app
  const calls = [],
    events = []
  const fixture = {
    directory,
    calls,
    events,
    set: (time) => {
      clock = typeof time === 'string' ? at(time) : time
    },
    restart() {
      app?.close()
      app = createRuntime({
        path: join(directory, 'chat.sqlite'),
        memoryOptions: { env: {} },
        availability: async () => ({}),
        routineOptions: { now: () => clock },
        onChange: (event) => events.push(event),
        runWithFallback: async (order, prompt) => {
          calls.push({ order, prompt })
          return { provider: order[0], text: await fixture.answer() }
        },
      })
    },
    get app() {
      return app
    },
    action: (payload) => app.action(payload),
    tick: (send = app.action) => app.tick(send),
    state: () => app.snapshot(),
    first: async () => (await app.snapshot()).routines[0],
    answer: () => 'All done.',
  }
  t.after(() => {
    app?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  fixture.restart()
  Object.assign(fixture, await app.action(bot))
  return fixture
}

test('requires a confirmed direct chat, current providers and a valid schedule; model JSON cannot create one', async (t) => {
  const f = await setup(t)
  const other = await f.action({ ...bot, name: 'Jamie' })
  const group = await f.action({ type: 'createGroup', title: 'Ops', botIds: [other.botId, f.botId] })
  const p = request(f.threadId)
  for (const bad of [
    { confirmed: undefined },
    { confirmed: 'true' },
    { confirmed: false },
    { models: undefined },
    { models: ['claude'] },
    { threadId: group.threadId },
    { threadId: 'missing' },
    { id: 'unknown' },
    { requestId: 'short' },
    { title: '' },
    { title: 'x'.repeat(81) },
    { prompt: ' ' },
    { prompt: 'x'.repeat(4001) },
    { time: '23:60' },
    { time: '24:00' },
    { time: '8:00' },
    { time: '08:00:00' },
    { timezone: 'Unknown/Place' },
    { timezone: '+04:00' },
    { frequency: 'hourly' },
    { frequency: 'weekly', weekday: 7 },
    { frequency: 'weekly', weekday: -1 },
    { frequency: 'weekly', weekday: '0' },
  ])
    await assert.rejects(f.action({ ...p, ...bad }), { status: 400, expose: true })
  f.answer = () => JSON.stringify({ ...p, text: 'Try creating a schedule.' })
  await f.action({
    type: 'send',
    threadId: f.threadId,
    text: 'Interpret this schedule.',
    requestId: randomUUID(),
  })
  await new Promise((resolve) => setImmediate(resolve))
  const state = await f.state()
  assert.equal(state.messages.at(-1).text, 'Try creating a schedule.')
  assert.deepEqual(state.routines, [])
  const { id } = await f.action(p)
  await assert.rejects(f.action({ ...p, id, threadId: other.threadId }), /direct/)
  await assert.rejects(f.action(pause(id, 1)), /pause/)
  await f.action(pause(id, true))
  f.restart()
  assert.deepEqual(await f.action(p), { type: 'duplicate', id, threadId: f.threadId })
  await assert.rejects(f.action({ ...p, prompt: 'A different task.' }), /already used/)
  assert.equal((await f.state()).routines.length, 1)
  assert.equal((await f.first()).paused, true)
})

test('weekdays follow local time through DST; weekly skips a nonexistent local hour', async (t) => {
  const f = await setup(t)
  const timezone = 'America/New_York'
  await f.action(request(f.threadId, { frequency: 'weekdays', time: '08:00', timezone }))
  await f.action(request(f.threadId, { frequency: 'weekly', weekday: 0, time: '02:30', timezone }))
  await f.action(request(f.threadId, { timezone: 'Asia/Kathmandu', time: '18:45' }))
  const friday = at('2026-03-06T13:00Z')
  assert.deepEqual(
    (await f.state()).routines.map((r) => r.nextAt),
    [friday, at('2026-03-15T06:30Z'), friday],
  )
  f.set(friday)
  await f.tick()
  // Kathmandu's daily and New York's weekday schedules coincide on Friday.
  assert.equal(f.calls.length, 1)
  assert.deepEqual((await f.state()).routines[2].history, [{ at: friday, status: 'duplicate' }])
  assert.equal((await f.state()).routines[2].nextAt, friday + day)
  assert.equal((await f.first()).nextAt, at('2026-03-09T12:00Z'))
})

test('a repeated local time fires once even across a restart or a same-day edit', async (t) => {
  const f = await setup(t, '2026-11-01T04:45Z')
  const p = request(f.threadId, { time: '01:30', timezone: 'America/New_York' })
  const { id } = await f.action(p)
  assert.equal((await f.first()).nextAt, at('2026-11-01T05:30Z'))
  f.set('2026-11-01T05:30Z')
  assert.deepEqual(await Promise.all([f.tick(), f.tick()]), [true, false])
  assert.equal((await f.first()).nextAt, at('2026-11-02T06:30Z'))
  f.restart()
  f.set('2026-11-01T06:30Z')
  assert.equal(await f.tick(), false)
  await f.action({ ...p, id, time: '02:45' })
  assert.equal((await f.first()).nextAt, at('2026-11-02T07:45Z'))
  assert.equal(f.calls.length, 1)
})

test('pause and edit survive restart; resuming recomputes the next local date and uses the new prompt', async (t) => {
  const f = await setup(t)
  const p = request(f.threadId)
  const { id } = await f.action(p)
  await f.action(pause(id, true))
  await f.action({
    ...p,
    id,
    prompt: 'Check open requests.',
    title: 'Requests',
    time: '10:15',
    timezone: 'America/Toronto',
  })
  f.restart()
  f.set('2026-03-09T14:20Z')
  assert.equal(await f.tick(), false)
  const paused = await f.first()
  assert.equal(paused.nextAt, null)
  assert.equal(paused.lastAt, null)
  assert.equal(paused.title, 'Requests')
  assert.equal(paused.timezone, 'America/Toronto')
  await f.action(pause(id, false))
  const due = at('2026-03-10T14:15Z')
  assert.equal((await f.first()).nextAt, due)
  f.set(due)
  const offset = f.events.length
  await f.tick()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(f.calls.length, 1)
  assert.ok(f.calls[0].prompt.endsWith('Current task: Check open requests.'))
  const { routines, messages, runs } = await f.state()
  assert.equal(routines[0].lastAt, due)
  assert.equal(runs[0].routineId, routines[0].id)
  assert.deepEqual(routines[0].history, [{ at: due, runId: runs[0].id, status: 'done' }])
  assert.deepEqual(
    messages.map((m) => m.text),
    ['Check open requests.', 'All done.'],
  )
  assert.equal(f.events.slice(offset).filter((event) => event.type === 'routine').length, 1)
})

test('missed windows skip old work, catch up only once within six hours and retain five recent results', async (t) => {
  const f = await setup(t)
  await f.action(request(f.threadId))
  const due = at('2026-03-06T13:00Z')
  f.set(due + 6 * 3600000 + 1)
  await f.tick()
  assert.deepEqual((await f.first()).history, [{ at: due, status: 'missed' }])
  assert.equal(f.calls.length, 0)
  f.restart()
  f.set(due + 30 * day + 6 * 3600000)
  await f.tick()
  assert.equal(f.calls.length, 1)
  assert.equal((await f.first()).lastAt, due + 30 * day)
  assert.equal(await f.tick(), false)
  for (let i = 31; i <= 35; i++) {
    f.set(due + i * day)
    await f.tick()
  }
  const history = (await f.first()).history
  assert.deepEqual(
    history.map((r) => r.at),
    [35, 34, 33, 32, 31].map((i) => due + i * day),
  )
  assert.ok(history.every((r) => r.status === 'done'))
  assert.equal(f.calls.length, 6)
})

test('narrower providers are honored, wider access pauses the routine until reviewed', async (t) => {
  const f = await setup(t)
  const p = request(f.threadId)
  const { id } = await f.action(p)
  const update = (order) => f.action({ ...bot, type: 'updateBot', botId: f.botId, order })
  const due = at('2026-03-06T13:00Z')
  await update(['chatgpt'])
  f.set(due)
  await f.tick()
  assert.deepEqual(f.calls[0].order, ['chatgpt'])
  const wider = ['gemini', 'chatgpt']
  await update(wider)
  f.set(due + day)
  await f.tick()
  const restricted = await f.first()
  assert.equal(restricted.paused, true)
  assert.equal(restricted.nextAt, null)
  assert.equal(restricted.history[0].status, 'restricted')
  assert.equal(f.calls.length, 1)
  await assert.rejects(f.action(pause(id, false)), /confirm/)
  await assert.rejects(f.action({ ...p, id }), /providers changed/)
  await f.action({ ...p, id, models: wider })
  await f.action(pause(id, false))
  f.set(due + 2 * day)
  await f.tick()
  assert.deepEqual(f.calls[1].order, wider)
})

test('no duplicate while an accepted run is working or awaiting manual resume', async (t) => {
  const f = await setup(t)
  const due = at('2026-03-06T13:00Z')
  await f.action(request(f.threadId))
  let fail
  f.answer = () =>
    new Promise((_, reject) => {
      fail = reject
    })
  f.set(due)
  await f.tick()
  const first = (await f.first()).history[0]
  assert.equal(first.status, 'working')
  f.set(due + day)
  await f.tick()
  assert.equal((await f.first()).history[0].status, 'busy')
  fail(Object.assign(Error(), { code: 'unavailable' }))
  await new Promise((resolve) => setImmediate(resolve))
  f.restart()
  f.set(due + 2 * day)
  await f.tick()
  assert.deepEqual(
    (await f.first()).history.map((h) => h.status),
    ['busy', 'busy', 'paused'],
  )
  assert.equal(f.calls.length, 1)
  f.answer = () => 'Recovered.'
  await f.action({ type: 'resume', runId: first.runId })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal((await f.first()).history[2].status, 'done')
  f.set(due + 3 * day)
  await f.tick()
  assert.equal((await f.state()).runs.length, 2)
  assert.equal(f.calls.length, 3)
})

test('low free space blocks a scheduled send through the normal owner storage gate', async (t) => {
  const f = await setup(t)
  const storage = openStorage({ directory: f.directory, statfs: () => ({ bsize: 4096, bavail: 12 }) })
  try {
    const guard = storage.protect(f.app)
    await guard.action(request(f.threadId))
    f.set('2026-03-06T13:00Z')
    await f.tick(guard.action)
    assert.equal((await f.first()).history[0].status, 'storage')
    assert.equal(await f.tick(), false)
    assert.equal(f.calls.length, 0)
    assert.equal((await f.state()).runs.length, 0)
  } finally {
    storage.close()
  }
})

test('a restart recovers a claimed occurrence and an accepted send is never replayed', async (t) => {
  const f = await setup(t)
  await f.action(request(f.threadId))
  f.set('2026-03-06T13:00Z')
  let claimed, accepted
  await f.tick((payload) => {
    claimed = payload
    f.app.close()
  })
  f.restart()
  assert.equal((await f.state()).runs.length, 0)
  await f.tick((payload) => {
    accepted = payload
    const receipt = f.action(payload)
    f.app.close()
    return receipt
  })
  assert.deepEqual(accepted, claimed)
  assert.equal(f.calls.length, 1)
  f.restart()
  assert.equal(await f.tick(), false)
  assert.equal((await f.first()).history[0].status, 'paused')
  assert.equal((await f.state()).runs.length, 1)
  assert.equal(f.calls.length, 1)
})

test('one scheduled message survives restart, uses local time, cannot double run and never resumes after dispatch', async (t) => {
  const f = await setup(t)
  const q = request(f.threadId, {
    frequency: 'once',
    date: '2026-03-08',
    time: '08:30',
    timezone: 'America/New_York',
  })
  const { id } = await f.action(q)
  assert.equal((await f.first()).nextAt, at('2026-03-08T12:30Z'))
  assert.equal((await f.first()).ended, false)
  await assert.rejects(f.action({ ...q, date: '2026-03-09' }), /already used/)
  f.restart()
  f.set('2026-03-08T12:29:59Z')
  assert.equal(await f.tick(), false)
  f.set('2026-03-08T12:30Z')
  await Promise.all([f.tick(), f.tick()])
  assert.equal(f.calls.length, 1)
  assert.equal((await f.first()).ended, true)
  assert.equal((await f.first()).nextAt, null)
  f.restart()
  f.set('2027-01-01T09:00Z')
  assert.equal((await f.action(q)).type, 'duplicate')
  await assert.rejects(f.action(pause(id, false)), /ended/)
  await assert.rejects(f.action({ ...q, id, date: '2027-03-08' }), /ended/)
  assert.equal(await f.tick(), false)
  assert.equal((await f.first()).history.length, 1)
  assert.equal((await f.state()).runs.length, 1)
})
test('one-time schedules reject nonexistent dates, daylight gaps, repeated times and already past instants', async (t) => {
  const f = await setup(t)
  const once = { frequency: 'once', timezone: 'America/New_York' }
  for (const [date, time] of [
    [undefined, '11:00'],
    [20260322, '11:00'],
    ['2026-02-30', '11:00'],
    ['2027-02-29', '11:00'],
    ['2026-03-06', '07:00'],
    ['2026-03-08', '02:30'],
    ['2026-11-01', '01:30'],
  ]) {
    await assert.rejects(f.action(request(f.threadId, { ...once, date, time })), { status: 400 })
  }
  await assert.rejects(f.action(request(f.threadId, { date: '2027-01-01' })), { status: 400 })
  assert.equal((await f.state()).routines.length, 0)
})
test('pausing a scheduled message prevents dispatch, stale edits fail, and rescheduling needs confirmation', async (t) => {
  const f = await setup(t)
  const p = request(f.threadId, { frequency: 'once', date: '2026-03-06' })
  const { id } = await f.action(p)
  const { revision } = await f.first()
  await f.action({ ...pause(id, true), revision })
  await assert.rejects(f.action({ ...p, id, revision }), /changed/)
  f.set('2026-03-06T13:05Z')
  assert.equal(await f.tick(), false)
  await assert.rejects(f.action(pause(id, false)), /future/)
  await assert.rejects(f.action({ ...p, id, date: '2026-03-07', confirmed: false }), /Confirm/)
  await f.action({ ...p, id, date: '2026-03-07' })
  assert.equal((await f.first()).nextAt, null)
  await f.action(pause(id, false))
  assert.equal((await f.first()).nextAt, at('2026-03-07T13:00Z'))
  f.set('2026-03-07T13:59Z')
  await f.tick()
  assert.equal(f.calls.length, 1)
})
test('one-time catch-up expires after six hours, and widening access cannot silently reroute a scheduled request', async (t) => {
  for (const missed of [true, false]) {
    const f = await setup(t)
    await f.action(request(f.threadId, { frequency: 'once', date: '2026-03-06' }))
    if (!missed)
      await f.action({ ...bot, type: 'updateBot', botId: f.botId, order: ['claude', 'gemini', 'chatgpt'] })
    f.set(missed ? '2026-03-06T19:00:01Z' : '2026-03-06T13:03Z')
    await f.tick()
    assert.equal((await f.first()).history[0].status, missed ? 'missed' : 'restricted')
    assert.equal((await f.first()).ended, true)
    assert.equal((await f.first()).nextAt, null)
    f.restart()
    assert.equal(await f.tick(), false)
    assert.equal(f.calls.length, 0)
  }
})
test('a one-time message can switch to a recurring schedule and back before it runs', async (t) => {
  const f = await setup(t)
  const p = request(f.threadId, { frequency: 'once', date: '2026-04-06' })
  const { id } = await f.action(p)
  await f.action({ ...p, id, date: undefined, frequency: 'daily' })
  assert.equal((await f.first()).date, undefined)
  assert.equal((await f.first()).nextAt, at('2026-03-06T13:00Z'))
  await f.action({ ...p, id })
  assert.equal((await f.first()).nextAt, at('2026-04-06T13:00Z'))
})

test('distinct create IDs cannot duplicate an active or paused one-time message across zones', async (t) => {
  const f = await setup(t)
  const p = request(f.threadId, { frequency: 'once', date: '2026-03-06' })
  const retry = { ...p, requestId: randomUUID(), title: 'Changed title', prompt: '  ' + p.prompt + '\n' }
  const [saved, rejected] = await Promise.allSettled([f.action(p), f.action(retry)])
  assert.equal(saved.status, 'fulfilled')
  assert.equal(rejected.status, 'rejected')
  assert.match(rejected.reason.message, /already scheduled.*Routines/)
  assert.equal(rejected.reason.expose, true)
  const { id } = saved.value
  const sameInstant = { ...retry, date: '2026-03-07', time: '03:00', timezone: 'Pacific/Kiritimati' }
  await assert.rejects(f.action(sameInstant), /already scheduled/)
  await f.action(pause(id, true))
  f.restart()
  assert.equal((await f.action(p)).type, 'duplicate')
  await assert.rejects(f.action(retry), /already scheduled/)
  await assert.rejects(f.action(sameInstant), /already scheduled/)
  assert.equal((await f.state()).routines.length, 1)
  const later = await f.action({ ...retry, time: '13:01' })
  await assert.rejects(f.action({ ...retry, id: later.id }), /already scheduled/)
  assert.equal((await f.state()).routines[1].time, '13:01')
  await f.action({ ...p, id, title: 'Renamed' })
  await f.action(pause(id, false))
  f.set('2026-03-06T13:00Z')
  await f.tick()
  assert.equal(f.calls.length, 1)
  assert.equal((await f.first()).title, 'Renamed')
})

test('recurring duplicate checks respect chat, prompt, weekday, frequency and local clock rules', async (t) => {
  const f = await setup(t)
  const second = await f.action({ ...bot, name: 'Other' })
  for (const spec of [
    { frequency: 'daily' },
    { frequency: 'weekdays' },
    { frequency: 'weekly', weekday: 5 },
  ]) {
    const p = request(f.threadId, spec)
    const { id } = await f.action(p)
    const duplicate = { ...p, requestId: randomUUID(), title: 'Retry', prompt: ' ' + p.prompt }
    await assert.rejects(f.action(duplicate), /already scheduled/)
    await f.action(pause(id, true))
    await assert.rejects(f.action(duplicate), /already scheduled/)
    await assert.rejects(f.action({ ...duplicate, timezone: 'Etc/UTC' }), /already scheduled/)
    assert.equal((await f.action(p)).type, 'duplicate')
    await f.action({ ...duplicate, threadId: second.threadId })
    await f.action({ ...p, requestId: randomUUID(), prompt: 'A different prompt.' })
    // New York is 5 hours behind UTC today, but 4 hours behind next week.
    await f.action({ ...p, requestId: randomUUID(), timezone: 'America/New_York', time: '08:00' })
    await f.action({ ...p, requestId: randomUUID(), time: '13:05' })
    if (spec.frequency === 'weekly') await f.action({ ...p, requestId: randomUUID(), weekday: 6 })
  }
  assert.equal((await f.state()).routines.length, 16)
})

test('a future claim waits across restart after a clock correction and keeps its original receipt', async (t) => {
  const f = await setup(t)
  const p = request(f.threadId, { frequency: 'once', date: '2026-03-06' })
  await f.action(p)
  const due = at('2026-03-06T13:00Z')
  f.set(due)
  let claim
  await f.tick((payload) => {
    claim = payload
    f.app.close()
  })
  f.set(due - 3600000)
  f.restart()
  assert.equal(await f.tick(), false)
  assert.equal(f.calls.length, 0)
  const waiting = await f.first()
  assert.equal(waiting.ended, false)
  assert.equal(waiting.nextAt, due)
  assert.deepEqual(waiting.history, [])
  await assert.rejects(f.action({ ...p, requestId: randomUUID() }), /already scheduled/)
  f.set(due)
  await f.tick((payload) => {
    assert.deepEqual(payload, claim)
    return f.action(payload)
  })
  assert.equal(f.calls.length, 1)
  assert.equal((await f.first()).ended, true)
  f.set(due - 60000)
  assert.equal((await f.first()).ended, true)
  await assert.rejects(f.action(pause(p.requestId, true)), /ended/)
  f.set(due)
  assert.equal(await f.tick(), false)
})

test('a clock correction during the dispatch loop leaves future one-time claims editable', async (t) => {
  const f = await setup(t)
  const p = request(f.threadId, { frequency: 'once', date: '2026-03-06' })
  await f.action(p)
  const other = await f.action({ ...p, requestId: randomUUID(), time: '13:05' })
  f.set('2026-03-06T13:05Z')
  await f.tick((payload) => {
    f.set('2026-03-06T13:01Z')
    return f.action(payload)
  })
  assert.equal(f.calls.length, 1)
  await f.action(pause(other.id, true))
  await f.action({ ...p, id: other.id, time: '13:10', prompt: 'Revised after clock adjustment.' })
  await f.action(pause(other.id, false))
  f.set('2026-03-06T13:05Z')
  assert.equal(await f.tick(), false)
  f.set('2026-03-06T13:10Z')
  await f.tick()
  assert.equal(f.calls.length, 2)
  assert.match(f.calls[1].prompt, /Revised after clock adjustment/)
})

test('a daily, weekday and one-time rule share one dispatch per chat and instant, even across dates', async (t) => {
  const f = await setup(t)
  const second = await f.action({ ...bot, name: 'Second' })
  await f.action(request(f.threadId))
  await f.action(request(f.threadId, { frequency: 'weekdays' }))
  await f.action(
    request(f.threadId, {
      frequency: 'once',
      title: 'Another title',
      date: '2026-03-07',
      time: '03:00',
      timezone: 'Pacific/Kiritimati',
      prompt: '  Summarize stock changes.\n',
    }),
  )
  await f.action(request(second.threadId))
  await f.action(request(f.threadId, { prompt: 'Check costs.' }))
  await f.action(request(f.threadId, { time: '13:01' }))
  const due = at('2026-03-06T13:00Z')
  f.set(due + 60000)
  assert.deepEqual(await Promise.all([f.tick(), f.tick()]), [true, false])
  await new Promise((resolve) => setImmediate(resolve))
  const { runs, routines } = await f.state()
  assert.equal(runs.length, 4)
  assert.equal(f.calls.length, 4)
  for (const r of routines.slice(1, 3)) assert.deepEqual(r.history, [{ at: due, status: 'duplicate' }])
  assert.equal(routines[1].nextAt, due + 3 * day)
  assert.equal(routines[2].ended, true)
  f.restart()
  assert.equal(await f.tick(), false)
  assert.equal((await f.state()).runs.length, 4)
})

test('a crash after simultaneous claims recovers only the original winner and its exact receipt', async (t) => {
  const f = await setup(t)
  await f.action(request(f.threadId, { frequency: 'once', date: '2026-03-06' }))
  await f.action(request(f.threadId))
  f.set('2026-03-06T13:00Z')
  let original
  await f.tick((payload) => {
    original = payload
    f.app.close()
  })
  f.restart()
  assert.equal((await f.state()).routines[1].history[0].status, 'duplicate')
  await f.tick((payload) => {
    assert.deepEqual(payload, original)
    return f.action(payload)
  })
  assert.equal(f.calls.length, 1)
  f.restart()
  assert.equal(await f.tick(), false)
  assert.equal((await f.state()).runs.length, 1)
})

test('an upgrade between claim and dispatch suppresses duplicate legacy receipts', async (t) => {
  for (const accepted of [false, true]) {
    const f = await setup(t)
    await f.action(request(f.threadId))
    await f.action(request(f.threadId, { frequency: 'weekdays' }))
    f.set('2026-03-06T13:00Z')
    await f.tick((payload) => {
      if (accepted) void f.action(payload)
      f.app.close()
    })
    const db = new DatabaseSync(join(f.directory, 'chat.sqlite'))
    // Older versions left every duplicate pending. This isolated database
    // simulates both the pre-dispatch and the post-acceptance crash windows.
    db.exec(`ALTER TABLE routine_claims RENAME TO ignored_old_fixture;
      UPDATE routine_history SET reason=NULL WHERE reason='duplicate'`)
    db.close()
    f.restart()
    await f.tick()
    const { runs, routines } = await f.state()
    assert.equal(runs.length, 1)
    assert.equal(f.calls.length, 1)
    assert.equal(routines[1].history[0].status, 'duplicate')
  }
})

test('editing the winning rule and rolling the clock back cannot free a claimed message for another rule', async (t) => {
  for (const legacy of [false, true]) {
    const f = await setup(t)
    const p = request(f.threadId)
    const { id } = await f.action(p)
    f.set('2026-03-06T13:00Z')
    await f.tick()
    await new Promise((resolve) => setImmediate(resolve))
    await f.action({ ...p, id, prompt: 'A replacement prompt.' })
    f.app.close()
    if (legacy) {
      // Simulate the older schema from the disposable fixture only.
      const db = new DatabaseSync(join(f.directory, 'chat.sqlite'))
      db.exec('ALTER TABLE routine_claims RENAME TO ignored_old_fixture')
      db.close()
    }
    f.set('2026-03-06T12:00Z')
    f.restart()
    await f.action(request(f.threadId, { frequency: 'once', date: '2026-03-06' }))
    f.set('2026-03-06T13:00Z')
    await f.tick()
    assert.equal(f.calls.length, 1)
    assert.equal((await f.state()).routines[1].history[0].status, 'duplicate')
    assert.equal((await f.state()).runs.length, 1)
  }
})

test('a second schedule cannot take over a withdrawn future claim, but the original can resume it', async (t) => {
  const f = await setup(t)
  const { id } = await f.action(request(f.threadId, { frequency: 'once', date: '2026-03-06' }))
  f.set('2026-03-06T13:00Z')
  await f.tick(() => f.app.close())
  f.set('2026-03-06T12:00Z')
  f.restart()
  await f.action(pause(id, true))
  await f.action(request(f.threadId))
  await f.action(pause(id, false))
  f.set('2026-03-06T13:00Z')
  await f.tick()
  assert.equal(f.calls.length, 1)
  assert.equal((await f.state()).routines[1].history[0].status, 'duplicate')
  assert.equal((await f.state()).runs.length, 1)
})

test('history links use accepted run receipts after edits and restart and exclude a mismatched chat', async (t) => {
  const f = await setup(t)
  const other = await f.action({ ...bot, name: 'Other bot' })
  const shared = request(f.threadId)
  const { id } = await f.action(shared)
  const due = at('2026-03-06T13:00Z')
  f.set(due)
  await f.tick()
  await new Promise((resolve) => setImmediate(resolve))
  const delivered = (await f.first()).history[0]
  assert.equal(delivered.status, 'done')
  assert.ok(delivered.runId)
  await f.action(request(f.threadId, { id, title: 'New title', prompt: 'New prompt.' }))
  const duplicate = await f.action({
    type: 'send',
    requestId: randomUUID(),
    threadId: other.threadId,
    text: shared.prompt,
  })
  await new Promise((resolve) => setImmediate(resolve))
  f.restart()
  assert.deepEqual((await f.first()).history, [delivered])
  f.set(due + day)
  await f.tick(async () => {
    throw Object.assign(Error(), { code: 'low_storage' })
  })
  assert.deepEqual((await f.first()).history, [{ at: due + day, status: 'storage' }, delivered])
  // An imported or damaged receipt must never point into a different chat.
  const db = new DatabaseSync(join(f.directory, 'chat.sqlite'))
  try {
    db.prepare(
      'UPDATE routine_history SET requestId=(SELECT requestId FROM runs WHERE id=?) WHERE routineId=? AND at=?',
    ).run(duplicate.runId, id, due)
  } finally {
    db.close()
  }
  f.restart()
  assert.deepEqual((await f.first()).history[1], { at: due, status: 'error' })
})

function runOnce(row, extra = {}) {
  return {
    type: 'runRoutineNow',
    id: row.id,
    revision: row.revision,
    threadId: row.threadId,
    models,
    prompt: row.prompt,
    requestId: randomUUID(),
    confirmed: true,
    ...extra,
  }
}

test('a manual run is bound to one approval, chat and revision, without moving the schedule or changing pause', async (t) => {
  const f = await setup(t)
  const q = request(f.threadId, { frequency: 'once', date: '2026-03-06' })
  await f.action(q)
  const row = await f.first()
  const other = await f.action({ ...bot, name: 'Pat' })
  const send = runOnce(row)
  for (const bad of [
    { confirmed: false },
    { confirmed: undefined },
    { requestId: 'no' },
    { id: 'bad' },
    { threadId: other.threadId },
    { models: ['claude'] },
    { revision: undefined },
    { revision: 0 },
    { prompt: row.prompt + ' more' },
    { vision: {} },
    { replyTo: 'bad' },
    { type: 'runRoutineNow', botId: other.botId },
  ]) {
    await assert.rejects(f.action({ ...send, ...bad }), { expose: true })
  }
  assert.equal(f.calls.length, 0)
  assert.equal((await f.first()).history.length, 0)
  f.answer = () =>
    JSON.stringify({
      text: 'Manual result',
      handoffs: [{ botId: other.botId, task: 'Other chat' }],
      questions: [{ question: 'Question?', options: ['A', 'B'] }],
      computer: 'login',
    })
  const receipt = await f.action(send)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(f.calls.length, 1)
  const state = await f.state()
  assert.equal(state.runs.length, 1)
  assert.equal(state.messages.length, 2)
  assert.equal(state.messages.at(-1).text, 'Manual result\n\nRGOS: Pat was not messaged. To send it, say “tell Pat to …”.')
  assert.equal(state.messages.at(-1).questions, undefined)
  assert.equal(state.messages.at(-1).computer, undefined)
  const current = await f.first()
  assert.deepEqual(current.history, [
    { manual: true, at: at('2026-03-06T12:00Z'), status: 'done', runId: receipt.runId },
  ])
  assert.equal(current.revision, row.revision)
  assert.equal(current.nextAt, row.nextAt)
  assert.equal(current.ended, false)
  f.restart()
  assert.equal((await f.action(send)).type, 'duplicate')
  await assert.rejects(f.action(runOnce(row)), /recently/)
  assert.equal(f.calls.length, 1)
  await f.action(pause(row.id, true))
  await assert.rejects(f.action(runOnce(row)), /changed/)
  f.set('2026-03-06T12:20Z')
  await f.action(runOnce(await f.first()))
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal((await f.first()).paused, true)
  assert.equal((await f.first()).nextAt, null)
  await f.action(pause(row.id, false))
  assert.equal((await f.first()).nextAt, row.nextAt)
  f.answer = () => 'Scheduled result'
  f.set(row.nextAt)
  await f.tick()
  assert.equal(f.calls.length, 3)
  const ended = await f.first()
  assert.equal(ended.ended, true)
  assert(!ended.history[0].manual)
  await assert.rejects(f.action(runOnce(ended)), /ended/)
})

test('manual runs reject stale models or due schedules, protect pending work and deduplicate concurrent retries', async (t) => {
  const f = await setup(t)
  const q = request(f.threadId)
  await f.action(q)
  const row = await f.first()
  await f.action({ ...bot, type: 'updateBot', botId: f.botId, order: ['chatgpt', 'claude'] })
  await assert.rejects(f.action(runOnce(row)), /provider/i)
  await f.action({ ...bot, type: 'updateBot', botId: f.botId, order: [...models, 'gemini'] })
  await assert.rejects(f.action(runOnce(row, { models: [...models, 'gemini'] })), /provider/i)
  await f.action({ ...bot, type: 'updateBot', botId: f.botId, order: models })
  f.set(row.nextAt - 1000)
  await assert.rejects(f.action(runOnce(row)), /scheduled/i)
  f.set(row.nextAt)
  await assert.rejects(f.action(runOnce(row)), /scheduled/i)
  assert.equal(f.calls.length, 0)
  await f.tick()
  await new Promise((resolve) => setImmediate(resolve))
  await assert.rejects(f.action(runOnce(row)), /recently/)
  f.set(row.nextAt + 120000)
  const pending = Promise.withResolvers()
  f.answer = () => pending.promise
  const p = runOnce(row)
  const [a, b] = await Promise.all([f.action(p), f.action(p)])
  assert.equal(a.runId, b.runId)
  assert.equal(b.type, 'duplicate')
  assert.equal(f.calls.length, 2)
  f.set(row.nextAt + 300000)
  await assert.rejects(f.action(runOnce(row)), /open/i)
  pending.reject(Object.assign(Error(), { code: 'unavailable' }))
  await new Promise((resolve) => setImmediate(resolve))
  f.restart()
  await assert.rejects(f.action(runOnce(row)), /open/i)
  assert.equal((await f.first()).history[0].status, 'paused')
  f.answer = () => JSON.stringify({ text: 'Finished', steps: [{ model: 'chatgpt', task: 'more work' }] })
  await f.action({ type: 'resume', runId: a.runId })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal((await f.first()).history[0].status, 'done')
  // Like a scheduled run, it may take the steps it planned.
  assert.equal(f.calls.length, 4)
})

test('selected weekdays round-trip, reject equivalent schedules and share one delivery across overlapping days', async (t) => {
  const f = await setup(t)
  for (const weekdays of [undefined, [], [-1], [0, 7], [2, 2], ['1'], [1.5], null]) {
    await assert.rejects(f.action(request(f.threadId, { frequency: 'selected', weekdays })), { expose: true })
  }
  await assert.rejects(f.action(request(f.threadId, { weekdays: [1] })), { expose: true })
  const p = request(f.threadId, { frequency: 'selected', weekdays: [5, 1, 3] })
  await f.action(p)
  assert.equal((await f.action({ ...p, weekdays: [1, 3, 5] })).type, 'duplicate')
  await assert.rejects(f.action({ ...p, requestId: randomUUID(), weekdays: [3, 1, 5] }), /already scheduled/)
  await f.action(request(f.threadId, { frequency: 'weekly', weekday: 5 }))
  await assert.rejects(f.action({ ...p, requestId: randomUUID(), weekdays: [5] }), /already scheduled/)
  await f.action(
    request(f.threadId, {
      frequency: 'selected',
      weekdays: [0, 2],
      time: '02:30',
      timezone: 'America/New_York',
    }),
  )
  f.restart()
  const [selected, friday, dst] = (await f.state()).routines
  assert.deepEqual(selected.weekdays, [1, 3, 5])
  assert.equal(selected.weekday, null)
  assert.equal(selected.nextAt, friday.nextAt)
  assert.equal(dst.nextAt, at('2026-03-10T06:30Z'))
  f.set(selected.nextAt)
  await f.tick()
  assert.equal(f.calls.length, 1)
  assert.equal((await f.state()).routines[1].history[0].status, 'duplicate')
  assert.equal((await f.first()).nextAt, at('2026-03-09T13:00Z'))
  await f.action({ ...p, id: selected.id, weekdays: [0, 1] })
  assert.equal((await f.first()).nextAt, at('2026-03-08T13:00Z'))
})

const repeat = (threadId, options) => {
  const { time, ...base } = request(threadId, { timezone: 'America/Los_Angeles' })
  return { ...base, ...options }
}
const settle = () => new Promise((resolve) => setImmediate(resolve))

test('leap-day routines recover a missing next run and keep going after they fire', async (t) => {
  const f = await setup(t)
  await f.action(repeat(f.threadId, { frequency: 'cron', cron: '0 9 29 2 *' }))
  const leapDay = at('2028-02-29T17:00Z')
  assert.equal((await f.first()).nextAt, leapDay)
  f.app.close()
  const db = new DatabaseSync(join(f.directory, 'chat.sqlite'))
  db.exec('UPDATE routines SET nextAt=NULL')
  db.close()
  f.restart()
  assert.equal((await f.first()).nextAt, leapDay)
  f.set(leapDay)
  await f.tick()
  await settle()
  assert.equal(f.calls.length, 1)
  assert.equal((await f.first()).nextAt, at('2032-02-29T17:00Z'))
})

test('a cron with no future date finishes its last run and ends like a one-time message', async (t) => {
  const f = await setup(t)
  const spec = repeat(f.threadId, { frequency: 'cron', cron: '0 9 * * *' })
  const { id } = await f.action(spec)
  f.set((await f.first()).nextAt)
  // Simulate a saved schedule whose next date can no longer be found.
  const db = new DatabaseSync(join(f.directory, 'chat.sqlite'))
  db.exec("UPDATE routines SET time='0 9 31 2 *'")
  db.close()
  await f.tick()
  await settle()
  assert.equal(f.calls.length, 1)
  f.restart()
  const row = await f.first()
  assert.equal(row.ended, true)
  assert.equal(row.nextAt, null)
  await assert.rejects(f.action(pause(id, false)), /ended/)
  await assert.rejects(f.action(runOnce(row)), /ended/)
})

test('cron and interval routines are listed and fire on time, not before', async (t) => {
  const f = await setup(t)
  await f.action(repeat(f.threadId, { frequency: 'cron', cron: '0  8-22/2 * * *' }))
  await f.action(repeat(f.threadId, { frequency: 'interval', everyMinutes: 150, prompt: 'Check mail.' }))
  const [a, b] = (await f.state()).routines
  assert.deepEqual(
    [a.frequency, a.cron, a.time, a.timezone, a.nextAt],
    ['cron', '0 8-22/2 * * *', '', 'America/Los_Angeles', at('2026-03-06T16:00Z')],
  )
  assert.deepEqual(
    [b.frequency, b.everyMinutes, b.time, b.weekday, b.nextAt],
    ['interval', 150, '', null, at('2026-03-06T14:30Z')],
  )
  f.set('2026-03-06T14:29:59Z')
  assert.equal(await f.tick(), false)
  // Ten minutes late: it runs, and the rhythm stays where it was.
  f.set('2026-03-06T14:40Z')
  await f.tick()
  await settle()
  assert.equal(f.calls.length, 1)
  assert.equal((await f.state()).routines[1].nextAt, at('2026-03-06T17:00Z'))
  for (const time of ['2026-03-06T16:00Z', '2026-03-06T17:00Z', '2026-03-06T18:00Z']) {
    f.set(time)
    await f.tick()
    await settle()
  }
  // Several runs on one local day each get their own receipt.
  assert.equal(f.calls.length, 4)
  assert.deepEqual(
    (await f.state()).routines.map((r) => [r.history.length, r.nextAt]),
    [
      [2, at('2026-03-06T20:00Z')],
      [2, at('2026-03-06T19:30Z')],
    ],
  )
})

test('routines created paused stay off until unpaused, then count from that moment', async (t) => {
  const f = await setup(t)
  const specs = [
    repeat(f.threadId, { frequency: 'cron', cron: '0 9 * * *', paused: true }),
    repeat(f.threadId, { frequency: 'interval', everyMinutes: 30, paused: true, prompt: 'Check mail.' }),
    request(f.threadId, { paused: true, prompt: 'Daily.' }),
    request(f.threadId, { frequency: 'once', date: '2026-03-20', paused: true, prompt: 'Once.' }),
  ]
  const ids = []
  for (const spec of specs) ids.push((await f.action(spec)).id)
  f.set('2026-03-10T12:00Z')
  assert.equal(await f.tick(), false)
  assert.ok((await f.state()).routines.every((r) => r.paused && r.nextAt === null))
  for (const id of ids) await f.action(pause(id, false))
  assert.deepEqual(
    (await f.state()).routines.map((r) => r.nextAt),
    ['2026-03-10T16:00Z', '2026-03-10T12:30Z', '2026-03-10T13:00Z', '2026-03-20T13:00Z'].map(at),
  )
  await assert.rejects(f.action(repeat(f.threadId, { ...specs[0], requestId: randomUUID() })), /already/)
  await assert.rejects(f.action({ ...specs[0], requestId: randomUUID(), paused: 'yes' }), /pause/)
  assert.equal((await f.action(specs[0])).type, 'duplicate')
})

test('late cron and interval runs are missed or caught up once, like other routines', async (t) => {
  const f = await setup(t)
  await f.action(repeat(f.threadId, { frequency: 'cron', cron: '0 9 * * *' }))
  await f.action(repeat(f.threadId, { frequency: 'interval', everyMinutes: 1440, prompt: 'Check mail.' }))
  // More than six hours after the latest time of both.
  f.set('2026-03-07T23:30Z')
  await f.tick()
  assert.equal(f.calls.length, 0)
  const [cronRow, intervalRow] = (await f.state()).routines
  assert.deepEqual(cronRow.history, [{ at: at('2026-03-06T17:00Z'), status: 'missed' }])
  // The clocks moved forward in between.
  assert.equal(cronRow.nextAt, at('2026-03-08T16:00Z'))
  assert.deepEqual(intervalRow.history, [{ at: at('2026-03-07T12:00Z'), status: 'missed' }])
  assert.equal(intervalRow.nextAt, at('2026-03-08T12:00Z'))
})

test('invalid cron and interval input is refused with a clear message', async (t) => {
  const f = await setup(t)
  const cronRule = { frequency: 'cron', cron: '0 9 * * *' }
  const interval = { frequency: 'interval', everyMinutes: 30 }
  for (const [spec, message] of [
    [{ ...cronRule, cron: undefined }, /cron schedule/],
    [{ ...cronRule, cron: '0 9 * *' }, /five fields/],
    [{ ...cronRule, cron: '0 9 * * MON' }, /day of week/],
    [{ ...cronRule, cron: '0 0 31 2 *' }, /no matching time/],
    [{ ...cronRule, cron: '1,'.repeat(50) + '1 * * * *' }, /100 characters/],
    [{ ...cronRule, time: '09:00' }, /Leave out/],
    [{ ...cronRule, date: '2026-04-01' }, /Leave out/],
    [{ ...cronRule, weekday: 1 }, /Leave out/],
    [{ ...cronRule, weekdays: [1] }, /Leave out/],
    [{ ...cronRule, everyMinutes: 30 }, /Leave out/],
    [{ ...cronRule, timezone: undefined }, /time zone/],
    [{ ...interval, everyMinutes: 14 }, /15 to 1440/],
    [{ ...interval, everyMinutes: 1441 }, /15 to 1440/],
    [{ ...interval, everyMinutes: 30.5 }, /15 to 1440/],
    [{ ...interval, everyMinutes: '30' }, /15 to 1440/],
    [{ ...interval, timezone: 'Nowhere/Else' }, /time zone/],
    [{ ...interval, time: '09:00' }, /Leave out/],
    [{ frequency: 'daily', time: '09:00', cron: '0 9 * * *' }, /frequency/],
  ])
    await assert.rejects(f.action(repeat(f.threadId, spec)), { status: 400, message })
  assert.deepEqual((await f.state()).routines, [])
})

test('a routine can change between daily, cron and interval, and renaming keeps the rhythm', async (t) => {
  const f = await setup(t)
  const daily = request(f.threadId)
  const { id } = await f.action(daily)
  const spec = repeat(f.threadId, { id, frequency: 'cron', cron: '30 7 * * 1-5' })
  await f.action(spec)
  assert.equal((await f.first()).nextAt, at('2026-03-06T15:30Z'))
  const every = repeat(f.threadId, { id, frequency: 'interval', everyMinutes: 30 })
  await f.action(every)
  f.set('2026-03-06T12:10Z')
  await f.action({ ...every, title: 'Renamed' })
  assert.equal((await f.first()).nextAt, at('2026-03-06T12:30Z'))
  await f.action({ ...every, everyMinutes: 60 })
  assert.equal((await f.first()).nextAt, at('2026-03-06T13:10Z'))
  await f.action({ ...daily, id })
  const row = await f.first()
  assert.deepEqual([row.frequency, row.time, row.nextAt], ['daily', '13:00', at('2026-03-06T13:00Z')])
  assert.equal(row.cron, undefined)
  assert.equal(row.everyMinutes, undefined)
})

test('a run that is a few hours late still happens', async (t) => {
  const f = await setup(t)
  await f.action(request(f.threadId))
  f.set(at('2026-03-06T13:00Z') + 5 * 3600000)
  await f.tick()
  assert.equal(f.calls.length, 1)
})
