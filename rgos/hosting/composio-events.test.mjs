import test from 'node:test'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, writeFileSync, rmSync, chmodSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate } from 'node:timers/promises'
import { createApp } from '../server/http.mjs'
import { createRuntime } from '../server/runtime.mjs'
import { readEventSetup, composioListener, composioRoute } from './composio-events.mjs'

const metadata = {
  trigger_id: 'ti_sample',
  connected_account_id: 'ca_sample',
  user_id: 'sample-person',
  trigger_slug: 'GITHUB_COMMIT_EVENT',
}
function config(id = randomUUID(), key = 'rgwh_' + 'x'.repeat(43), workerPort = 4317) {
  return {
    signingSecret: randomUUID(),
    owner: metadata.user_id,
    listenPort: workerPort === 4326 ? 4327 : 4326,
    workerPort,
    routes: [
      {
        triggerId: metadata.trigger_id,
        accountId: metadata.connected_account_id,
        event: metadata.trigger_slug,
        fields: ['message', 'author.name', 'count', 'archived'],
        url: 'http://127.0.0.1:' + workerPort + '/api/hooks/' + id,
        key,
      },
    ],
  }
}
const envelope = () => ({
  id: 'msg_' + randomUUID(),
  type: 'composio.trigger.message',
  timestamp: new Date().toISOString(),
  metadata: { ...metadata },
  data: {
    message: 'Start the show.',
    author: { name: 'Alex', email: 'hidden@example.test' },
    count: 0,
    archived: false,
    unselected: 'Never forward',
  },
})
async function listen(t, server) {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  return server.address().port
}
function emit(url, secret, body) {
  const id = 'delivery-' + randomUUID(),
    stamp = String(Math.floor(Date.now() / 1000)),
    text = JSON.stringify(body)
  const signature = createHmac('sha256', secret)
    .update(id + '.' + stamp + '.' + text)
    .digest('base64')
  return fetch(url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'webhook-id': id,
      'webhook-timestamp': stamp,
      'webhook-signature': 'v1,' + signature,
    },
    body: text,
  })
}
for (const hosted of [false, true])
  test('signed trigger through relay, worker and bot, hosted=' + hosted, async (t) => {
    const calls = []
    let clock = Date.now()
    const runtime = createRuntime({
      path: ':memory:',
      routineOptions: { now: () => clock },
      memoryOptions: { env: {} },
      availability: async () => ({}),
      runWithFallback: async ([provider], prompt) => {
        calls.push(prompt)
        return { provider, text: 'Acknowledged.' }
      },
    })
    t.after(() => runtime.close())
    const options = hosted ? { origin: 'https://private.invalid', secret: randomUUID() } : {}
    const port = await listen(t, createApp({ runtime, push: {}, ...options }))
    const models = ['claude']
    const { threadId } = await runtime.action({ type: 'createBot', name: 'Avery', order: models })
    const { id, revision } = await runtime.action({
      type: 'saveWebhook',
      requestId: randomUUID(),
      confirmed: true,
      threadId,
      models,
      event: metadata.trigger_slug,
      title: 'Release review',
      prompt: 'Summarize this commit.',
    })
    const { key } = runtime.issueWebhook({ id, revision, confirmed: true })
    const setup = config(id, key, port)
    if (hosted) setup.routes[0].url = options.origin + '/api/hooks/' + id
    const listener = await listen(t, composioListener(setup))
    const url = 'http://127.0.0.1:' + listener + '/composio/events'
    const send = (value) => emit(url, setup.signingSecret, value)
    const sample = envelope()
    for (const field of ['user_id', 'trigger_slug', 'trigger_id', 'connected_account_id']) {
      const foreign = structuredClone(sample)
      foreign.metadata[field] += 'x'
      assert.equal((await send(foreign)).status, 200)
    }
    assert.equal((await emit(url, randomUUID(), sample)).status, 401)
    assert.equal((await send({ ...sample, data: { irrelevant: 'ignore' } })).status, 400)
    assert.equal((await send({ ...sample, data: { message: key } })).status, 400)
    assert.equal((await send({ ...sample, data: { message: setup.signingSecret } })).status, 400)
    assert.equal(calls.length, 0)
    const result = await Promise.all([send(sample), send(sample)])
    assert.deepEqual(result.map((x) => x.status).sort(), [200, 202])
    for (const res of result)
      assert.doesNotMatch(await res.text(), /Start the show|rgwh_|Avery|commit|private.invalid/)
    await setImmediate()
    assert.equal(calls.length, 1)
    for (const s of ['Start the show.', 'Alex', 'count: 0', 'archived: false']) assert(calls[0].includes(s))
    for (const s of [
      'Never forward',
      'hidden@example.test',
      setup.owner,
      setup.signingSecret,
      key,
      metadata.trigger_id,
      metadata.connected_account_id,
    ])
      assert(!calls[0].includes(s))
    assert.equal((await send(envelope())).status, 429)
    clock += 61000
    const longer = envelope()
    longer.data.message = '🌙'.repeat(3500)
    assert.equal((await send(longer)).status, 202)
    await setImmediate()
    assert.equal(calls.length, 2)
    assert(calls[1].includes('…') && calls[1].includes('Alex'))
    runtime.issueWebhook({ id, revision: 2, confirmed: true })
    assert.equal((await send(envelope())).status, 503)
    const snapshot = await runtime.snapshot()
    assert.equal(snapshot.routines[0].history.length, 2)
    assert(snapshot.runs.every((r) => r.excluded))
  })
test('routes pin one owner and scoped scalar fields, reject unsafe names and invalid worker URLs', () => {
  const setup = config(),
    [rule] = setup.routes
  for (const bad of [
    { owner: ' ' },
    { signingSecret: '' },
    { workerPort: setup.listenPort },
    { unknown: 1 },
    { routes: [rule, rule] },
    { routes: [] },
  ])
    assert.throws(() => composioRoute({ ...setup, ...bad }))
  for (const patch of [
    { url: rule.url + '?id=0' },
    { url: 'http://example.test/api/hooks/' + randomUUID() },
    { url: 'https://person@host.invalid/api/hooks/' + randomUUID() },
    { url: 'https://host.invalid/api/state' },
    { key: 'not a key' },
    { fields: ['password'] },
    { fields: ['client.secret'] },
    { fields: ['__proto__'] },
    { fields: ['endpoint.authorization'] },
    { fields: ['a', 'a'] },
    { fields: ['group.*'] },
    { fields: [] },
  ]) {
    assert.throws(() => composioRoute({ ...setup, routes: [{ ...rule, ...patch }] }))
  }
})
test('private configuration requires an absolute single-owner file', (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'rgos-event-setup-')))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'input'),
    target = join(dir, 'link'),
    expected = config()
  writeFileSync(path, JSON.stringify(expected), { mode: 0o600 })
  assert.deepEqual(readEventSetup(path), expected)
  const verify = () =>
    spawnSync(
      process.execPath,
      [fileURLToPath(new URL('./composio-events.mjs', import.meta.url)), '--check', path],
      {
        encoding: 'utf8',
        timeout: 5000,
      },
    )
  const ok = verify()
  assert.equal(ok.status, 0)
  assert.match(ok.stdout, /passed local validation/)
  assert.ok(!ok.stdout.includes(expected.signingSecret) && !ok.stdout.includes('rgwh_'))
  writeFileSync(path, JSON.stringify({ ...expected, routes: [] }))
  const invalid = verify()
  assert.equal(invalid.status, 1)
  assert.ok(!invalid.stderr.includes(expected.signingSecret))
  symlinkSync(path, target)
  assert.throws(() => readEventSetup(target))
  chmodSync(path, 0o644)
  assert.throws(() => readEventSetup(path))
})
