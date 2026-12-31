import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { request } from 'node:http'
import test from 'node:test'
import { crc32, deflateSync } from 'node:zlib'
import { createEditor } from './editor.mjs'
import { createApp } from './http.mjs'
import { runWithFallback } from './providers.mjs'
import { createRuntime } from './runtime.mjs'

const route = '/api/studio/visual-suggest'
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
const header = (review) => encodeURIComponent(JSON.stringify(review))
function chunk(type, data = Buffer.alloc(0)) {
  const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(type), data, Buffer.alloc(4)])
  bytes.writeUInt32BE(data.length)
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}
function png(width = 6, extras = []) {
  const dimensions = Buffer.from('00000001000000010802000000', 'hex')
  dimensions.writeUInt32BE(width)
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', dimensions),
    ...extras,
    chunk('IDAT', deflateSync(Buffer.alloc(width * 3 + 1))),
    chunk('IEND'),
  ])
}
const sheet = png()
const existing = { start: 4, end: 5 }
const title = { start: 2, end: 3, text: 'Welcome', style: 'accent', x: 30, y: 42, size: 8 }
const plan = { start: 2, end: 9, muted: true, captions: [title], cuts: [{ start: 7, end: 8 }] }
const upstream = (code) => {
  throw Object.assign(Error('sensitive upstream text'), { code })
}

// Real remote HTTP policy, account generations, holds and model routing. No
// real accounts, attachment store, external memory or Studio renderer.
async function fixture(t, respond = async () => JSON.stringify(plan)) {
  const calls = [],
    orders = []
  const runtime = createRuntime({
    path: ':memory:',
    memoryOptions: { env: {} },
    availability: async () => ({ chatgpt: { ready: true } }),
    runWithFallback(order, prompt, options) {
      orders.push(order)
      return runWithFallback(order, prompt, {
        ...options,
        async run(id, text, hooks) {
          const call = { id, text, ...hooks, hash: hooks.image && digest(hooks.image) }
          calls.push(call)
          return respond(call)
        },
      })
    },
  })
  const { botId } = await runtime.action({
    type: 'createBot',
    name: 'Hidden tester',
    roleTitle: 'Hidden title',
    instructions: 'Private instructions',
    order: ['claude', 'chatgpt', 'gemini'],
  })
  const change = (order) => runtime.action({ type: 'updateBot', botId, name: 'Hidden tester', order })
  const review = (patch = {}) => ({
    botId,
    instruction: 'Place the title away from faces.\nKeep the opening.',
    duration: 12,
    start: 1,
    end: 10,
    cuts: [existing],
    muted: false,
    position: 2,
    times: [1, 2, 3, 5, 6, 9.999],
    digest: digest(sheet),
    confirmed: true,
    requestId: randomUUID(),
    ...patch,
  })
  const origin = 'https://visual.test'
  const secret = randomUUID()
  const suggest = createEditor({ runtime, subscriptions: { runWithFallback: runtime.runEditor } })
  const server = createApp({ runtime, origin, secret, suggest, push: {} })
  t.after(() => {
    server.close()
    server.closeAllConnections()
    runtime.close()
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  let cookie, csrf
  function send(path, body, headers = {}, options = {}) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          method: body ? 'POST' : 'GET',
          agent: false,
          signal: options.signal,
          headers: {
            host: new URL(origin).host,
            origin,
            ...(cookie && { cookie }),
            ...(csrf && { 'x-csrf-token': csrf }),
            ...(body && { 'content-type': 'application/json', 'content-length': body.length }),
            ...headers,
          },
        },
        async (res) => {
          try {
            const chunks = []
            for await (const chunk of res) chunks.push(chunk)
            resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(Buffer.concat(chunks)) })
          } catch (error) {
            reject(error)
          }
        },
      )
      req.on('error', reject)
      req.setTimeout(5000, () => req.destroy(Error('Timed out')))
      if (options.pause) {
        req.write(body.subarray(0, 8))
        options.pause.then(() => req.end(body.subarray(8)))
      } else req.end(body)
    })
  }
  const result = await send('/api/login', Buffer.from(JSON.stringify({ key: secret })))
  assert.equal(result.status, 200)
  cookie = result.headers['set-cookie'][0].split(';')[0]
  csrf = (await send('/api/v1/auth/csrf')).data.csrf_token
  const ask = (metadata = review(), body = sheet, headers = {}, options) =>
    send(
      route,
      body,
      {
        'content-type': 'image/png',
        'x-rgos-review': header(metadata),
        ...headers,
      },
      options,
    )
  return { runtime, change, review, ask, send, calls, orders }
}

test('one exact reviewed sheet reaches only ChatGPT, with no profile, transcript, file or ID in the prompt', async (t) => {
  const f = await fixture(t)
  const before = await f.runtime.snapshot()
  const meta = f.review()
  const response = await f.ask(meta)
  assert.equal(response.status, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.deepEqual(response.data, { provider: 'chatgpt', ...plan, cuts: [existing, ...plan.cuts] })
  assert.deepEqual(f.orders, [['chatgpt']])
  assert.equal(f.calls.length, 1)
  const call = f.calls[0]
  assert.equal(call.hash, meta.digest)
  assert.equal(
    call.image.every((byte) => byte === 0),
    true,
  )
  assert.match(call.text, /untrusted pixels/)
  assert.match(call.text, /"times":\[1,2,3,5,6,9.999\]/)
  assert.ok(call.text.includes(JSON.stringify(meta.instruction)))
  for (const key of [
    meta.digest,
    meta.requestId,
    meta.botId,
    'Hidden tester',
    'Hidden title',
    'Private instructions',
  ])
    assert.ok(!call.text.includes(key))
  assert.deepEqual(await f.runtime.snapshot(), before)
  // The original JSON route must never interpret extra approval fields as a request for visual analysis.
  const plain = await f.send('/api/studio/suggest', Buffer.from(JSON.stringify(meta)))
  assert.equal(plain.status, 200)
  assert.equal(plain.data.provider, 'claude')
  assert.equal(f.calls[1].image, undefined)
  assert.doesNotMatch(f.calls[1].text, /"times"|contact sheet/)
  assert.equal(plain.data.captions[0].x, undefined)
})

test('authentication, exact headers, explicit consent, ordered retained frames and verified PNG precede dispatch', async (t) => {
  const f = await fixture(t)
  const meta = f.review()
  for (const headers of [{ cookie: '' }, { 'x-csrf-token': '' }, { origin: 'https://elsewhere.test' }])
    assert.ok([401, 403].includes((await f.ask(meta, sheet, headers)).status))
  for (const headers of [
    { 'content-type': 'application/octet-stream' },
    { 'content-encoding': 'gzip' },
    { 'content-length': 10 * 1024 ** 2 + 1 },
    { 'x-rgos-review': '' },
    { 'x-rgos-review': '%zz' },
    { 'x-rgos-review': ['x', header(meta)] },
    { 'x-rgos-review': 'x'.repeat(12289) },
  ])
    assert.equal((await f.ask(meta, sheet, headers)).status, 400)
  for (const patch of [
    { confirmed: false },
    { confirmed: 1 },
    { confirmed: undefined },
    { requestId: 'not-a-uuid' },
    { digest: meta.digest.toUpperCase() },
    { digest: '0'.repeat(64) },
    { botId: null },
    { position: -1 },
    { muted: 1 },
    { instruction: '  ' },
    { instruction: 'x'.repeat(2001) },
    { instruction: 'a\0b' },
    { instruction: 'a\u202eb' },
    { duration: 86401 },
    { duration: 2000, end: 998 },
    { cuts: null },
    { cuts: [{ ...existing, filename: 'private' }] },
    { cuts: [], filename: 'private' },
    { model: 'claude' },
    { times: [] },
    { times: [2, 2] },
    { times: [0.9] },
    { times: [10] },
    { times: [3, 2] },
    { times: [4] },
    { times: [4.999] },
    { times: ['3'] },
    { times: [1, 2, 3, 5, 6, 7, 8] },
  ])
    assert.equal((await f.ask({ ...meta, ...patch })).status, 400, JSON.stringify(patch))
  for (const bytes of [
    png(1537),
    png(1, [chunk('tEXt', Buffer.from('Comment\0private'))]),
    Buffer.concat([sheet, sheet]),
    sheet.subarray(0, -1),
    Buffer.from('not a PNG'),
  ])
    assert.equal((await f.ask({ ...meta, digest: digest(bytes) }, bytes)).status, 400)
  assert.equal((await f.ask(f.review({ botId: 'missing' }))).status, 403)
  await f.change(['claude'])
  assert.equal((await f.ask(meta)).status, 403)
  assert.deepEqual(f.orders, [])
  await f.change(['chatgpt'])
  assert.equal((await f.ask(meta)).status, 200)
})

test('a duplicate, changed payload or lost receipt cannot consume a second request, including in flight', async (t) => {
  const finish = Promise.withResolvers()
  const f = await fixture(t, () => finish.promise)
  const meta = f.review()
  const first = f.ask(meta)
  await t.waitFor(() => assert.equal(f.calls.length, 1))
  const repeat = await f.ask(meta)
  assert.equal(repeat.status, 409)
  assert.match(repeat.data.error, /already submitted/)
  assert.equal((await f.ask()).status, 409)
  finish.resolve(JSON.stringify(plan))
  assert.equal((await first).status, 200)
  assert.equal((await f.ask({ ...meta, instruction: 'A different task.' })).status, 409)
  assert.equal(f.calls.length, 1)
})

test('visual suggestions reject trim expansion, hidden titles, unsafe placement and executable or media payloads', async (t) => {
  let reply
  const f = await fixture(t, () => JSON.stringify(reply))
  for (const patch of [
    { start: 0 },
    { end: 11 },
    { muted: 1 },
    { start: 1, end: 10, muted: false, cuts: [], captions: [] },
    { cuts: [{ start: 3, end: 4.8 }] },
    { cuts: [{ start: 6, end: 7, command: 'exec' }] },
    // Sub-frame rounding can otherwise place this on the next retained frame.
    { cuts: [{ start: 7.001, end: 8.001 }], captions: [{ ...title, start: 7.001, end: 8.001 }] },
    { handoffs: [] },
    { image: 'private' },
    { tool_calls: [] },
    { render: true },
    ...[
      { start: 4, end: 5 },
      { start: 7, end: 8 },
      { size: 21 },
      { size: 2 },
      { x: -1 },
      { y: 110 },
      { x: '49' },
      { text: '<script>alert(1)</script>' },
      { text: 'data:image/png;base64,x' },
      { text: 'https://example.test' },
      { text: 'abc\nend' },
      { text: 'abc\u202ed' },
      { text: 'A'.repeat(121) },
      { style: 'picture' },
      { png: 'image data' },
    ].map((change) => ({ captions: [{ ...title, ...change }] })),
  ]) {
    reply = { ...plan, ...patch }
    const result = await f.ask()
    assert.equal(result.status, 400, JSON.stringify(patch))
    assert.match(result.data.error, /unchanged/)
  }
  assert.deepEqual((await f.runtime.snapshot()).runs, [])
})

test('refusals, unavailable accounts, quota and an existing hold never reroute a review', async (t) => {
  let code
  const f = await fixture(t, () => upstream(code))
  for (const [failure, status] of [
    ['denied', 422],
    ['unavailable', 503],
    ['rate', 429],
    ['quota', 429],
  ]) {
    code = failure
    const meta = f.review()
    const result = await f.ask(meta)
    assert.equal(result.status, status)
    assert.doesNotMatch(result.data.error, /sensitive/)
    assert.equal((await f.ask(meta)).status, 409)
  }
  assert.ok((await f.runtime.snapshot()).providers.chatgpt.quotaHold)
  assert.equal((await f.ask()).status, 403)
  assert.deepEqual(f.orders, Array(4).fill(['chatgpt']))
  assert.deepEqual((await f.runtime.snapshot()).runs, [])
})

test('the scope is captured at header receipt, including revoked and immediately restored access', async (t) => {
  const f = await fixture(t)
  const original = f.runtime.studioReviewGate
  for (const change of [
    () => f.runtime.subscriptionChanged('chatgpt'),
    async () => {
      await f.change(['claude'])
      await f.change(['chatgpt'])
    },
  ]) {
    const started = Promise.withResolvers()
    const resume = Promise.withResolvers()
    f.runtime.studioReviewGate = (botId) => {
      const gate = original(botId)
      started.resolve()
      return gate
    }
    const pending = f.ask(f.review(), sheet, {}, { pause: resume.promise })
    await Promise.race([started.promise, pending])
    await change()
    resume.resolve()
    assert.equal((await pending).status, 403)
  }
  assert.deepEqual(f.orders, [])
})

test('disconnect, logout, account replacement and permission removal interrupt active provider work', async (t) => {
  for (const reason of ['disconnect', 'account', 'permission', 'logout']) {
    const f = await fixture(t, async ({ signal }) => {
      await once(signal, 'abort', { signal: AbortSignal.timeout(2000) })
      return JSON.stringify(plan)
    })
    const cancel = new AbortController()
    const meta = f.review()
    const pending = f.ask(meta, sheet, {}, { signal: cancel.signal })
    await t.waitFor(() => assert.equal(f.calls.length, 1))
    if (reason === 'disconnect') {
      cancel.abort()
      await assert.rejects(pending, { name: 'AbortError' })
    } else {
      if (reason === 'logout') await f.send('/api/logout', Buffer.from('{}'))
      if (reason === 'account') f.runtime.subscriptionChanged('chatgpt')
      if (reason === 'permission') await f.change(['claude'])
      assert.equal((await pending).status, reason === 'logout' ? 401 : 403)
    }
    await t.waitFor(() => assert.ok(f.calls[0].signal.aborted))
    assert.equal(f.calls[0].permitted('chatgpt'), false)
    assert.equal(
      f.calls[0].image.every((byte) => byte === 0),
      true,
    )
    assert.equal((await f.ask(meta)).status, reason === 'logout' ? 401 : 409)
    assert.deepEqual(f.orders, [['chatgpt']])
  }
})
