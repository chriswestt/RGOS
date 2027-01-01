import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setImmediate as flush } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'
import { runWithFallback } from './providers.mjs'

const order = ['claude']
const phrase = 'Meridian storyboard routing marker BUCKTAIL-LANTERN'
const query = 'Which Meridian storyboard did we choose?'

async function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-held-recall-'))
  let app,
    clock = Date.parse('2031-03-01T09:00Z')
  const prompts = []
  function restart() {
    app?.close()
    app = createRuntime({
      path: join(dir, 'chat.sqlite'),
      routineOptions: { now: () => clock },
      availability: async () => ({ claude: { ready: true } }),
      memoryOptions: { env: {} },
      runWithFallback: (models, prompt, hooks) =>
        runWithFallback(models, prompt, {
          ...hooks,
          run: async () => {
            prompts.push(prompt)
            if (prompt.endsWith('Test limit')) throw Object.assign(Error(), { code: 'quota' })
            if (prompt.endsWith('Decline ' + phrase)) throw Object.assign(Error(), { code: 'denied' })
            return 'Acknowledged'
          },
        }),
    })
  }
  restart()
  t.after(() => {
    app?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const { threadId } = await app.action({ type: 'createBot', name: 'Editor', order })
  const send = async (text) => {
    const { runId } = await app.action({ type: 'send', requestId: randomUUID(), threadId, text })
    await flush()
    return runId
  }
  const status = (id) => app.taskDetails(id).status
  async function schedule() {
    await app.action({
      type: 'saveRoutine',
      requestId: randomUUID(),
      threadId,
      models: order,
      frequency: 'once',
      time: '09:01',
      timezone: 'UTC',
      date: '2031-03-01',
      title: 'Storyboard',
      prompt: phrase,
      confirmed: true,
    })
    clock += 60000
    await app.tick(app.action)
    await flush()
    return (await app.snapshot()).routines[0].history[0].runId
  }
  return {
    send,
    restart,
    prompts,
    schedule,
    status,
    get app() {
      return app
    },
    async age() {
      for (let i = 0; i < 101; i++) assert.equal(status(await send('Other discussion ' + i)), 'done')
    },
    // 'unfinished' is the recent window showing it as not done, and recall not offering it.
    async query(expect) {
      const id = await send(query)
      assert.equal(status(id), 'done')
      const prompt = prompts.at(-1)
      const section = (label) => JSON.parse(prompt.split(label + ': ')[1].split('\n')[0])
      const recent = section('Recent messages')
      const asked = recent.flatMap((m, i) => (m.text.includes('BUCKTAIL-LANTERN') ? [i] : []))
      if (expect === 'unfinished') {
        assert.ok(asked.length)
        for (const i of asked) assert.match(recent[i + 1].text, /\((?:did not finish|stopped by the owner)\)$/)
        assert.ok(!JSON.stringify(section('Earlier same-chat owner messages')).includes('BUCKTAIL-LANTERN'))
      } else assert.equal(prompt.includes('BUCKTAIL-LANTERN'), expect)
    },
  }
}

for (const kind of ['scheduled', 'manual']) {
  test(
    'A ' + kind + ' request skipped on quota shows as unfinished and stays out of recall until it completes',
    async (t) => {
      const f = await fixture(t)
      assert.equal(f.status(await f.send('Test limit')), 'paused')
      const id = await (kind === 'scheduled' ? f.schedule() : f.send(phrase))
      assert.equal(f.status(id), 'paused')
      assert.equal(f.prompts.length, 1)
      f.restart()
      const { since } = (await f.app.snapshot()).providers.claude.quotaHold
      f.app.releaseAllowance('claude', since)
      await f.query('unfinished')
      await f.age()
      f.restart()
      await f.query(false)
      assert.equal(f.status(id), 'paused')
      await f.app.action({ type: 'resume', runId: id })
      await flush()
      assert.equal(f.status(id), 'done')
      assert(f.prompts.at(-1).endsWith(phrase))
      await f.query(true)
    },
  )
}

test('A stopped or refused exchange shows as unfinished and is never recalled as evidence', async (t) => {
  const f = await fixture(t)
  assert.equal(f.status(await f.send('Decline ' + phrase)), 'error')
  await f.query('unfinished')
  assert.equal(f.status(await f.send('Test limit')), 'paused')
  const id = await f.schedule()
  await f.app.action({ type: 'stop', runId: id })
  assert.equal(f.status(id), 'stopped')
  const { since } = (await f.app.snapshot()).providers.claude.quotaHold
  f.app.releaseAllowance('claude', since)
  assert.equal((await f.app.snapshot()).messages.filter((m) => m.text.includes('BUCKTAIL-LANTERN')).length, 2)
  await f.query('unfinished')
  await f.age()
  await f.query(false)
})
