import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { createCallActions } from './call-actions.mjs'
import { fakeCalls, phoneId, phonePlan, meetingPlan } from './calls.fixture.mjs'
function setup(t) {
  const db = new DatabaseSync(':memory:')
  const f = fakeCalls()
  const threadId = randomUUID(),
    other = randomUUID(),
    group = randomUUID()
  db.exec('CREATE TABLE threads(id TEXT PRIMARY KEY,title TEXT,isGroup INTEGER)')
  for (const [id, name] of [
    [threadId, 'Ellis'],
    [other, 'Emma'],
    [group, 'Everyone'],
  ])
    db.prepare('INSERT INTO threads VALUES (?,?,?)').run(id, name, +(id === group))
  const session = { valid: () => !f.expired, key: 'session-a', signal: new AbortController().signal }
  let now = Date.now(),
    calls = createCallActions(db, () => now)
  t.after(() => {
    calls.close()
    db.close()
  })
  const run = (data, owner = session) => calls.action({ threadId, ...data }, owner, f.integrations)
  const list = () => run({ action: 'list' })
  const prepare = (plan = phonePlan) => run({ action: 'prepare', ...plan })
  const approve = (token, extra = {}, who) =>
    run({ action: 'approve', token, approved: true, consent: true, ...extra }, who)
  return Object.assign(f, {
    db,
    threadId,
    other,
    session,
    run,
    group,
    list,
    prepare,
    approve,
    restart() {
      calls.close()
      calls = createCallActions(db, () => now)
    },
    age() {
      now += 180001
    },
  })
}
test('calls require an exact, valid, unexpired review and consent for the specific owner and direct thread', async (t) => {
  const f = setup(t)
  assert.deepEqual(await f.list(), { configured: true, entries: [] })
  await assert.rejects(f.prepare({ ...phonePlan, threadId: f.group }))
  await assert.rejects(f.prepare({ ...phonePlan, endpoint: 'https://example.invalid/' }))
  await assert.rejects(f.prepare({ ...phonePlan, number: '911' }))
  assert.equal(f.requests.length, 0)
  const { token, plan } = await f.prepare()
  assert.equal(plan.number, phonePlan.number)
  assert.equal(plan.name, 'Ellis')
  for (const change of [
    { approved: false },
    { consent: false },
    { consent: 'true' },
    { goal: 'change' },
    { threadId: f.other },
    { kind: 'meeting' },
    { number: '+14155550100' },
  ])
    await assert.rejects(f.approve(token, change))
  await assert.rejects(f.approve(token, {}, { ...f.session, key: 'other' }))
  await f.run({ action: 'discard', token })
  await assert.rejects(f.approve(token))
  const stale = await f.prepare()
  f.age()
  await assert.rejects(f.approve(stale.token))
  const changed = await f.prepare()
  f.db.prepare("UPDATE threads SET title='Another' WHERE id=?").run(f.threadId)
  await assert.rejects(f.approve(changed.token))
  assert.equal(f.posts.length, 0)
  assert.equal(f.reads, 0)
})
test('account replacement, ambiguous account, expiry and revoked session during provider checks cannot dispatch', async (t) => {
  const f = setup(t)
  const first = await f.prepare()
  f.key = 'changed'
  await assert.rejects(f.approve(first.token), /account changed/)
  f.multiple = true
  await assert.rejects(f.prepare(), /exactly one/)
  f.multiple = false
  const second = await f.prepare()
  f.duringCheck = () => f.age()
  await assert.rejects(f.approve(second.token))
  f.duringCheck = null
  const third = await f.prepare()
  f.duringCheck = () => {
    f.expired = true
  }
  await assert.rejects(f.approve(third.token))
  assert.equal(f.posts.length, 0)
})
test('one durable dispatch under concurrent approval, masked history and reviewable result after restart', async (t) => {
  const f = setup(t)
  const review = await f.prepare()
  review.plan.goal = 'other question'
  const dispatch = f.approve(review.token)
  await assert.rejects(f.approve(review.token))
  const { entry } = await dispatch
  assert.equal(entry.state, 'pending')
  await assert.rejects(f.prepare())
  await assert.rejects(f.approve(review.token))
  assert.equal(f.posts.length, 1)
  assert.equal(f.posts[0].body.phone_number, phonePlan.number)
  assert(f.posts[0].body.task.includes(phonePlan.goal))
  assert(!f.posts[0].body.task.includes('other question'))
  const id = entry.id
  assert.notEqual(id, phoneId)
  f.restart()
  const list = await f.list()
  assert.deepEqual(list.entries, [entry])
  assert.deepEqual((await f.run({ action: 'list', threadId: f.other })).entries, [])
  for (const value of [phoneId, 'ca_bland_ai', phonePlan.number, phonePlan.goal, review.token])
    assert(!JSON.stringify(list).includes(value))
  await assert.rejects(f.run({ action: 'stop', id, threadId: f.other, confirmed: true }))
  await assert.rejects(f.run({ action: 'refresh', id, threadId: f.other }))
  await assert.rejects(f.run({ action: 'stop', id, confirmed: false }))
  assert.equal((await f.run({ action: 'refresh', id })).entry.state, 'active')
  f.key = 'changed'
  await assert.rejects(f.run({ action: 'stop', id, confirmed: true }))
  f.key = 'private'
  assert.equal((await f.run({ action: 'stop', id, confirmed: true })).entry.state, 'stopping')
  await assert.rejects(f.run({ action: 'stop', id, confirmed: true }))
  const result = await f.run({ action: 'refresh', id })
  assert.equal(result.entry.state, 'ended')
  assert.match(result.summary, /opens at nine/)
  assert.match(result.transcript, /Nine in the morning/)
  assert(!JSON.stringify(result).includes('private-fixture'))
  assert(!JSON.stringify(f.db.prepare('SELECT * FROM call_receipts').all()).includes('studio opens'))
  assert.equal(f.posts.length, 2)
})
test('an uncertain acknowledgement consumes the approval across worker restarts and does not redial', async (t) => {
  const f = setup(t)
  const { token } = await f.prepare()
  f.dropped = true
  assert.equal((await f.approve(token)).entry.state, 'unknown')
  f.restart()
  await assert.rejects(f.approve(token))
  await assert.rejects(f.prepare())
  const [{ id, state, canRefresh }] = (await f.list()).entries
  assert.equal(canRefresh, false)
  assert.equal(state, 'unknown')
  await assert.rejects(f.run({ action: 'refresh', id }), /provider dashboard/)
  assert.equal(f.posts.length, 1)
})
test('only approved meeting URL crosses the pinned account, leave uses the original bot ID', async (t) => {
  const f = setup(t)
  const { token, plan } = await f.prepare(meetingPlan)
  assert.equal(plan.url, meetingPlan.url)
  assert.equal(f.posts.length, 0)
  const { entry } = await f.approve(token)
  assert.equal(entry.target, 'Google Meet')
  assert(!JSON.stringify(entry).includes('abc-defg-hij'))
  assert.equal(f.posts[0].body.meeting_url, plan.url)
  const id = entry.id
  assert.equal((await f.run({ action: 'refresh', id })).entry.state, 'active')
  await f.run({ action: 'stop', id, confirmed: true })
  assert.equal((await f.run({ action: 'refresh', id })).entry.state, 'ended')
  assert.equal(f.posts.length, 2)
  await assert.rejects(f.run({ action: 'stop', id, confirmed: true }))
  const channel = await f.integrations.callSession('meeting', f.session)
  await assert.rejects(channel.proxy('POST', 'https://example.invalid/'))
  await assert.rejects(channel.proxy('POST', 'https://api.bland.ai/v1/calls'))
  await assert.rejects(f.integrations.action({ action: 'call', slug: 'recallai' }))
  assert.equal(f.posts.length, 2)
})

test('an uncertain stop keeps the original reference for an explicit status check', async (t) => {
  const f = setup(t)
  const { token } = await f.prepare()
  const {
    entry: { id },
  } = await f.approve(token)
  f.dropped = true
  const { entry } = await f.run({ action: 'stop', id, confirmed: true })
  assert.equal(entry.state, 'unknown')
  assert.equal(entry.canRefresh, true)
  f.restart()
  assert.equal((await f.list()).entries[0].canRefresh, true)
  assert.equal((await f.run({ action: 'refresh', id })).entry.state, 'active')
  assert.equal(f.posts.length, 2)
})
