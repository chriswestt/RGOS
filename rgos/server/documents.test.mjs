import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRuntime } from './runtime.mjs'
import { openStorage } from './storage.mjs'
import { createApp } from './http.mjs'

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-document-'))
  const prompts = []
  const boot = () =>
    createRuntime({
      path: join(directory, 'workspace.sqlite'),
      memoryOptions: { env: {} },
      availability: async () => ({ claude: { ready: true } }),
      runWithFallback: async ([provider], prompt) => {
        prompts.push(prompt)
        return { provider, text: 'A reply.' }
      },
    })
  let runtime = boot()
  const bot = (name) => runtime.action({ type: 'createBot', name, order: ['claude'] })
  t.after(() => {
    runtime.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const a = await bot('Studio'),
    b = await bot('Reviewer')
  const group = await runtime.action({ type: 'createGroup', botIds: [a.botId, b.botId], title: 'Review' })
  const threadId = a.threadId
  const act = (data) => runtime.documents({ threadId, ...data })
  const draft = {
    action: 'save',
    id: null,
    expected: 0,
    name: 'Research plan',
    text: '## Private mission 🧭\n\nFirst draft.\n',
    requestId: randomUUID(),
  }
  return {
    act,
    draft,
    directory,
    prompts,
    threadId,
    other: b.threadId,
    group: group.threadId,
    get runtime() {
      return runtime
    },
    restart() {
      runtime.close()
      runtime = boot()
    },
  }
}

test('explicit owner saves survive restart with exact versions, stale-write protection and replay receipts', async (t) => {
  const f = await fixture(t)
  const { act, draft } = f
  const { document: first } = act(draft)
  assert.equal(first.revision, 1)
  assert.equal(first.size, Buffer.byteLength(draft.text))
  assert.equal(first.text, undefined)
  const { id } = first
  const next = { ...draft, id, expected: 1, name: 'Shoot plan', text: 'Plan B', requestId: randomUUID() }
  const { document: second } = act(next)
  assert.equal(second.revision, 2)
  f.restart()
  assert.deepEqual({ ...act(draft).document }, { ...first })
  assert.deepEqual({ ...act(next).document }, { ...second })
  assert.throws(() => act({ ...next, text: 'stale change', requestId: randomUUID() }), { statusCode: 409 })
  assert.throws(() => act({ ...next, text: 'different content' }), { statusCode: 409 })
  assert.deepEqual(act({ action: 'history', id }).history, [second, first])
  assert.deepEqual(act({ action: 'list' }).documents, [second])
  const old = act({ action: 'read', id, revision: 1 })
  assert.equal(old.currentRevision, 2)
  assert.equal(old.document.text, draft.text)
  assert.equal(act({ action: 'read', id }).document.text, next.text)
  const restored = act({ ...draft, id, expected: 2, requestId: randomUUID() })
  assert.equal(restored.document.revision, 3)
  assert.equal(act({ action: 'read', id, revision: 2 }).document.name, next.name)
  assert.equal(act({ action: 'read', id }).document.text, draft.text)
  assert.equal(f.prompts.length, 0)
})

test('no document contents or names in chat sync, automatic recall, other direct chats or groups', async (t) => {
  const f = await fixture(t)
  const { act, draft } = f
  const { id } = act(draft).document
  for (const threadId of [f.other, f.group]) {
    assert.deepEqual(act({ threadId, action: 'list' }), { documents: [] })
    for (const p of [
      { action: 'read', id },
      { action: 'read', id, revision: 1 },
      { action: 'history', id },
      { ...draft, id, expected: 1, requestId: randomUUID() },
    ])
      assert.throws(() => act({ threadId, ...p }), { statusCode: 404 })
    assert.equal(act({ threadId, ...draft, requestId: randomUUID() }).document.revision, 1)
  }
  assert.throws(() => act({ action: 'list', threadId: randomUUID() }), { statusCode: 404 })
  const snapshot = await f.runtime.snapshot()
  assert.equal(snapshot.messages.length, 0)
  assert.doesNotMatch(JSON.stringify(snapshot), /Private mission|Research plan/)
  const run = await f.runtime.action({
    type: 'send',
    threadId: f.threadId,
    text: 'What is my project?',
    requestId: randomUUID(),
  })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(f.runtime.taskDetails(run.runId).status, 'done')
  assert.equal(f.prompts.length, 1)
  assert.doesNotMatch(f.prompts[0], /Private mission|Research plan/)
})

test('invalid or unversioned writes never save, 64,000 characters round-trip, capacity does not evict versions', async (t) => {
  const { act, draft } = await fixture(t)
  for (const patch of [
    { text: ' ' },
    { text: 'x'.repeat(64001) },
    { text: 'bad\0text' },
    { text: '\ud800' },
    { name: '' },
    { name: 'bad\nname' },
    { name: 'bad\u202esuffix' },
    { name: 'x'.repeat(81) },
    { expected: '0' },
    { id: randomUUID() },
    { requestId: 'bogus' },
    { action: 'delete' },
    { publish: true },
  ]) {
    assert.throws(() => act({ ...draft, ...patch }), { statusCode: 400 })
  }
  assert.deepEqual(act({ action: 'list' }), { documents: [] })
  const text = '🧭'.repeat(32000)
  const { id } = act({ ...draft, text }).document
  assert.equal(act({ action: 'read', id }).document.text, text)
  for (let expected = 1; expected < 100; expected++) act({ ...draft, id, expected, requestId: randomUUID() })
  assert.throws(() => act({ ...draft, id, expected: 100, requestId: randomUUID() }), /100 versions/)
  assert.equal(act({ action: 'history', id }).history.length, 100)
  assert.equal(act({ action: 'read', id, revision: 1 }).document.text, text)
  for (let i = 1; i < 200; i++) act({ ...draft, requestId: randomUUID() })
  assert.throws(() => act({ ...draft, requestId: randomUUID() }), /200 documents/)
  assert.equal(act({ action: 'list' }).documents.length, 200)
})

test('critical storage stops writes only and preserves saved data', async (t) => {
  const f = await fixture(t)
  const { id } = f.act(f.draft).document
  const store = openStorage({ directory: f.directory, statfs: () => ({ bavail: 0, bsize: 4096 }) })
  t.after(() => store.close())
  const host = store.protect(f.runtime)
  assert.throws(
    () => host.documents({ ...f.draft, id, threadId: f.threadId, expected: 1, requestId: randomUUID() }),
    { code: 'low_storage' },
  )
  assert.equal(host.documents({ action: 'read', threadId: f.threadId, id }).document.text, f.draft.text)
})

test('HTTP requires a signed-in owner and matching CSRF, rejects expired sessions and oversized payloads', async (t) => {
  const f = await fixture(t)
  const host = 'rgos.test',
    origin = 'https://' + host,
    secret = 'isolated-test-owner-secret-0123456789'
  const server = createApp({
    origin,
    secret,
    runtime: f.runtime,
    subscribe: () => () => {},
    push: { publicKey: null },
    dist: f.directory,
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.closeAllConnections()
    server.close()
  })
  const send = (body, headers = {}, path = '/api/documents') =>
    new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port: server.address().port,
          path,
          agent: false,
          method: body ? 'POST' : 'GET',
          headers: { host, origin, 'Content-Type': 'application/json', ...headers },
        },
        async (res) => {
          const chunks = []
          for await (const chunk of res) chunks.push(chunk)
          resolve({ status: res.statusCode, headers: res.headers, data: JSON.parse(Buffer.concat(chunks)) })
        },
      )
      req.on('error', reject)
      req.end(JSON.stringify(body))
    })
  const payload = { threadId: f.threadId, ...f.draft }
  assert.equal((await send(payload)).status, 401)
  const login = await send({ key: secret }, {}, '/api/login')
  const cookie = login.headers['set-cookie'][0].split(';')[0]
  const csrf = (await send(undefined, { cookie }, '/api/state')).data.csrf
  const headers = { cookie, 'x-csrf-token': csrf }
  assert.equal((await send(payload, { cookie })).status, 403)
  assert.equal((await send(payload, { ...headers, origin: 'https://other.test' })).status, 403)
  assert.equal((await send({ ...payload, text: 'a'.repeat(530000) }, headers)).status, 400)
  const response = await send(payload, headers)
  assert.equal(response.status, 200)
  const { id } = response.data.document
  const read = { action: 'read', id, threadId: f.threadId }
  assert.equal((await send(read, { cookie })).status, 403)
  const saved = await send(read, headers)
  assert.equal(saved.headers['cache-control'], 'no-store')
  assert.equal(saved.data.document.text, payload.text)
  assert.equal((await send({ ...payload, id, expected: 1, requestId: randomUUID() }, headers)).status, 200)
  assert.equal((await send({ ...payload, id, expected: 1, requestId: randomUUID() }, headers)).status, 409)
  assert.equal((await send({}, headers, '/api/logout')).status, 200)
  assert.equal((await send(read, headers)).status, 401)
})
