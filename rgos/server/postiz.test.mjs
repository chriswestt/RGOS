import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { hostContext } from './computer.mjs'
import { createPostiz } from './postiz.mjs'
import { createRuntime } from './runtime.mjs'

const channels = [
  { id: 'ig', name: 'Chris', profile: 'chris', identifier: 'instagram' },
  { id: 'x1', name: 'Chris X', profile: 'chrisx', identifier: 'x' },
  { id: 'off', name: 'Old', profile: 'old', identifier: 'x', disabled: true },
]
const soon = () => new Date(Date.now() + 3600000).toISOString()

async function rig(t, { reply, create = async () => Response.json([{ postId: 'p9' }]), url } = {}) {
  const calls = []
  const secrets = {
    POSTIZ_API_KEY: { id: 'k', revision: 1, value: 'postiz-key-value' },
    ...(url && { POSTIZ_API_URL: { id: 'u', revision: 1, value: url } }),
  }
  const postiz = createPostiz({
    vault: { secret: (name) => secrets[name] },
    fetcher: async (address, init) => {
      const { pathname, origin } = new URL(address)
      calls.push({ origin, path: pathname, method: init.method, body: init.body && JSON.parse(init.body) })
      assert.equal(init.headers.Authorization, 'postiz-key-value')
      assert.equal(init.redirect, 'error')
      if (pathname.endsWith('/integrations')) return Response.json(channels)
      if (init.method === 'POST' && pathname.endsWith('/upload-from-url'))
        return Response.json({ id: 'm1', path: 'https://files.example/m1.mp4' })
      if (init.method === 'POST') return create()
      if (init.method === 'DELETE') return Response.json({})
      return Response.json({
        posts: [
          { id: 'q1', state: 'QUEUE', publishDate: soon(), content: '<p>Queued</p>', integration: { id: 'x1' } },
          { id: 'live', state: 'PUBLISHED', publishDate: soon(), content: 'Live', integration: { id: 'x1' } },
        ],
      })
    },
  })
  const prompts = []
  const app = createRuntime({
    path: ':memory:',
    memoryOptions: { env: {} },
    availability: async () => ({}),
    postiz,
    runWithFallback: async ([provider], prompt) => (prompts.push(prompt), { provider, text: JSON.stringify(reply()) }),
  })
  t.after(() => app.close())
  const bot = await app.action({ type: 'createBot', name: 'Social', order: ['claude'] })
  const find = async (runId) => (await app.snapshot()).messages.findLast((m) => m.runId === runId && m.botId)
  const send = async (text) => {
    const { runId } = await app.action({ type: 'send', threadId: bot.threadId, text, requestId: randomUUID() })
    for (;;) {
      const m = await find(runId)
      if (m && m.status !== 'working') return m
      await wait(5)
    }
  }
  const until = async (runId, status) => {
    for (let i = 0; i < 400; i++) {
      const m = await find(runId)
      if (m.postiz?.status === status) return m.postiz
      await wait(5)
    }
    assert.fail('Never ' + status)
  }
  const writes = () => calls.filter((c) => c.method !== 'GET')
  return { app, send, until, calls, writes, prompts, postiz }
}

test('a bot sees the live queue, and only the owner’s approval posts, once', async (t) => {
  const at = soon()
  const app = await rig(t, {
    url: 'https://postiz.example.com/api',
    reply: () => ({
      text: 'Ready for you.',
      postiz: [
        { action: 'schedule', channel: 'x1', at, text: 'Hello' },
        { action: 'now', channel: 'ig', text: 'Clip', mediaUrls: ['https://cdn.example/a.mp4'], settings: { is_trial_reel: true } },
        { action: 'delete', post: 'q1' },
      ],
    }),
  })
  const m = await app.send('Schedule these posts')
  assert.match(app.prompts[0], /connected to the owner’s Postiz/)
  assert.match(app.prompts[0], /"text":"Queued"/)
  assert.match(app.prompts[0], /Posts from the last 90 and next 90 days/)
  assert.match(app.prompts[0], /never as done/)
  assert.match(app.prompts[0], /If the account or time is unclear, pick the obvious one and say which\./)
  assert.ok(!app.prompts[0].includes('postiz-key-value'))
  assert.equal(m.postiz.status, 'ready')
  assert.deepEqual(m.postiz.items.map((i) => [i.action, i.account]), [['schedule', 'chrisx'], ['now', 'chris'], ['delete', 'chrisx']])
  assert.equal(app.writes().length, 0, 'nothing is sent before approval')
  await app.app.action({ type: 'approvePostiz', messageId: m.id })
  await assert.rejects(app.app.action({ type: 'approvePostiz', messageId: m.id }), /already handled/)
  const done = await app.until(m.runId, 'done')
  assert.deepEqual(done.items.map((i) => i.result), ['done', 'done', 'done'])
  assert.ok(app.calls.every((c) => c.origin === 'https://postiz.example.com' && c.path.startsWith('/api/public/v1/')))
  const [first, upload, second, removed] = app.writes()
  assert.deepEqual([first.body.type, first.body.date, first.body.posts[0].value[0].content], ['schedule', at, 'Hello'])
  assert.equal(upload.path, '/api/public/v1/upload-from-url')
  assert.deepEqual(second.body.posts[0].settings, { __type: 'instagram', post_type: 'post', is_trial_reel: true })
  assert.deepEqual(second.body.posts[0].value[0].image, [{ id: 'm1', path: 'https://files.example/m1.mp4' }])
  assert.equal(removed.path, '/api/public/v1/posts/q1')
})

test('full captions for deletion reviews stay out of the cached overview', async () => {
  const content = 'First line\n' + 'x'.repeat(2100) + '\nLast line'
  const postiz = createPostiz({
    vault: { secret: (name) => name === 'POSTIZ_API_KEY' && { value: 'key' } },
    fetcher: async (url) => Response.json(url.endsWith('/integrations') ? [] : [{ id: 'q1', content }]),
  })
  const full = await postiz.overview(undefined, true, true)
  assert.equal(postiz.plan([{ action: 'delete', post: 'q1' }], full, [])[0].text, content)
  assert.equal((await postiz.overview()).posts[0].text.length, 2000)
})

test('the overview covers 90 days each way and keeps the posts closest to now', async () => {
  const today = Date.parse('2026-06-15T00:00:00Z')
  const day = 86400000
  const post = (id, days) => ({ id, publishDate: new Date(today + days * day).toISOString() })
  const old = Array.from({ length: 90 }, (_, i) => post('old' + i, -89 + i * 0.5))
  let query
  const postiz = createPostiz({
    vault: { secret: (name) => name === 'POSTIZ_API_KEY' && { value: 'key' } },
    now: () => today,
    fetcher: async (address) => {
      const url = new URL(address)
      if (url.pathname.endsWith('/integrations')) return Response.json([])
      query = url.searchParams
      return Response.json([...old, post('next', 60)])
    },
  })
  const { posts } = await postiz.overview()
  assert.equal(query.get('startDate'), new Date(today - 90 * day).toISOString())
  assert.equal(query.get('endDate'), new Date(today + 90 * day).toISOString())
  assert.equal(posts.length, 80)
  assert.equal(posts.at(-1).id, 'next')
  assert.ok(!posts.some((p) => p.id === 'old0'))
})

test('Stop during a file or URL upload prevents the post even if the upload completes', async () => {
  for (const stopAt of ['/upload', '/upload-from-url']) {
    const stop = new AbortController()
    const calls = []
    const postiz = createPostiz({
      vault: { secret: (name) => name === 'POSTIZ_API_KEY' && { value: 'key' } },
      fetcher: async (url, { signal }) => {
        calls.push({ url, signal })
        if (url.endsWith(stopAt)) stop.abort()
        return Response.json({ id: 'm1', path: 'media' })
      },
    })
    const item = { action: 'now', service: 'x', files: [{ id: 'f' }], mediaUrls: ['https://example.com/a'] }
    const open = () => ({ path: import.meta.filename, name: 'test.txt', type: 'text/plain' })
    assert.deepEqual(await postiz.run(item, open, stop.signal), { state: 'not sent' })
    assert.deepEqual(await postiz.run({ action: 'delete', post: 'q1' }, open, stop.signal), { state: 'not sent' })
    assert.equal(calls.length, stopAt === '/upload' ? 1 : 2)
    assert.ok(calls.every(({ signal }) => signal.aborted))
  }
})

test('Stop after a post or delete request starts leaves the outcome unknown', async () => {
  for (const action of ['now', 'delete']) {
    const stop = new AbortController()
    const postiz = createPostiz({
      vault: { secret: (name) => name === 'POSTIZ_API_KEY' && { value: 'key' } },
      fetcher: async (url, { signal }) => {
        stop.abort()
        signal.throwIfAborted()
        return Response.json({})
      },
    })
    const item = { action, post: 'p1', service: 'x', files: [], mediaUrls: [] }
    assert.equal((await postiz.run(item, undefined, stop.signal)).state, 'unknown')
    assert.ok(stop.signal.aborted)
  }
})

test('incomplete or unsafe requests never become an approval', async (t) => {
  let item
  const app = await rig(t, { reply: () => ({ text: 'Here', postiz: [item] }) })
  for (item of [
    { action: 'schedule', channel: 'nope', at: soon(), text: 'x' },
    { action: 'schedule', channel: 'off', at: soon(), text: 'x' },
    { action: 'schedule', channel: 'x1', at: '2020-01-01T00:00:00Z', text: 'x' },
    { action: 'schedule', channel: 'x1', text: 'x' },
    { action: 'now', channel: 'ig', text: 'No media' },
    { action: 'now', channel: 'x1', text: 'x', files: [1] },
    { action: 'now', channel: 'x1', text: 'x', mediaUrls: ['http://insecure.example/a.png'] },
    { action: 'delete', post: 'live' },
    { action: 'delete', post: 'unknown' },
    { action: 'publish', channel: 'x1', text: 'x' },
  ]) {
    const m = await app.send('Post this')
    assert.equal(m.postiz, undefined, JSON.stringify(item))
    assert.match(m.text, /couldn’t prepare that for Postiz/)
  }
  assert.equal(app.writes().length, 0)
})

test('an unanswered post is never repeated, a refusal is explained and dismiss sends nothing', async (t) => {
  const reply = () => ({ text: 'Ready', postiz: [{ action: 'now', channel: 'x1', text: 'Hi' }] })
  const lost = await rig(t, { reply, create: async () => { throw Error('socket') } })
  let m = await lost.send('Post it')
  await lost.app.action({ type: 'approvePostiz', messageId: m.id })
  let done = await lost.until(m.runId, 'done')
  assert.equal(done.items[0].result, 'unknown')
  assert.equal(lost.writes().length, 1)
  const refused = await rig(t, { reply, create: async () => Response.json({ msg: 'Channel needs reconnecting' }, { status: 400 }) })
  m = await refused.send('Post it')
  await refused.app.action({ type: 'approvePostiz', messageId: m.id })
  done = await refused.until(m.runId, 'done')
  assert.deepEqual([done.items[0].result, done.items[0].note], ['failed', 'Channel needs reconnecting'])
  m = await refused.send('Post it')
  await refused.app.action({ type: 'dismissPostiz', messageId: m.id })
  await assert.rejects(refused.app.action({ type: 'approvePostiz', messageId: m.id }), /already handled/)
  assert.equal(refused.writes().length, 1)
})

test('the key only goes to a secure saved address, and unrelated chats stay out of Postiz', async (t) => {
  for (const url of ['http://postiz.example.com', 'https://user:pw@postiz.example.com', 'https://localhost/api', 'nonsense'])
    assert.equal((await rig(t, { url, reply: () => ({ text: 'x' }) })).postiz.connected(), false, url)
  const app = await rig(t, { reply: () => ({ text: 'x' }) })
  await app.send('What is the capital of France?')
  assert.equal(app.calls.length, 0)
})

test('bots report the real server when asked in plain words', () => {
  const read = () => ({ host: 'Hetzner', name: 'RGOS1', os: 'Linux', cores: 2, uptime: 7200, memory: 4 * 2 ** 30, available: 2 ** 31, disk: 40 * 2 ** 30, free: 2 ** 34 })
  const about = hostContext(read)
  for (const task of ['How is our server doing?', 'Check Hetzner', 'Is RGOS1 up?', 'What’s the server status'])
    assert.match(about({ task }), /"memoryGB":\{"total":4,"available":2\}.*"free":16/, task)
  assert.match(about({ task: 'Check Hetzner' }), /This is the live reading of the server\. Report it directly\./)
  assert.equal(about({ task: 'Write a tweet' }), undefined)
  assert.equal(about({ task: 'Check Hetzner', webhook: {} }), undefined)
})
