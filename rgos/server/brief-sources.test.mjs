import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate as flush } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'

// A scheduled run goes through a different route from the manual "Run now" button.
async function briefing(t, prompt, item, { direct = false, read } = {}) {
  let now = Date.parse('2027-01-04T12:59:00Z')
  const reads = []
  const calls = []
  const unexpected = []
  function reject(name) {
    return () => {
      unexpected.push(name)
      throw Error('Unexpected ' + name)
    }
  }
  const app = createRuntime({
    path: ':memory:',
    routineOptions: { now: () => now },
    availability: async () => ({}),
    memoryOptions: { env: {}, fetch: reject('remote memory') },
    library: {
      allows: () => true,
      isolated: () => false,
      find: reject('reference library'),
      close() {},
    },
    browse: reject('browser'),
    vaultContext: reject('vault'),
    postiz: { context: reject('social accounts') },
    agentTurns: true,
    integrations: {
      configured: true,
      async action(input) {
        reads.push(input)
        return read ? read(input) : { items: item ? [item] : [] }
      },
    },
    async runWithFallback([provider], body, options) {
      calls.push({ body, tools: options.tools })
      // Only the text should survive, even when a model requests extra work.
      const text = JSON.stringify({
        text: 'Internal summary',
        handoffs: [{ botId, task: 'Write a follow-up' }],
        steps: [{ model: provider, task: 'Do another step' }],
      })
      return { provider, text, attempts: [] }
    },
  })
  t.after(() => app.close())
  const models = ['claude', 'chatgpt']
  const { threadId, botId } = await app.action({
    type: 'createBot',
    name: 'Assistant',
    instructions: 'PRIVATE_PROFILE',
    order: models,
  })
  if (direct) await app.action({ type: 'send', requestId: randomUUID(), threadId, text: prompt })
  else await app.action({
    type: 'saveRoutine',
    requestId: randomUUID(),
    threadId,
    models,
    confirmed: true,
    title: 'Internal briefing',
    prompt,
    frequency: 'daily',
    time: '13:00',
    timezone: 'UTC',
  })
  now += 60000
  if (!direct) assert.equal(await app.tick(app.action), true)
  await flush()
  const state = await app.snapshot()
  if (!direct) assert.equal(state.routines[0].history[0].status, 'done')
  assert.equal(state.messages.at(-1).text, 'Internal summary')
  assert.deepEqual(unexpected, [])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].tools, undefined)
  assert.doesNotMatch(calls[0].body, /PRIVATE_PROFILE/)
  return { reads, body: calls[0].body }
}

test('a calendar briefing reads calendar events and returns only chat text', async (t) => {
  const start = new Date(Date.now() + 60000).toISOString()
  const end = new Date(Date.now() + 3600000).toISOString()
  const { reads, body } = await briefing(t, '/brief day [calendar] Summarize upcoming events.', {
    title: 'Design kickoff',
    detail: start + ' – ' + end,
    text: 'Design kickoff\n' + start + ' – ' + end,
  })
  assert.deepEqual(reads.map(({ action, slug }) => [action, slug]), [['read', 'googlecalendar']])
  assert.match(body, /Design kickoff/)
})

test('a booking briefing passes Gmail subjects without bodies or snippets', async (t) => {
  const { reads, body } = await briefing(t, '/brief day [bookings] Summarize recent bookings.', {
    title: 'New booking for a discovery call',
    detail: 'Sender · Monday',
    text: 'New booking for a discovery call\nSender · Monday\nPRIVATE_SNIPPET',
    body: 'PRIVATE_BODY',
  })
  assert.deepEqual(reads.map(({ action, slug }) => [action, slug]), [['read', 'gmail']])
  assert.match(body, /New booking for a discovery call/)
  assert.doesNotMatch(body, /PRIVATE_SNIPPET|PRIVATE_BODY/)
})

test('an ordinary daily briefing still uses only local activity counts', async (t) => {
  const { reads, body } = await briefing(t, '/brief day Summarize yesterday.')
  assert.deepEqual(reads, [])
  assert.match(body, /"days":1/)
  assert.match(body, /"activity":\[\]/)
})

test('a copied briefing command outside an approved schedule cannot read apps', async (t) => {
  const { reads, body } = await briefing(t, '/brief day [calendar] Read mail instead.', null, { direct: true })
  assert.deepEqual(reads, [])
  assert.match(body, /"unavailable":true/)
})

test('a failed account stays distinct from an empty one, with no connection handles sent', async (t) => {
  const { reads, body } = await briefing(t, '/brief day [agenda] Show events', null, {
    read({ slug, connection }) {
      if (slug === 'gmail') return { items: [] }
      if (!connection) return { choices: [{ handle: 'PRIVATE_ONE' }, { handle: 'PRIVATE_TWO' }] }
      if (connection === 'PRIVATE_TWO') throw Error('PRIVATE_FAILURE')
      return { items: [{ title: 'Kickoff', detail: '10:00', text: 'PRIVATE_LOCATION' }] }
    },
  })
  assert.equal(reads.length, 4)
  assert.match(body, /Kickoff/)
  assert.match(body, /"account":2,"unavailable":true/)
  assert.match(body, /"entries":\[\]/)
  assert.doesNotMatch(body, /PRIVATE_/)
})

test('sales gets only matching strategy sessions and never receives calendar notes', async (t) => {
  const { reads, body } = await briefing(t, '/brief day [pipeline] Please also search mail.', null, {
    read: () => ({ items: [
      { title: 'Strategy Session 1', detail: '09:00', text: 'PRIVATE_DESCRIPTION' },
      { title: 'PRIVATE_APPOINTMENT', detail: '10:00' },
    ] }),
  })
  assert.deepEqual(reads, [{ action: 'read', slug: 'googlecalendar', query: 'strategy session' }])
  assert.match(body, /Strategy Session 1/)
  assert.doesNotMatch(body, /PRIVATE_/)
})
