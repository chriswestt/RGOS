import assert from 'node:assert/strict'
import { Encrypter } from 'age-encryption'
import { pack } from 'tar-stream'
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setImmediate } from 'node:timers/promises'
import { scheduleBackup } from '../hosting/scheduled-backup.mjs'
import { createAttachments } from './attachments.mjs'
import { snapshotData } from './backup-data.mjs'
import { runBackup } from './backup.mjs'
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
  assert.deepEqual(readdirSync(into).sort(), [
    'attachments',
    'chat.sqlite',
    'tasks.sqlite',
  ])
  assert.deepEqual(readdirSync(join(into, 'attachments')), [id])
  assert.deepEqual(readFileSync(join(into, 'attachments', id)), payload)
  for (const path of [
    into,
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

// A worker with one chat, its files sent with one message.
async function chatWith(f, contents) {
  const worker = f.boot(f.data)
  const { threadId } = await worker.app.action({ type: 'createBot', name: 'Nova', order: ['claude'] })
  const ids = []
  for (const [i, bytes] of contents.entries()) {
    const name = 'clip-' + i + '.bin'
    const req = Object.assign(Readable.from([bytes]), {
      headers: { 'x-rgos-name': name, 'content-length': String(bytes.length) },
      headersDistinct: { 'x-rgos-name': [name] },
      complete: true,
    })
    ids.push((await worker.attachments.upload(req, () => true)).id)
  }
  await worker.app.action({
    type: 'send',
    threadId,
    requestId: randomUUID(),
    text: 'cut this shit down to 30 sec',
    attachmentIds: ids,
  })
  await setImmediate()
  return { ...worker, ids }
}

test('big files stay out of the backup, are counted, and show as not available after a restore', async (t) => {
  const f = fixture(t)
  const small = Buffer.alloc(900, 1)
  const { ids, attachments } = await chatWith(f, [small, Buffer.alloc(5000, 2), Buffer.alloc(7000, 3), Buffer.alloc(800, 4)])
  // The owner deleted the last one: its row stays, its bytes are gone.
  attachments.remove(ids[3])
  writeFileSync(join(f.credentials, 'backup.passphrase'), password + '\n')
  const limited = (request) => runBackup({ ...request, bigFile: 1000 })
  const receipt = await scheduleBackup(f, limited)
  assert.equal(receipt.leftOut, 2)
  assert.equal(receipt.leftOutBytes, 12000)
  assert.equal(JSON.parse(readFileSync(join(f.directory, 'last-verified.json'))).leftOut, 2)
  const file = join(f.directory, receipt.archive)
  assert(statSync(file).size < 1024 ** 2)
  const counts = await runBackup({ action: 'verify', file, password })
  assert.deepEqual([counts.attachments, counts.leftOut, counts.leftOutBytes], [3, 2, 12000])
  const into = join(f.home, 'restored')
  assert.deepEqual(await runBackup({ action: 'restore', file, password, into }), counts)
  assert.deepEqual(readdirSync(join(into, 'attachments')), [ids[0]])
  assert.deepEqual(readFileSync(join(into, 'attachments', ids[0])), small)

  const copy = f.boot(into)
  const state = await copy.app.snapshot()
  const sent = state.messages.find((m) => m.attachments?.length)
  assert.deepEqual(
    sent.attachments.map((a) => a.id),
    ids,
  )
  // The client gets the same stub as for a deleted file, for the big ones and
  // the one he deleted. The file that travelled keeps its type.
  assert.deepEqual(
    sent.attachments.map((a) => a.type === 'application/x-rgos-deleted'),
    [false, true, true, true],
  )
  const req = { headers: {}, url: '/api/attachments/' + ids[1] }
  await assert.rejects(copy.attachments.serve(ids[1], req, {}, () => true))
  // The restored copy backs up again, with nothing left to leave out.
  const again = await runBackup({ action: 'create', data: into, file: join(f.directory, 'again.age'), password })
  assert.equal(again.attachments, 1)
  assert.equal(again.leftOut, undefined)
})

test('unfinished big uploads are not packed, and their table is gone after a restore', async (t) => {
  const f = fixture(t)
  const { ids } = await chatWith(f, [Buffer.from('finished')])
  const half = randomUUID()
  const db = new DatabaseSync(join(f.data, 'chat.sqlite'))
  db.exec(`CREATE TABLE uploads(id TEXT PRIMARY KEY REFERENCES attachments(id), have INTEGER, size INTEGER)`)
  db.prepare('INSERT INTO attachments(id,name,createdAt) VALUES (?,?,?)').run(half, 'big.mov', Date.now())
  db.prepare('INSERT INTO uploads VALUES (?,?,?)').run(half, 4, 9000)
  db.close()
  writeFileSync(join(f.data, 'attachments', half), 'half')
  mkdirSync(join(f.data, 'uploads'), { recursive: true })
  writeFileSync(join(f.data, 'uploads', half), 'half')
  const file = join(f.directory, 'test.age')
  const stats = await runBackup({ action: 'create', data: f.data, file, password })
  assert.equal(stats.attachments, 1)
  const into = join(f.home, 'restored')
  assert.deepEqual(await runBackup({ action: 'restore', file, password, into }), stats)
  assert.deepEqual(readdirSync(into).sort(), ['attachments', 'chat.sqlite', 'tasks.sqlite'])
  assert.deepEqual(readdirSync(join(into, 'attachments')), ids)
  const copy = new DatabaseSync(join(into, 'chat.sqlite'), { readOnly: true })
  assert.equal(copy.prepare("SELECT 1 FROM sqlite_schema WHERE name IN ('uploads','backup_absent')").get(), undefined)
  copy.close()
})

test('a missing attachments folder fails the backup instead of leaving every file out', async (t) => {
  const f = fixture(t)
  await chatWith(f, [Buffer.from('keep me')])
  renameSync(join(f.data, 'attachments'), join(f.home, 'elsewhere'))
  const file = join(f.directory, 'test.age')
  await assert.rejects(runBackup({ action: 'create', data: f.data, file, password }), /missing/)
})

// The format from before files could be left out, sealed by hand: both
// databases and every file, and no list of what is absent.
async function oldArchive(file, source, ids) {
  const writer = pack()
  writer.entry({ name: 'RGOS' }, Buffer.from('RGOS private backup v1\n'))
  for (const name of ['chat.sqlite', 'tasks.sqlite']) writer.entry({ name }, readFileSync(join(source, name)))
  for (const id of ids) writer.entry({ name: 'attachments/' + id }, readFileSync(join(source, 'attachments', id)))
  writer.finalize()
  const parts = []
  for await (const part of writer) parts.push(part)
  const age = new Encrypter()
  age.setPassphrase(password)
  writeFileSync(file, await age.encrypt(Buffer.concat(parts)))
}

test('an archive from before still restores as it did, and one that lost a file is refused', async (t) => {
  const f = fixture(t)
  const { ids } = await chatWith(f, [Buffer.from('one'), Buffer.from('two')])
  const snapshot = join(f.home, 'snapshot')
  mkdirSync(snapshot)
  await snapshotData(f.data, snapshot)
  mkdirSync(join(snapshot, 'attachments'))
  for (const id of ids) writeFileSync(join(snapshot, 'attachments', id), readFileSync(join(f.data, 'attachments', id)))
  const file = join(f.directory, 'old.age')
  await oldArchive(file, snapshot, ids)
  const stats = await runBackup({ action: 'verify', file, password })
  assert.equal(stats.attachments, 2)
  assert.equal(stats.leftOut, undefined)
  const into = join(f.home, 'restored')
  assert.deepEqual(await runBackup({ action: 'restore', file, password, into }), stats)
  assert.deepEqual(readdirSync(join(into, 'attachments')).sort(), [...ids].sort())
  const short = join(f.directory, 'short.age')
  await oldArchive(short, snapshot, ids.slice(1))
  await assert.rejects(runBackup({ action: 'verify', file: short, password }))
})

test('a small file lost from the disk fails the backup and says how many are missing', async (t) => {
  const f = fixture(t)
  const { ids } = await chatWith(f, [Buffer.alloc(1000, 1), Buffer.alloc(1000, 2)])
  const file = join(f.directory, 'test.age')
  const create = () => runBackup({ action: 'create', data: f.data, file, password, bigFile: 5000 })
  rmSync(join(f.data, 'attachments', ids[0]))
  await assert.rejects(create(), /^Error: 1 attached file is missing/)
  writeFileSync(join(f.credentials, 'backup.passphrase'), password + '\n')
  await assert.rejects(scheduleBackup(f, runBackup), /Creation failed.*missing from the data folder: 1\./)
  // Every file gone, the folder still there.
  rmSync(join(f.data, 'attachments', ids[1]))
  await assert.rejects(create(), /^Error: 2 attached files are missing/)
  assert.deepEqual(readdirSync(f.directory), [])
})

test('a file he deletes while the backup runs is not an error', async (t) => {
  const f = fixture(t)
  const { ids, attachments } = await chatWith(f, [Buffer.from('one'), Buffer.from('two'), Buffer.from('three')])
  // While it is being packed.
  let deletes = 0
  const file = join(f.directory, 'test.age')
  const stats = await runBackup({
    action: 'create',
    data: f.data,
    file,
    password,
    beforePack: () => deletes++ || attachments.remove(ids[0]),
  })
  assert.equal(stats.attachments, 2)
  assert.deepEqual(await runBackup({ action: 'verify', file, password }), stats)
  // Between the copy of the database and the look at the files.
  const scratch = join(f.home, 'snapshot')
  mkdirSync(scratch)
  const snapshot = await snapshotData(f.data, scratch, { captured: () => attachments.remove(ids[1]) })
  assert.deepEqual(
    snapshot.attachments.map((a) => a.id),
    [ids[2]],
  )
})
