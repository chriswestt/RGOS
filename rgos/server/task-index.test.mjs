import assert from 'node:assert/strict'
import test from 'node:test'
import { quickStop, taskIndex, taskLabels } from '../../web/rgos/task-index.ts'

const run = (id, status = 'paused', threadId = 'home') => ({ id, status, threadId, createdAt: 1000 })
const message = (id, runId, threadId, status, botId = 'bot') => ({
  id,
  runId,
  threadId,
  botId,
  status,
  text: 'Message ' + id,
  createdAt: 1000,
})

test('task picker retains an older pause beyond thousands of completed exchanges', () => {
  const requests = [run('old')]
  const messages = [
    message('private request', 'old', 'home', 'done', null),
    message('resume', 'old', 'home', 'paused'),
  ]
  for (let n = 0; n < 12000; n++) {
    requests.push(run('completed-' + n, 'done'))
    messages.push(message('reply-' + n, 'completed-' + n, 'home', 'done'))
  }
  const rows = taskIndex(requests, messages).get('home')
  assert.equal(rows.paused.length, 1)
  assert.equal(rows.working.length, 0)
  assert.equal(rows.paused[0].request.id, 'private request')
  assert.equal(rows.paused[0].marker.id, 'resume')
})
test('current tasks distinguish identical requests and separate the matching run on completion', () => {
  const a = run('first', 'working'),
    b = run('next', 'working')
  const messages = [a, b].map((x) => message('same text', x.id, 'home', 'done', null))
  assert.deepEqual(
    taskIndex([a, b], messages)
      .get('home')
      .working.map((r) => r.run.id)
      .sort(),
    ['first', 'next'],
  )
  assert.deepEqual(
    taskIndex([{ ...a, status: 'stopped' }, b], messages)
      .get('home')
      .working.map((r) => r.run.id),
    ['next'],
  )
  assert.equal(
    taskIndex(
      [
        { ...a, status: 'done' },
        { ...b, status: 'error' },
      ],
      messages,
    ).size,
    0,
  )
})
test('delegated steps share a row but never expose the original private request in a different chat', () => {
  const messages = [
    message('owner', 'one', 'home', 'done', null),
    message('private', 'one', 'home', 'paused'),
    message('team marker', 'one', 'team', 'paused'),
    message('other marker', 'one', 'team', 'paused', 'bot2'),
    message('done', 'one', 'other', 'done'),
  ]
  const groups = taskIndex([run('one')], messages)
  assert.equal(groups.size, 2)
  assert.equal(groups.get('home').paused[0].request.id, 'owner')
  assert.equal(groups.get('home').paused[0].marker.id, 'private')
  const tasks = groups.get('team').paused
  assert.equal(tasks.length, 1)
  assert.equal(tasks[0].steps, 2)
  assert.equal(tasks[0].request, undefined)
  assert.equal(tasks[0].marker.threadId, 'team')
  assert.ok(!JSON.stringify(tasks).includes('Message owner'))
})
test('a paused branch is not resumable while its run is still working elsewhere', () => {
  const messages = [
    message('a', 'a', 'waiting', 'paused'),
    message('b', 'a', 'working', 'working'),
    message('c', 'missing', 'elsewhere', 'working'),
  ]
  const tasks = taskIndex([run('a', 'working')], messages)
  assert.equal(tasks.get('home').working.length, 1)
  assert.equal(tasks.has('waiting'), false)
  assert.equal(tasks.has('elsewhere'), false)
  assert.equal(tasks.get('working').working.length, 1)
  const paused = taskIndex([run('a')], messages)
  assert.equal(paused.has('working'), false)
  assert.equal(paused.get('waiting').paused[0].marker.id, 'a')
})

test('matching previews keep request order across status changes, clock ties and late divergence', () => {
  const prefix = 'Review the entire project and apply the changes to '
  const prompts = ['repeat', prefix + 'section 1', 'repeat', prefix + 'section 2', 'Unrelated task']
  const messages = prompts.map((text, i) => ({
    ...message('owner-' + i, String(i), 'home', 'done', null),
    text,
  }))
  for (const flip of [0, 1]) {
    const runs = prompts.map((_, i) => run(String(i), i < 2 === !!flip ? 'paused' : 'working'))
    const group = taskIndex(runs, [...messages].reverse()).get('home')
    const labels = taskLabels([...group.paused, ...group.working], 'home', [])
    assert.deepEqual(
      prompts.map((_, i) => labels.get(String(i)).number),
      [1, 1, 2, 2, undefined],
    )
    assert.equal(labels.get('3').text, prefix + 'section 2')
    assert.deepEqual(labels.get('4'), { text: 'Unrelated task' })
  }
})

test('handoffs are numbered by origin, never by local arrival, without copying private content', () => {
  const runs = [run('a', 'working'), run('b', 'working')]
  const messages = [
    message('owner-a', 'a', 'home', 'done', null),
    message('owner-b', 'b', 'home', 'done', null),
    message('first local', 'b', 'team', 'working'),
    message('second local', 'a', 'team', 'working'),
  ]
  const groups = taskIndex(runs, messages)
  const tasks = groups.get('team').working
  const labels = taskLabels(tasks, 'team', [{ id: 'home', title: 'Lead' }])
  assert.deepEqual(labels.get('a'), { text: 'Handoff from Lead', number: 1 })
  assert.deepEqual(labels.get('b'), { text: 'Handoff from Lead', number: 2 })
  assert.equal(tasks[0].marker.id, 'first local')
  assert.equal(tasks[0].run.id, 'b')
  for (const [thread, group] of groups) {
    for (const task of group.working) {
      assert(task.multiStep)
      assert.equal(quickStop(task, thread), false)
    }
  }
})

test('lead chat cannot quick-stop a whole handoff even with just one visible marker', () => {
  const own = message('owner', 'one', 'home', 'done', null)
  const marker = message('working', 'one', 'home', 'working')
  const lead = (messages) => taskIndex([run('one', 'working')], [own, ...messages]).get('home').working[0]
  assert(quickStop(lead([marker]), 'home'))
  assert.equal(quickStop(lead([]), 'home'), false)
  const child = message('helper', 'one', 'team', 'working')
  const waiting = lead([child])
  assert.equal(waiting.request.id, 'owner')
  assert.equal(waiting.marker, undefined)
  assert(waiting.multiStep)
  assert.equal(quickStop(waiting, 'home'), false)
  for (const status of ['paused', 'done', 'working']) {
    const review = lead([{ ...child, status }, marker])
    assert.equal(review.steps, 1)
    assert(review.multiStep)
    assert.equal(quickStop(review, 'home'), false)
  }
})
