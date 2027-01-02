import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { createRuntime } from './runtime.mjs'

async function setup(t) {
  const calls = []
  const app = createRuntime({
    path: ':memory:', memoryOptions: { env: {} }, availability: async () => ({ claude: { ready: true } }),
    async runWithFallback([provider], prompt) {
      const profile = JSON.parse(prompt.match(/Your profile and pinned instructions: (.*)/)[1])
      calls.push({ name: profile.name, prompt })
      return { provider, text: JSON.stringify({ text: 'Reply from ' + profile.name }), attempts: [] }
    },
  })
  t.after(() => app.close())
  const members = {}
  for (const name of ['Outside', 'Social Media Manager', 'Content Editor', 'Content Editor 2', 'Content Editor 3']) {
    const info = await app.action({
      type: 'createBot', name, order: ['claude'],
      instructions: name === 'Content Editor 3' ? 'Private instruction sent only to third editor' : '',
    })
    members[name] = info.botId
  }
  const botIds = Object.values(members).slice(1)
  const { threadId } = await app.action({ type: 'createGroup', title: 'Content team', botIds })
  async function send(text, extra = {}) {
    const from = calls.length
    const payload = { type: 'send', text, threadId, requestId: randomUUID(), ...extra }
    const { runId } = await app.action(payload)
    assert.equal((await app.action(payload)).type, 'duplicate')
    let state
    await t.waitFor(async () => {
      state = await app.snapshot()
      assert.equal(state.runs.find(r => r.id === runId)?.status, 'done')
    })
    const messages = state.messages.filter(m => m.runId === runId)
    assert.equal(messages[0].text, text)
    assert.ok(messages.every(m => m.threadId === threadId))
    assert.equal(state.threads.filter(th => th.group).length, 1)
    const replies = messages.filter(m => m.botId)
    assert.equal(replies.length, calls.length - from)
    return { calls: calls.slice(from), replies, ids: replies.map(m => m.botId) }
  }
  return { send, members, botIds, app }
}

test('an ordinary group message picks one lead, with the right room and no private instructions from teammates', async t => {
  const { send, members } = await setup(t)
  assert.equal((await send('hello')).ids.length, 1)
  const clips = await send("Here's a YouTube video, let's clip it up. https://youtu.be/sample")
  assert.deepEqual(clips.ids, [members['Content Editor']])
  const [{ prompt }] = clips.calls
  assert.match(prompt, /"group":"Content team"/)
  assert.match(prompt, /"addressedTo":\["Content Editor"\]/)
  assert.match(prompt, /Social Media Manager/)
  assert.match(prompt, /Wait for explicit owner approval/)
  assert.doesNotMatch(prompt, /Private instruction sent only to third editor|"Outside"|runs this team on full auto/)
  const social = await send('When should we schedule this for posting?')
  assert.deepEqual(social.ids, [members['Social Media Manager']])
  assert.deepEqual((await send('Make it shorter')).ids, social.ids)
  assert.deepEqual((await send('Can you elaborate?', { replyTo: clips.replies[0].id })).ids, clips.ids)
  assert.deepEqual((await send('@Content Editor 3 please review', { replyTo: clips.replies[0].id })).ids,
    [members['Content Editor 3']])
})

test('group assignments reach exactly the named subset and stale retries never broaden it', async t => {
  const { send, botIds, app } = await setup(t)
  const request = 'Content editor 1, can you clip it? Content editor 2, edit the full video. Content editor 3, help 1 and 2.'
  const { ids, calls } = await send(request, { expectedBotIds: botIds.slice(1) })
  assert.deepEqual(ids, botIds.slice(1))
  assert.ok(calls.every(c => c.prompt.includes('Only take actions specifically assigned') || c.prompt.includes('Handle any shared action requested once')))
  assert.deepEqual((await send('@Content Editor 2 can you clip this? Content Editor 3 could help.')).ids, [botIds[2]])
  const before = await app.snapshot()
  await assert.rejects(send('@everyone hi', { expectedBotIds: botIds.slice(1) }), /recipients changed/)
  await assert.rejects(send('@Outside check this'), /not in this group/)
  assert.equal((await app.snapshot()).runs.length, before.runs.length)
  assert.deepEqual((await send('@everyone hello')).ids, botIds)
})
