// A disposable end-to-end rehearsal. No arguments, user profile, account
// settings, external memory route, model process or network connection.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Readable } from 'node:stream'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { createAttachments } from '../server/attachments.mjs'
import { runBackup } from '../server/backup.mjs'
import { createRuntime } from '../server/runtime.mjs'
import { openStorage } from '../server/storage.mjs'
import { createWorkService } from '../server/work-service.mjs'

// Create private files like the worker does. A default shell would leave
// the rehearsal database readable by others, and the backup refuses that.
process.umask(0o077)

const example = (bot, n) =>
  'Ref ST-' + (1000 + n) + ' has the billing supplier lighthouse' + bot + 'code' + n + '.'
const payload = (index) => Buffer.alloc(index === 0 ? 25 * 1024 ** 2 : 256 * 1024 + index, index + 4)

async function usingWorker(folder, check) {
  const storage = openStorage({ directory: folder })
  const completed = new Set()
  const calls = []
  let work, attachments, runtime
  try {
    attachments = createAttachments({ directory: folder, storage })
    work = createWorkService({ path: join(folder, 'tasks.sqlite') })
    runtime = createRuntime({
      path: join(folder, 'chat.sqlite'),
      attachments,
      work,
      memoryOptions: { env: {} },
      availability: async () => ({}),
      onChange(event) {
        if (event.type === 'run' && event.status === 'done') completed.add(event.runId)
      },
      async runWithFallback([provider], prompt) {
        calls.push({ provider, prompt })
        return { provider, text: 'Local review complete.' }
      },
    })
    const app = storage.protect(runtime)
    async function send(data) {
      const previous = calls.length
      const { runId } = await app.action({ type: 'send', requestId: randomUUID(), ...data })
      for (let i = 0; i < 500 && !completed.has(runId); i++) await wait(10)
      assert.ok(completed.has(runId), 'Timed out waiting for a simulated reply')
      assert.equal(calls.length, previous + 1)
      return calls.at(-1)
    }
    await check({ app, attachments, calls, send })
  } finally {
    runtime?.close()
    attachments?.close()
    work?.close()
    storage.close()
  }
}

function review(app, threadId, bot, batch) {
  const session = { key: 'test-' + bot, signal: new AbortController().signal, valid: () => true }
  return app
    .importMemory(
      {
        action: 'review',
        threadIds: [threadId],
        source: 'Gemini',
        notes: Array.from({ length: 24 }, (_, i) => ({
          kind: 'project',
          text: example(bot, i + batch * 24),
        })),
      },
      session,
    )
    .then(({ targets, token }) => ({
      target: targets[0],
      approve: () => app.importMemory({ action: 'approve', approved: true, token }, session),
      discard: () => app.importMemory({ action: 'discard', token }, session),
    }))
}

test('1,920 notes and 100 attachments survive restart and encrypted recovery with two simulated providers', async (t) => {
  assert.equal(process.argv.length, 2)
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'rgos-rehearsal-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = mkdtempSync(join(root, 'source-'))
  const into = join(root, 'restored')
  const file = join(root, 'test.age')
  const password = randomUUID()
  const attachmentIds = []
  const bots = []
  let group
  await usingWorker(data, async ({ app, attachments, calls, send }) => {
    for (let i = 0; i < 8; i++)
      bots.push(await app.action({ type: 'createBot', name: 'Worker ' + i, order: ['claude', 'chatgpt'] }))
    group = await app.action({ type: 'createGroup', title: 'Staff', botIds: bots.map((bot) => bot.botId) })
    for (let batch = 0; batch < 10; batch++) {
      await Promise.all(
        bots.map(async ({ threadId }, i) => {
          const plan = await review(app, threadId, i, batch)
          assert.equal((await plan.approve()).added, 24)
        }),
      )
    }
    const snapshot = await app.snapshot()
    assert.equal(snapshot.messages.length, 1920)
    assert.equal(calls.length, 0)
    const hidden = snapshot.messages.find((m) => m.text.includes(example(0, 8)))
    await app.action({ type: 'setRecall', runId: hidden.runId, excluded: true })
    for (let i = 0; i < 100; i++) {
      const bytes = payload(i)
      const name = 'file-' + i + '.bin'
      const stream = Object.assign(Readable.from([bytes]), {
        headers: { 'x-rgos-name': name, 'content-length': String(bytes.length) },
        headersDistinct: { 'x-rgos-name': [name] },
        complete: true,
      })
      const { id } = await attachments.upload(stream, () => true)
      attachmentIds.push(id)
    }
    await send({ threadId: bots[0].threadId, text: 'Summarize these.', attachmentIds })
    const stats = await runBackup({ action: 'create', data, file, password })
    assert.equal(stats.attachments, 100)
    assert.equal(stats.notes, 1920)
    assert.deepEqual(await runBackup({ action: 'verify', file, password }), stats)
    assert.deepEqual(await runBackup({ action: 'restore', file, password, into }), stats)
  })

  for (const [i, id] of attachmentIds.entries())
    assert.ok(readFileSync(join(into, 'attachments', id)).equals(payload(i)), 'File mismatch at index ' + i)
  const db = new DatabaseSync(join(into, 'chat.sqlite'), { readOnly: true })
  try {
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally {
    db.close()
  }

  for (const [folder, model] of [
    [data, 'claude'],
    [into, 'chatgpt'],
  ]) {
    await usingWorker(folder, async ({ app, send }) => {
      for (const [i, bot] of bots.entries()) {
        const plan = await review(app, bot.threadId, i, 0)
        assert.equal(plan.target.skipped, 24)
        await plan.discard()
        for (const n of [8, 17, 116, 175]) {
          const { provider, prompt } = await send({
            threadId: bot.threadId,
            model,
            text: 'Which vendor did we use for ST-' + (1000 + n) + '?',
          })
          assert.equal(provider, model)
          const matches = prompt.match(/lighthouse\d+code\d+\./g) ?? []
          assert.ok(matches.every((m) => m.startsWith('lighthouse' + i + 'code')))
          assert.equal(matches.includes('lighthouse' + i + 'code' + n + '.'), i !== 0 || n !== 8)
          assert.ok(!matches.includes('lighthouse0code8.'))
        }
      }
      const reply = await send({
        threadId: group.threadId,
        botId: bots[0].botId,
        model,
        text: 'Which vendor did we use for ST-1008?',
      })
      assert.doesNotMatch(reply.prompt, /lighthouse\d+code\d+/)
    })
  }
})
