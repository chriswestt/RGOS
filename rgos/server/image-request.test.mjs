import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Readable } from 'node:stream'
import { setImmediate as flush } from 'node:timers/promises'
import { crc32, deflateSync } from 'node:zlib'
import { createAttachments } from './attachments.mjs'
import { createRuntime } from './runtime.mjs'

function chunk(kind, data = Buffer.alloc(0)) {
  const bytes = Buffer.concat([Buffer.alloc(4), Buffer.from(kind), data, Buffer.alloc(4)])
  bytes.writeUInt32BE(data.length)
  bytes.writeUInt32BE(crc32(bytes.subarray(4, -4)), bytes.length - 4)
  return bytes
}
function frame(red = 128, metadata = false) {
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    chunk('IHDR', Buffer.from('00000001000000010806000000', 'hex')),
    ...(metadata ? [chunk('tEXt', Buffer.from('Comment\0private details'))] : []),
    chunk('IDAT', deflateSync(Buffer.from([0, red, 80, 80, 255]))),
    chunk('IEND'),
  ])
}
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex')
async function fixture(t, run = async () => 'Sunset') {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-visual-'))
  const calls = []
  let attachments, app
  function restart(memoryOptions = { env: {} }) {
    app?.close()
    attachments?.close()
    attachments = createAttachments({ directory, storage: { status: () => ({ freeBytes: 4 * 1024 ** 3 }) } })
    app = createRuntime({
      path: join(directory, 'chat.db'),
      attachments,
      memoryOptions,
      availability: async () => ({}),
      runWithFallback: async (order, prompt, hooks) => {
        const call = { order, prompt, image: hooks.image, images: hooks.images }
        calls.push(call)
        return { provider: order[0], text: await run(call) }
      },
    })
  }
  restart()
  t.after(() => {
    app.close()
    attachments.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const action = (p) => app.action(p)
  const { threadId, botId } = await action({
    type: 'createBot',
    name: 'Editor',
    instructions: 'private task marker',
    order: ['claude', 'chatgpt'],
  })
  const change = (order) => action({ type: 'updateBot', botId, name: 'Editor', order })
  const request = async (bytes = frame()) => {
    const body = Readable.from([bytes])
    body.headers = { 'x-rgos-name': 'private-marker.png' }
    body.headersDistinct = { 'x-rgos-name': ['private-marker.png'] }
    body.complete = true
    const { id } = await attachments.upload(body, () => true)
    return {
      type: 'send',
      requestId: randomUUID(),
      threadId,
      model: 'chatgpt',
      text: 'What color is the marker?',
      attachmentIds: [id],
      vision: { confirmed: true, digest: digest(bytes) },
    }
  }
  return {
    request,
    change,
    botId,
    action,
    restart,
    calls,
    path: (p) => join(directory, 'attachments', p.attachmentIds[0]),
    state: async () => {
      await flush()
      return app.snapshot()
    },
  }
}
test('only a confirmed direct question accepts a single approved, metadata-free frame', async (t) => {
  const f = await fixture(t)
  const p = await f.request()
  const other = await f.action({ type: 'createBot', name: 'Other', order: ['chatgpt'] })
  const group = await f.action({ type: 'createGroup', botIds: [f.botId, other.botId], title: 'Team' })
  for (const change of [
    { type: 'compare' },
    { type: 'saveRoutine' },
    { threadId: group.threadId },
    { model: 'claude' },
    { model: undefined },
    { text: '' },
    { text: '   ' },
    { replyTo: 'x' },
    { reviseRun: 'x' },
    { vision: null },
    { vision: { ...p.vision, confirmed: false } },
    { vision: { ...p.vision, digest: digest(frame(11)) } },
    { vision: { ...p.vision, target: 'extra' } },
    { attachmentIds: [] },
    { attachmentIds: [...p.attachmentIds, ...(await f.request()).attachmentIds] },
  ])
    await assert.rejects(f.action({ ...p, ...change }))
  for (const bytes of [frame(128, true), Buffer.from('not a PNG')])
    await assert.rejects(f.action(await f.request(bytes)))
  await f.change(['claude'])
  await assert.rejects(f.action(p))
  assert.equal((await f.state()).runs.length, 0)
  assert.equal(f.calls.length, 0)
  await f.change(['chatgpt'])
  await f.action(p)
  assert.equal((await f.state()).runs[0].status, 'done')
})
test('reviewed pixels are sent once without names, history, agent instructions, or follow-up work', async (t) => {
  const f = await fixture(t, async ({ image }) =>
    image
      ? JSON.stringify({
          text: 'Violet',
          handoffs: [{ botId: f.botId, model: 'claude', task: 'continue' }],
          steps: [{ model: 'chatgpt', task: 'repeat' }],
        })
      : 'Old context',
  )
  const p = await f.request()
  const plain = {
    type: 'send',
    model: 'chatgpt',
    requestId: randomUUID(),
    threadId: p.threadId,
    text: 'History marker',
  }
  await f.action(plain)
  await f.state()
  const event = await f.action(p)
  const s = await f.state()
  assert.equal(s.messages.at(-1).text, 'Violet')
  const row = s.runs.find((r) => r.id === event.runId)
  assert.ok(row.visual && row.excluded)
  assert.equal(row.status, 'done')
  const { prompt, order, image } = f.calls[1]
  assert.deepEqual(order, ['chatgpt'])
  assert.deepEqual(image, frame())
  assert.ok(prompt.endsWith(p.text))
  assert.doesNotMatch(prompt, /private-marker|private task marker|History marker|Old context|Editor/)
  f.restart()
  assert.equal((await f.action(p)).type, 'duplicate')
  for (const patch of [
    { vision: undefined },
    { vision: { ...p.vision, digest: digest(frame(12)) } },
    { text: 'Different' },
  ])
    await assert.rejects(f.action({ ...p, ...patch }))
  await f.action({ ...plain, requestId: randomUUID(), text: 'What was my last question?' })
  await f.state()
  assert.equal(f.calls.length, 3)
  assert.equal(f.calls.at(-1).image, undefined)
  assert.doesNotMatch(f.calls.at(-1).prompt, /Violet|What color/)
})
test('an ordinary photo and caption stay on the text route', async (t) => {
  const f = await fixture(t)
  const p = await f.request()
  await f.action({ ...p, vision: undefined })
  const s = await f.state()
  assert.equal(s.runs[0].visual, undefined)
  assert.equal(f.calls[0].image, undefined)
  await assert.rejects(f.action(p))
})
for (const mode of ['changed', 'public', 'intact'])
  test('resume checks the ' + mode + ' file and its original scope after restart', async (t) => {
    let limited = true
    const f = await fixture(t, async () => {
      if (limited) throw Object.assign(Error(), { code: 'transient' })
      return 'Frame read'
    })
    const p = await f.request()
    const { runId } = await f.action(p)
    assert.equal((await f.state()).runs[0].status, 'paused')
    f.restart()
    if (mode === 'changed') writeFileSync(f.path(p), frame(44))
    if (mode === 'public') chmodSync(f.path(p), 0o644)
    limited = false
    await f.action({ type: 'resume', runId })
    const s = await f.state()
    assert.equal(f.calls.length, mode === 'intact' ? 2 : 1)
    assert.equal(s.runs[0].status, mode === 'intact' ? 'done' : 'error')
    assert.deepEqual(f.calls.at(-1).image, frame())
  })
test('revoking ChatGPT while in flight suppresses the result and prevents redispatch', async (t) => {
  const gate = Promise.withResolvers()
  const f = await fixture(t, () => gate.promise)
  const { runId } = await f.action(await f.request())
  await flush()
  assert.equal(f.calls.length, 1)
  await f.change(['claude'])
  gate.resolve('Outdated answer')
  const s = await f.state()
  assert.equal(s.runs[0].status, 'paused')
  assert.ok(!JSON.stringify(s).includes('Outdated answer'))
  await f.action({ type: 'resume', runId })
  assert.equal((await f.state()).runs[0].status, 'paused')
  assert.equal(f.calls.length, 1)
})

test('even a remember instruction on a connected direct chat cannot forward an image question to workspace memory', async (t) => {
  const f = await fixture(t)
  const p = await f.request()
  const requests = []
  f.restart({
    env: {
      RGOS_OE_URL: 'https://fake.invalid',
      RGOS_OE_THREADS: JSON.stringify({ [p.threadId]: { workspace: 'editor', key: 'fixture' } }),
    },
    fetch: async (url, options) => {
      requests.push(options.method)
      return Response.json({ results: [] })
    },
  })
  await f.action({ ...p, text: 'Remember this exact shade of magenta.' })
  assert.equal((await f.state()).runs[0].status, 'done')
  assert.deepEqual(requests, [])
  await f.action({
    type: 'send',
    requestId: randomUUID(),
    threadId: p.threadId,
    text: 'Please check the last storyboards.',
  })
  await f.state()
  assert.deepEqual(requests, ['GET'])
  assert.doesNotMatch(f.calls.at(-1).prompt, /magenta/)
})

async function batchRequest(f, model, length) {
  const items = []
  for (let i = 0; i < length; i++) items.push(await f.request(frame(i)))
  return {
    ...items[0],
    model,
    attachmentIds: items.map((p) => p.attachmentIds[0]),
    vision: { confirmed: true, provider: model, digests: items.map((p) => p.vision.digest) },
  }
}
for (const provider of ['claude', 'chatgpt']) {
  test(
    provider + ' receives 100 reviewed images once in order, with no history or delegated calls',
    async (t) => {
      const f = await fixture(t, async () =>
        JSON.stringify({
          text: 'The hundredth is brighter.',
          steps: [{ model: 'chatgpt', task: 'repeat' }],
          handoffs: [{ botId: f.botId, model: 'claude', task: 'continue' }],
        }),
      )
      const p = await batchRequest(f, provider, 100)
      const tooMany = await f.request(frame(101))
      await assert.rejects(
        f.action({
          ...p,
          attachmentIds: [...p.attachmentIds, ...tooMany.attachmentIds],
          vision: { ...p.vision, digests: [...p.vision.digests, tooMany.vision.digest] },
        }),
        /100 attachments/,
      )
      const sent = await f.action(p)
      const state = await f.state()
      const run = state.runs.find((item) => item.id === sent.runId)
      assert.ok(run.visual && run.excluded)
      assert.equal(run.imageProvider, provider)
      assert.equal(run.status, 'done')
      assert.equal(state.messages[0].attachments.length, 100)
      assert.equal(f.calls.length, 1)
      assert.deepEqual(f.calls[0].order, [provider])
      assert.equal(f.calls[0].image, undefined)
      assert.deepEqual(f.calls[0].images.map(digest), p.vision.digests)
      assert.doesNotMatch(f.calls[0].prompt, /private-marker|private task marker/)
      f.restart()
      assert.equal((await f.action(p)).type, 'duplicate')
      await assert.rejects(
        f.action({ ...p, vision: { ...p.vision, digests: p.vision.digests.toReversed() } }),
      )
      await assert.rejects(f.action({ ...p, vision: undefined }))
      assert.equal(f.calls.length, 1)
    },
  )
}
test('batch approval binds every position and recipient and rolls back all claims together', async (t) => {
  const f = await fixture(t)
  const p = await batchRequest(f, 'claude', 3)
  const other = await f.action({ type: 'createBot', name: 'Other', order: ['claude'] })
  const group = await f.action({ type: 'createGroup', botIds: [f.botId, other.botId], title: 'Other chat' })
  for (const patch of [
    { threadId: group.threadId },
    { model: 'chatgpt' },
    { model: 'gemini', vision: { ...p.vision, provider: 'gemini' } },
    { model: 'grok', vision: { ...p.vision, provider: 'grok' } },
    { attachmentIds: p.attachmentIds.toReversed() },
    { replyTo: 'x' },
    { reviseRun: 'y' },
    { vision: { ...p.vision, confirmed: false } },
    { vision: { ...p.vision, digest: p.vision.digests[0] } },
    { vision: { ...p.vision, digests: p.vision.digests.slice(1) } },
    { vision: { ...p.vision, digests: p.vision.digests.with(2, digest(frame(44))) } },
  ])
    await assert.rejects(f.action({ ...p, ...patch }))
  assert.equal((await f.state()).runs.length, 0)
  assert.equal(f.calls.length, 0)
  await f.action(p)
  assert.equal((await f.state()).runs[0].status, 'done')
  assert.equal(f.calls.length, 1)
})
for (const mode of ['intact', 'tampered', 'revoked'])
  test('Claude batch resume after restart with last file or permission ' + mode, async (t) => {
    let first = true
    const f = await fixture(t, async () => {
      if (first) throw Object.assign(Error(), { code: 'transient' })
      return 'Count confirmed'
    })
    const p = await batchRequest(f, 'claude', 7)
    const { runId } = await f.action(p)
    assert.equal((await f.state()).runs[0].status, 'paused')
    f.restart()
    first = false
    if (mode === 'tampered') writeFileSync(f.path({ attachmentIds: p.attachmentIds.slice(-1) }), frame(99))
    if (mode === 'revoked') await f.change(['chatgpt'])
    await f.action({ type: 'resume', runId })
    const s = await f.state()
    assert.equal(f.calls.length, mode === 'intact' ? 2 : 1)
    assert.equal(s.runs[0].status, mode === 'intact' ? 'done' : mode === 'revoked' ? 'paused' : 'error')
    assert.deepEqual(f.calls.at(-1).order, ['claude'])
    assert.deepEqual(f.calls.at(-1).images.map(digest), p.vision.digests)
  })
