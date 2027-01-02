// Follow-ups appear as ordinary messages, with one task and one reply below them.
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { chromium, webkit, expect } from '@playwright/test'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'

const runtime = createRuntime({
  path: ':memory:',
  availability: async () => ({ claude: { ready: true } }),
  runWithFallback: async () => ({ text: 'Unused', provider: 'claude' }),
})
const { threadId } = await runtime.action({ type: 'createBot', name: 'Nova', order: ['claude'] })
const base = await runtime.snapshot()
delete base.cursor
const botId = base.bots[0].id
const start = Date.now() - 5000

const run = (id, status, extra) => ({ id, threadId, createdAt: start, status, ...extra })
const row = (id, runId, after, text, extra) => ({
  id,
  threadId,
  runId,
  createdAt: start + after,
  botId: null,
  provider: null,
  status: 'done',
  text,
  ...extra,
})
const bot = { botId, provider: 'claude' }
const first = row('m1', 'r1', 0, 'draft the email to the landlord')
const working = row('a1', 'r1', 1, '', { ...bot, status: 'working', progress: { started: start } })
const second = (steer) => row('m2', 'r2', 1000, 'dont fucking send it yet', { steer })
const third = row('m3', 'r3', 1500, 'and keep it short', { steer: 'seen' })
const states = {
  waiting: {
    runs: [run('r1', 'working'), run('r2', 'working', { queued: true })],
    messages: [first, working, second('waiting'), row('a2', 'r2', 1001, '', { ...bot, status: 'working', queued: true })],
  },
  seen: {
    runs: [run('r1', 'working'), run('r2', 'done'), run('r3', 'done')],
    messages: [first, working, second('seen'), row('a2', 'r2', 1001, '', bot), third],
  },
  answered: {
    runs: [run('r1', 'done'), run('r2', 'done'), run('r3', 'done')],
    messages: [
      first,
      row('a1', 'r1', 1, 'Drafted. I have not sent it.', { ...bot, answeredAt: start + 2000 }),
      second('seen'),
      third,
    ],
  },
}
let now = 'waiting'
// What the server does with a stopped run, for the state on screen.
function stop(id) {
  const { runs, messages } = states[now]
  states[now] = {
    runs: runs.map((r) => (r.id === id ? { ...r, status: 'stopped', queued: undefined } : r)),
    messages: messages.map(({ steer, ...m }) => ({
      ...m,
      ...(steer && m.runId !== id && { steer }),
      ...(m.runId === id && m.status === 'working' && { status: 'stopped', text: 'Stopped.', queued: undefined }),
    })),
  }
}
const actions = []
const listeners = new Set()
const server = createApp({
  runtime: {
    ...runtime,
    taskDetails: (id) => ({
      id,
      status: 'working',
      threadId,
      owner: 'm1',
      replyTo: null,
      targets: [],
      versions: [],
      stages: [],
    }),
    snapshot: async () => ({ ...(await runtime.snapshot()), cursor: undefined, ...states[now] }),
    action: async (payload) => {
      actions.push(payload)
      stop(payload.runId)
      return { type: 'run', runId: payload.runId, status: 'stopped' }
    },
  },
  push: { publicKey: null },
  subscribe: (changed) => {
    listeners.add(changed)
    return () => listeners.delete(changed)
  },
  dist: process.env.RGOS_TEST_DIST ?? fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
})
const move = (state) => {
  now = state
  for (const changed of listeners) changed({ type: 'run' })
}
let browser
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const engine = process.env.RGOS_WEBKIT === '1' ? webkit : chromium
  browser = await engine.launch({ headless: true })
  const page = await browser.newPage({ serviceWorkers: 'block' })
  page.setDefaultTimeout(8000)
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  )
  await page.goto(origin + '/n/' + threadId)
  const log = page.getByRole('log')
  const line = log.locator('.steer-status')
  const activity = log.getByRole('button', { name: 'View task activity' })
  const cancel = page.getByRole('menuitem', { name: 'Cancel this message' })
  const mine = log.locator('article.mine .msg')
  const sent = [first.text, second('waiting').text]
  await expect(mine).toHaveText(sent)
  await expect(line).toHaveCount(0)
  await expect(log).not.toContainText('Cancel this message')
  await expect(log).not.toContainText('will see this at its next step')
  // The highlight must keep its phase when only the label or count changes.
  const highlight = activity.locator('.task-words')
  working.progress.doing = 'Working'
  move('waiting')
  await expect(highlight).toHaveText('Working')
  await expect.poll(() => highlight.evaluate((el) => getComputedStyle(el).animationName)).toBe('task-sweep')
  const sweep = await highlight.evaluateHandle((el) => el.getAnimations()[0])
  working.progress.doing = 'Preparing an answer'
  working.progress.steps = 2
  move('waiting')
  await expect(highlight).toContainText('Preparing an answer')
  expect(await highlight.evaluate((el, before) => el.getAnimations()[0] === before, sweep)).toBe(true)
  await sweep.dispose()
  await page.emulateMedia({ reducedMotion: 'reduce' })
  await expect.poll(() => highlight.evaluate((el) => el.getAnimations().length)).toBe(0)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  delete working.progress.doing
  delete working.progress.steps
  move('waiting')
  const original = states.waiting
  const stops = () => actions.filter((a) => a.type === 'stop').map((a) => a.runId)
  const reset = async () => {
    actions.length = 0
    states.waiting = original
    move('waiting')
    await expect(mine).toHaveText(sent)
    await expect(activity).toHaveCount(1)
  }

  // Cancel stops only the waiting message, which then reads as stopped.
  await log.locator('article.mine .bubble').last().click({ button: 'right' })
  await cancel.click()
  await expect.poll(stops).toEqual(['r2'])
  expect(actions.find((a) => a.type === 'stop').waitingOnly).toBe(true)
  await expect(line).toHaveCount(0)
  await expect(log.locator('article.theirs', { hasText: 'Stopped.' })).toHaveCount(1)
  await expect(log.getByRole('button', { name: 'Send again' })).toBeEnabled()
  await expect(activity).toHaveCount(1)
  await reset()

  // Stop on the running task stops the waiting message first.
  await activity.click()
  await page.getByRole('button', { name: 'Stop task' }).click()
  await expect.poll(stops).toEqual(['r2', 'r1'])
  await page.keyboard.press('Escape')
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await reset()
  // One bot at work, and nothing queued behind it.
  await expect(activity).toHaveCount(1)
  await expect(log).not.toContainText('Queued')

  // Typed "stop" goes to the turn that is running, without asking which.
  const field = page.getByRole('textbox', { name: 'Message', exact: true })
  await field.fill('stop')
  await field.press('Enter')
  await expect.poll(stops).toEqual(['r2', 'r1'])
  await expect(page.getByRole('dialog')).toHaveCount(0)

  await reset()
  move('seen')
  await expect(mine).toHaveText([...sent, third.text])
  await expect(line).toHaveCount(0)
  await expect(log).not.toContainText('Seen while working')
  await expect(activity).toHaveCount(1)
  // Its own empty reply is not drawn.
  await expect(log.locator('article.theirs')).toHaveCount(1)

  move('answered')
  await expect(log).toContainText('Drafted. I have not sent it.')
  await expect(activity).toHaveCount(0)
  await expect(line).toHaveCount(0)
  await expect(mine).toHaveText([...sent, third.text])
  await expect(log.locator('article.theirs')).toHaveCount(1)
  expect(await log.locator('article').evaluateAll((rows) => rows.map((r) => r.classList.contains('mine')))).toEqual([
    true,
    true,
    true,
    false,
  ])
  // Stored delivery marks should not add a receipt when reopening the chat.
  await page.reload()
  await expect(mine).toHaveText([...sent, third.text])
  await expect(log).toContainText('Drafted. I have not sent it.')
  await expect(log).not.toContainText('Seen while working')
  await expect(line).toHaveCount(0)
  if (process.env.RGOS_SHOT) await page.screenshot({ path: process.env.RGOS_SHOT })
  console.log('PASS follow-ups stay in order without receipts, Cancel and Stop work, one task and one reply')
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
}
