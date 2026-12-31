import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'
import { runWithFallback } from './providers.mjs'

function open(t, path = ':memory:') {
  const calls = []
  const app = createRuntime({
    path,
    availability: async () => ({}),
    memoryOptions: { env: {} },
    runWithFallback: (order, input, opts) =>
      runWithFallback(order, input, {
        ...opts,
        run: async (provider, prompt) => {
          calls.push({ provider, prompt })
          return app.reply?.(provider, prompt) ?? 'Acknowledged'
        },
      }),
  })
  t.after(() => app.close())
  async function dispatch(action) {
    const { runId } = await app.action(action)
    await setImmediate()
    const state = await app.snapshot()
    return state.runs.find((r) => r.id === runId)
  }
  return Object.assign(app, {
    calls,
    bot: (order = ['claude', 'gemini']) => app.action({ type: 'createBot', name: 'Ada', order }),
    send: (bot, text) => dispatch({ type: 'send', threadId: bot.threadId, text, requestId: randomUUID() }),
    resume: (runId) => dispatch({ type: 'resume', runId }),
  })
}

test('earlier questions cannot crowd out the owner’s answer, including in long repeated headings', async (t) => {
  const app = open(t)
  const bot = await app.bot()
  const query = 'Which day is the Alder deadline for the project?'
  await app.send(bot, 'Alder deadline is Friday.')
  for (let i = 1; i <= 8; i++) await app.send(bot, 'Follow-up ' + i + ' — ' + query)
  await app.send(
    bot,
    'Circuit invoice batch.' + '\nChecked item. '.repeat(600) + '\nCircuit invoice number is CI-75121.',
  )
  for (let n = 0; n < 16; n++) await app.send(bot, 'Other work ' + n)
  await app.send(bot, 'Which number is on the Circuit invoice?')
  assert.match(app.calls.at(-1).prompt, /CI-75121/)
  await app.send(bot, query)
  assert.match(app.calls.at(-1).prompt, /Alder deadline is Friday/)
})

test('excluding a source during an attempt blocks the stale fallback and resume rebuilds the prompt', async (t) => {
  const app = open(t)
  const bot = await app.bot()
  const source = await app.send(bot, 'Aster budget A-991')
  app.reply = async () => {
    await app.action({ type: 'setRecall', runId: source.id, excluded: true })
    throw Object.assign(Error(), { code: 'quota' })
  }
  const next = await app.send(bot, 'Aster budget?')
  assert.equal(next.status, 'paused')
  assert.deepEqual(
    app.calls.map((call) => call.provider),
    ['claude', 'claude'],
  )
  assert.match(app.calls.at(-1).prompt, /A-991/)
  app.reply = undefined
  assert.equal((await app.resume(next.id)).status, 'done')
  assert.doesNotMatch(app.calls.at(-1).prompt, /A-991/)
})

test('a denied review does not try other allowed providers or send its result back for synthesis', async (t) => {
  const app = open(t)
  const bot = await app.bot()
  const helper = await app.action({ type: 'createBot', name: 'Ben', order: ['gemini', 'claude'] })
  app.reply = (provider) => {
    if (provider === 'gemini') throw Object.assign(Error('private denial'), { code: 'denied' })
    return JSON.stringify({ text: 'Checking', handoffs: [{ botId: helper.botId, task: 'Review' }] })
  }
  const run = await app.send(bot, 'Draft')
  assert.equal(run.status, 'error')
  await assert.rejects(app.resume(run.id), /not available/)
  assert.deepEqual(
    app.calls.map((call) => call.provider),
    ['claude', 'gemini'],
  )
  assert.doesNotMatch(JSON.stringify(await app.snapshot()), /private denial/)
})

test('upgrade backfills old job permissions only once and Resume then uses the bot’s current models', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-legacy-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const path = join(dir, 'chat.sqlite')
  const old = open(t, path)
  const bot = await old.bot(['claude'])
  old.reply = () => {
    throw Object.assign(Error(), { code: 'quota' })
  }
  const run = await old.send(bot, 'Unfinished draft')
  assert.equal(run.status, 'paused')
  old.close()
  // Recreate the pre-upgrade schema on the synthetic database only.
  const fixture = new DatabaseSync(path)
  fixture.exec('DROP TABLE job_permissions')
  fixture.close()

  function captured() {
    const db = new DatabaseSync(path, { readOnly: true })
    try {
      return db
        .prepare('SELECT allowed FROM job_permissions')
        .all()
        .map((row) => row.allowed)
    } finally {
      db.close()
    }
  }
  const upgrade = open(t, path)
  await upgrade.action({ type: 'updateBot', botId: bot.botId, name: 'Ada', order: ['gemini', 'claude'] })
  upgrade.close()
  const next = open(t, path)
  // The first opening recorded the list in effect then. A later opening
  // does not replace it and sends nothing.
  assert.deepEqual(captured(), ['["claude"]'])
  assert.deepEqual(next.calls, [])
  // Resume is the owner's request to continue with the bot as it is now.
  assert.equal((await next.resume(run.id)).status, 'done')
  assert.deepEqual(
    next.calls.map((call) => call.provider),
    ['gemini'],
  )
  assert.match(next.calls[0].prompt, /Unfinished draft/)
  assert.deepEqual(captured(), ['["gemini","claude"]'])
})
