import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { scheduleBackup } from '../hosting/scheduled-backup.mjs'
import { createAttachments } from './attachments.mjs'
import { runBackup } from './backup.mjs'
import { createComputerConnection } from './computer.mjs'
import { createRuntime } from './runtime.mjs'
import { createWorkService } from './work-service.mjs'

const password = 'Test only • exact UTF-8 and spaces  '
function fixture(t) {
  const mask = process.umask(0o077)
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rgos-backup-test-')))
  const directory = join(home, 'backups'),
    credentials = join(home, 'credentials'),
    data = join(home, 'data')
  for (const path of [directory, credentials, data]) mkdirSync(path)
  const workers = []
  t.after(() => {
    for (const { app, work, attachments } of workers) {
      app.close()
      work.close()
      attachments.close()
    }
    rmSync(home, { recursive: true, force: true })
    process.umask(mask)
  })
  function boot(dir) {
    const work = createWorkService({ path: join(dir, 'tasks.sqlite') })
    const attachments = createAttachments({
      directory: dir,
      storage: { status: () => ({ state: 'ok', freeBytes: 10 * 1024 ** 3 }) },
    })
    const app = createRuntime({
      path: join(dir, 'chat.sqlite'),
      work,
      attachments,
      memoryOptions: { env: {} },
      availability: async () => ({}),
      runWithFallback: async () => new Promise(() => {}),
    })
    const worker = { app, work, attachments }
    workers.push(worker)
    return worker
  }
  return { home, directory, credentials, data, boot }
}

function cli(args, secret = password) {
  const result = spawnSync(process.execPath, [join(import.meta.dirname, 'backup.mjs'), ...args], {
    encoding: 'utf8',
    timeout: 30000,
    input: secret + '\n',
  })
  assert.ifError(result.error)
  assert.doesNotMatch(result.stdout + result.stderr, /exact UTF-8|Private memo|design\.bin/)
  const answer = JSON.parse(result.stdout)
  assert.equal(result.status, answer.ok ? 0 : 1)
  return answer
}

test('a nightly backup verifies and restores in a new worker without enabling schedules or copying drafts', async (t) => {
  const f = fixture(t)
  const { app, work, attachments } = f.boot(f.data)
  const models = ['claude', 'chatgpt']
  const { threadId } = await app.action({ type: 'createBot', name: 'Nova', order: models })
  await app.action({
    type: 'saveRoutine',
    requestId: randomUUID(),
    threadId,
    models,
    confirmed: true,
    title: 'Stock take',
    prompt: 'Summarize stock changes.',
    time: '13:00',
    timezone: 'UTC',
    frequency: 'daily',
  })
  await work.action({
    action: 'claim',
    scope: work.status().scope,
    project: 'Website',
    title: 'Design hero',
    requestId: randomUUID(),
  })
  const key = app.localDraftKey().key
  const session = { key: 'test', signal: new AbortController().signal, valid: () => true }
  const { token } = await app.importMemory(
    {
      action: 'review',
      notes: [{ kind: 'project', text: 'Private memo for the design team.' }],
      threadIds: [threadId],
      source: 'ChatGPT',
    },
    session,
  )
  await app.importMemory({ action: 'approve', approved: true, token }, session)
  const note = (await app.snapshot()).messages[0]
  await app.action({ type: 'setRecall', runId: note.runId, excluded: true })
  const upload = (bytes) =>
    attachments.upload(
      Object.assign(Readable.from([bytes]), {
        headers: { 'x-rgos-name': 'design.bin', 'content-length': String(bytes.length) },
        headersDistinct: { 'x-rgos-name': ['design.bin'] },
        complete: true,
      }),
      () => true,
    )
  const payload = Buffer.alloc(2 * 1024 ** 2 + 407, 0x41)
  const { id } = await upload(payload)
  await app.action({
    type: 'send',
    threadId,
    requestId: randomUUID(),
    text: 'Describe it.',
    attachmentIds: [id],
  })
  await setImmediate()
  const pending = await upload(Buffer.from('unused draft'))
  writeFileSync(join(f.data, 'push.sqlite'), 'unrelated device')
  const pw = join(f.credentials, 'backup.passphrase')
  writeFileSync(pw, password + '\n')
  const { archive } = await scheduleBackup(f, runBackup)
  const file = join(f.directory, archive)
  assert.equal(JSON.parse(readFileSync(join(f.directory, 'last-verified.json'))).archive, archive)
  const bytes = readFileSync(file)
  assert.equal(statSync(file).mode & 0o777, 0o600)
  assert(bytes.toString('ascii', 0, 32).startsWith('age-encryption.org/v1\n'))
  for (const s of [password, 'Private memo', 'design.bin', key, payload.subarray(0, 1024)])
    assert(!bytes.includes(s))
  const into = join(f.home, 'restored')
  const args = ['restore', '--file', file, '--into', into]
  assert.deepEqual(cli([...args, '--password-file', pw]), {
    ok: true,
    bots: 1,
    messages: 3,
    notes: 1,
    attachments: 1,
    tasks: 1,
    routines: 1,
  })
  // Old v1 archives have no Orgo assignments. Even if the Mac still has a
  // Keychain entry, restoring must not implicitly reopen a private screen.
  const fetchImpl = t.mock.fn()
  const computer = createComputerConnection({
    directory: into,
    key: 'sk_test-host',
    id: randomUUID(),
    fetchImpl,
  })
  assert.equal((await computer.status()).state, 'locked')
  await assert.rejects(computer.screenshot())
  assert.equal(fetchImpl.mock.callCount(), 0)
  computer.close()
  assert.deepEqual(readdirSync(into).sort(), [
    'attachments',
    'bot-computers.sqlite',
    'chat.sqlite',
    'tasks.sqlite',
  ])
  assert.deepEqual(readdirSync(join(into, 'attachments')), [id])
  assert.deepEqual(readFileSync(join(into, 'attachments', id)), payload)
  for (const path of [
    into,
    join(into, 'bot-computers.sqlite'),
    join(into, 'chat.sqlite'),
    join(into, 'tasks.sqlite'),
    join(into, 'attachments', id),
  ])
    assert.equal(statSync(path).mode & 0o077, 0)
  assert(readFileSync(join(f.data, 'attachments', pending.id)).length)
  const copy = f.boot(into)
  const state = await copy.app.snapshot()
  assert(state.messages.some((m) => m.text === note.text))
  assert(state.runs.find((r) => r.id === note.runId).excluded)
  assert(state.routines[0].paused)
  assert.equal((await app.snapshot()).routines[0].paused, false)
  assert.notEqual(copy.app.localDraftKey().key, key)
  assert.equal(
    (await copy.work.action({ action: 'list', scope: copy.work.status().scope })).tasks[0].title,
    'Design hero',
  )
  assert.equal(cli([...args, '--stdin']).ok, false)
  assert.equal(cli(['verify', '--file', file, '--stdin'], 'Wrong test password').ok, false)
  const partial = join(f.home, 'incomplete.age')
  writeFileSync(partial, bytes.subarray(0, -8))
  await assert.rejects(runBackup({ action: 'restore', file: partial, password, into: join(f.home, 'lost') }))
  assert(!readdirSync(f.home).some((name) => name === 'lost' || name.startsWith('.rgos-recovery-')))
})

test('rejects shared secrets, unexpected options, misplaced backups, links and occupied names', async (t) => {
  const { home, data, directory } = fixture(t)
  const file = join(directory, 'backup.age')
  const create = { action: 'create', data, file, password }
  writeFileSync(file, 'keep')
  await assert.rejects(runBackup(create), /already exists/)
  assert.equal(readFileSync(file, 'utf8'), 'keep')
  await assert.rejects(runBackup({ ...create, file: join(data, 'backup.age') }), /outside/)
  await assert.rejects(runBackup({ ...create, password: 'short' }), /16 to 256/)
  const alias = join(home, 'alias')
  symlinkSync(file, alias)
  await assert.rejects(runBackup({ action: 'verify', file: alias, password }), /trusted/)
  const shared = join(home, 'shared')
  writeFileSync(shared, password)
  chmodSync(shared, 0o644)
  assert.equal(cli(['verify', '--file', file, '--password-file', shared]).ok, false)
  assert.equal(cli(['verify', '--file', file, '--stdin', '--stdin']).ok, false)
  assert.equal(cli(['verify', '--file', file, '--password-file', file, '--stdin']).ok, false)
  assert.equal(cli(['create', '--file', file, '--stdin', '--password', 'unsupported-option']).ok, false)
})
