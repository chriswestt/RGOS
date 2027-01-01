// A message sent while a bot works: it says it waits, then that it was seen,
// never gets a reply row or a task of its own, and the one reply sits below it.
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
const states = {
  waiting: {
    runs: [run('r1', 'working'), run('r2', 'working', { queued: true })],
    messages: [first, working, second('waiting'), row('a2', 'r2', 1001, '', { ...bot, status: 'working', queued: true })],
  },
  seen: {
    runs: [run('r1', 'working'), run('r2', 'done')],
    messages: [first, working, second('seen'), row('a2', 'r2', 1001, '', bot)],
  },
  answered: {
    runs: [run('r1', 'done'), run('r2', 'done')],
    messages: [
      first,
      row('a1', 'r1', 1, 'Drafted. I have not sent it.', { ...bot, answeredAt: start + 2000 }),
      second('seen'),
    ],
  },
}
let now = 'waiting'
const actions = []
const listeners = new Set()
const server = createApp({
  runtime: {
    ...runtime,
    snapshot: async () => ({ ...(await runtime.snapshot()), cursor: undefined, ...states[now] }),
    action: async (payload) => {
      actions.push(payload)
      return { type: 'run', runId: payload.runId, status: 'stopped' }
    },
  },
  push: { publicKey: null },
  subscribe: (changed) => {
    listeners.add(changed)
    return () => listeners.delete(changed)
  },
  dist: fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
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
  await expect(line).toHaveText('Nova will see this at its next step')
  await expect(line).toHaveRole('status')
  // One bot at work, and nothing queued behind it.
  await expect(activity).toHaveCount(1)
  await expect(log).not.toContainText('Queued')

  // Typed "stop" goes to the turn that is running, without asking which.
  const field = page.getByRole('textbox', { name: 'Message', exact: true })
  await field.fill('stop')
  await field.press('Enter')
  await expect.poll(() => actions.filter((a) => a.type === 'stop').map((a) => a.runId)).toEqual(['r1'])
  await expect(page.getByRole('dialog')).toHaveCount(0)

  move('seen')
  await expect(line).toHaveText('Seen while working')
  await expect(activity).toHaveCount(1)
  // Its own empty reply is not drawn.
  await expect(log.locator('article.theirs')).toHaveCount(1)

  move('answered')
  await expect(log).toContainText('Drafted. I have not sent it.')
  await expect(activity).toHaveCount(0)
  await expect(line).toHaveText('Seen while working')
  await expect(log.locator('article.theirs')).toHaveCount(1)
  expect(await log.locator('article').evaluateAll((rows) => rows.map((r) => r.classList.contains('mine')))).toEqual([
    true,
    true,
    false,
  ])
  // On his side of the chat, just under his message.
  const message = await log.locator('article.mine .bubble').last().boundingBox()
  const note = await line.boundingBox()
  expect(note.y).toBeGreaterThanOrEqual(message.y + message.height - 1)
  const words = await line.evaluate((el) => {
    const range = document.createRange()
    range.selectNodeContents(el)
    return range.getBoundingClientRect().right
  })
  expect(Math.abs(words - (message.x + message.width))).toBeLessThan(4)
  if (process.env.RGOS_SHOT) await page.screenshot({ path: process.env.RGOS_SHOT })
  console.log('PASS a message to a working bot shows waiting then seen, one task, stop hits the running turn, one reply below')
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
}
