import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAvatar } from './avatar.mjs'
import { createComputerControl } from './computer-control.mjs'
import { createEditor } from './editor.mjs'
import { createRuntime } from './runtime.mjs'
import { openStorage } from './storage.mjs'

const GiB = 1024 ** 3
const space = (bytes) => ({ bsize: 1, bavail: bytes, bfree: 100 * GiB })
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-storage-test-'))
  const opened = []
  t.after(() => {
    for (const store of opened) store.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(statfs) {
    const store = openStorage({ directory, statfs })
    opened.push(store)
    return store
  }
  return { open, directory }
}

test('the data volume uses available blocks and reports both thresholds inclusively on recovery', (t) => {
  const { open, directory } = fixture(t)
  let probe = { bsize: 4096, bavail: 3 }
  const store = open((path) => {
    assert.equal(path, directory)
    return probe
  })
  assert.deepEqual(store.status(), { state: 'critical', freeBytes: 12288 })
  for (const [freeBytes, state] of [
    [0, 'critical'],
    [GiB - 1, 'critical'],
    [GiB, 'low'],
    [5 * GiB - 1, 'low'],
    [5 * GiB, 'ok'],
  ]) {
    probe = space(freeBytes)
    assert.deepEqual(store.status(), { state, freeBytes })
  }
  probe = space(-1)
  assert.deepEqual(store.status(), { state: 'critical', freeBytes: 0 })
})

test('critical space stops sends and resumes before any writes, keeps stop available, then recovers immediately', async (t) => {
  const { open, directory } = fixture(t)
  const existing = join(directory, 'existing.txt')
  writeFileSync(existing, 'keep this file')
  let free = 2 * GiB
  const actions = []
  const app = open(() => space(free)).protect({
    snapshot: async () => ({ bots: [] }),
    action: async (payload) => {
      actions.push(payload.type)
      return { ok: true }
    },
  })
  assert.deepEqual(await app.snapshot(), { bots: [], storage: { state: 'low', freeBytes: free } })
  assert.deepEqual(await app.action({ type: 'send' }), { ok: true })
  free = 0
  for (const type of [
    'send',
    'compare',
    'resume',
    'editPage',
    'answerQuestions',
    'runRoutineNow',
    'askSpecialists',
  ]) {
    await assert.rejects(
      app.action({ type }),
      (error) => error.expose === true && /1 GiB/.test(error.message),
    )
  }
  assert.equal((await app.snapshot()).storage.state, 'critical')
  await app.action({ type: 'stop' })
  assert.deepEqual(actions, ['send', 'stop'])
  assert.equal(readFileSync(existing, 'utf8'), 'keep this file')
  free = 10 * GiB
  await app.action({ type: 'resume' })
  assert.deepEqual(actions, ['send', 'stop', 'resume'])
  assert.equal((await app.snapshot()).storage.state, 'ok')
})

test('Studio, robot designs and computer suggestions surface the storage error before using a model', async (t) => {
  const { open } = fixture(t)
  let free = 0
  let calls = 0
  const botId = 'editor'
  const valid = () => true
  const runtime = open(() => space(free)).protect({
    editorModels: (id) => (id === botId ? ['chatgpt'] : []),
    studioReviewGate: () => valid,
    computerTask: valid,
    computerReviewGate: () => valid,
    async runEditor() {
      calls++
      return { provider: 'chatgpt', text: '{"start":0,"end":4,"muted":true,"cuts":[],"captions":[]}' }
    },
  })
  const design = createAvatar({ runWithFallback: runtime.runEditor, runtime })
  const suggest = createEditor({ subscriptions: { runWithFallback: runtime.runEditor }, runtime })
  const signal = new AbortController().signal
  const blocked = { code: 'low_storage', expose: true, status: 400, message: /1 GiB/ }
  await assert.rejects(design({ botId, model: 'chatgpt', prompt: 'A clock' }, signal), blocked)
  const edit = {
    botId,
    instruction: 'Mute',
    duration: 4,
    start: 0,
    end: 4,
    muted: false,
    position: 0,
    cuts: [],
  }
  await assert.rejects(suggest(edit, signal), blocked)

  // Opaque one-pixel RGB screen, generated locally.
  const png = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgYGAAAAAEAAH2FzhVAAAAAElFTkSuQmCC',
    'base64',
  )
  const review = {
    ...edit,
    times: [0],
    digest: createHash('sha256').update(png).digest('hex'),
    requestId: randomUUID(),
    confirmed: true,
  }
  const visual = () => suggest.visual(review, async () => Buffer.from(png), valid, signal)
  await assert.rejects(visual(), blocked)
  const entry = {}
  const control = createComputerControl({
    exact() {},
    access: () => ({ entry, client: { screenshot: async () => Buffer.from(png) } }),
    launching: new Set(),
  })
  t.after(() => control.revoke())
  const step = (payload) => control.botControl({ botId, taskId: 'work', ...payload }, valid, runtime)
  const { frame } = await step({ action: 'frame' })
  await assert.rejects(step({ action: 'suggest', frame, goal: 'Find the menu.' }), blocked)
  assert.equal(calls, 0)

  free = GiB
  assert.equal((await visual()).muted, true)
  await assert.rejects(visual(), /already submitted/)
  assert.equal(calls, 1)
})

test('Gmail checks free space at approval and after mailbox verification, keeping receipts readable', async (t) => {
  const { open } = fixture(t)
  let free = GiB
  const done = Promise.withResolvers()
  const runtime = createRuntime({
    path: ':memory:',
    availability: async () => ({}),
    memoryOptions: { env: {} },
    runWithFallback: async () => ({ provider: 'claude', text: 'Fixture answer' }),
    onChange: (event) => {
      if (event.type === 'run' && event.status === 'done') done.resolve()
    },
  })
  t.after(() => runtime.close())
  const app = open(() => space(free)).protect(runtime)
  const { threadId } = await app.action({ type: 'createBot', name: 'Editor', order: ['claude'] })
  await app.action({ type: 'send', threadId, requestId: 'source', text: 'Draft' })
  await done.promise
  const messageId = (await app.snapshot()).messages.at(-1).id
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  let checks = 0,
    writes = 0
  const integrations = {
    configured: true,
    mailbox: async () => ({
      address: 'fixture@example.org',
      async save(_raw, authorize) {
        checks++
        started.resolve()
        await release.promise
        authorize()
        writes++
        return true
      },
    }),
  }
  const call = (fields, valid = true) =>
    app.gmailDraft({ messageId, ...fields }, { key: 'owner', valid: () => valid }, integrations)
  const review = () => call({ action: 'prepare', to: '', subject: 'Update', body: 'Example' })
  const approve = (token, valid) => call({ action: 'approve', token, approved: true }, valid)
  const blocked = { code: 'low_storage', expose: true, message: /1 GiB/ }
  const first = await review()
  free = GiB - 1
  await assert.rejects(approve(first.token, false), /Sign in/)
  await assert.rejects(approve(first.token), blocked)
  assert.equal(checks, 0)
  assert.equal((await call({ action: 'status' })).status, 'ready')
  assert.equal((await call({ action: 'discard', token: first.token })).status, 'discarded')
  free = GiB
  const pending = approve((await review()).token)
  await started.promise
  free = 0
  release.resolve()
  await assert.rejects(pending, blocked)
  assert.equal(writes, 0)
  assert.equal((await call({ action: 'status' })).status, 'ready')
  free = GiB
  assert.equal((await approve((await review()).token)).status, 'saved')
  assert.equal(writes, 1)
  free = 0
  assert.equal((await call({ action: 'status' })).status, 'saved')
})

test('failed and invalid probes return unknown without leaking local errors or hiding chats', async (t) => {
  const { open } = fixture(t)
  let fail = true
  const app = open(() => {
    if (fail) throw Error('private host details')
    return { bavail: 0, bsize: 0 }
  }).protect({ snapshot: async () => ({ threads: ['one'] }) })
  const expected = { threads: ['one'], storage: { state: 'unknown', freeBytes: null } }
  assert.deepEqual(await app.snapshot(), expected)
  fail = false
  assert.deepEqual(await app.snapshot(), expected)
})

test('one owner per data directory, including workers on other ports, with restart after abrupt exit', (t) => {
  const { open, directory } = fixture(t)
  const first = open()
  assert.throws(() => open(), /Another RGOS worker/)
  const script = `
    import { openStorage } from ${JSON.stringify(new URL('./storage.mjs', import.meta.url).href)};
    try {
      const store = openStorage({directory:process.argv[1]});
      process.exit(0); // Skip close(), as in a worker interruption.
    } catch (error) {
      process.exit(error.message.includes('Another RGOS worker') ? 2 : 1);
    }
  `
  const launch = () =>
    spawnSync(process.execPath, ['--input-type=module', '-e', script, directory], { env: {}, timeout: 3000 })
      .status
  assert.equal(launch(), 2)
  first.close()
  first.close()
  assert.equal(launch(), 0)
  assert.equal(open(() => space(6 * GiB)).status().state, 'ok')
})
