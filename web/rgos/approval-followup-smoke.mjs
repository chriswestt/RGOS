// In-memory approval cards with a deliberately slow POST and stale snapshot.
// No provider, payment, browser account or external request.
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { expect, webkit } from '@playwright/test'
import { createApp } from '../../rgos/server/http.mjs'

const id = () => crypto.randomUUID()
const bot = { id: id(), name: 'Nova', instructions: '', order: ['claude'] }
const thread = { id: id(), title: bot.name, group: false, botIds: [bot.id], updatedAt: Date.now() }
const runs = []
const messages = []
function reply(text, status, extra) {
  const base = { threadId: thread.id, createdAt: Date.now() + runs.length, status }
  const run = { ...base, id: id(), ...extra }
  const message = { ...base, id: id(), runId: run.id, text, botId: bot.id, provider: 'claude' }
  runs.push(run)
  messages.push(message)
  return { run, message }
}
const approve = reply('Review the renewal.', 'done').message
const decline = reply('Review the add-on.', 'done').message
approve.approval = { status: 'pending', summary: 'Renew plan', details: 'One year' }
decline.approval = { status: 'ready', summary: 'Buy add-on', details: 'One month' }
const sent = []
const listeners = new Set()
let release
let changed
let cursor = 0
function publish(only) {
  changed = only
  cursor++
  listeners.forEach((notify) => notify())
}
const server = createApp({
  runtime: {
    snapshot: async (since) => {
      const delta = !!since && !!changed
      return {
        bots: [bot], threads: [thread], providers: { claude: { ready: true } }, routines: [],
        cursor: String(cursor), delta,
        runs: delta ? [changed.run] : runs,
        messages: delta ? [changed.message] : messages,
      }
    },
    async action(payload) {
      sent.push(payload)
      await new Promise((resolve) => { release = resolve })
      return {}
    },
  },
  push: { publicKey: null },
  subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
  dist: process.env.RGOS_TEST_DIST ?? fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
})
let browser
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  browser = await webkit.launch({ headless: true })
  const page = await browser.newPage({ serviceWorkers: 'block' })
  page.setDefaultTimeout(5000)
  await page.route('**/*', (route) => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  await page.goto(origin + '/n/' + thread.id)
  const log = page.getByRole('log')
  const card = (m) => log.getByRole('region', { name: 'Approval request' }).filter({ hasText: m.approval.summary })
  const status = (m) => card(m).getByRole('status')
  const clear = async () => {
    await expect(page.locator('.paused, .rs-wait, .ct-controls, .ct-trigger, .typing-tools')).toHaveCount(0)
    await expect(page.locator('[aria-description*="paused task" i], [title*="paused task" i]')).toHaveCount(0)
    await expect(page.locator('body')).not.toContainText(/paused tasks?/i)
    await expect(page.getByRole('button', { name: 'Current tasks' })).toHaveCount(0)
  }
  async function decide(m, name, label, type) {
    const button = card(m).getByRole('button', { name, exact: true })
    await expect(button).toBeEnabled()
    const count = sent.length
    if (type === 'approveRequest') await button.evaluate((el) => { el.click(); el.click() })
    else await button.click()
    await expect(status(m)).toHaveText(label)
    await expect(card(m).getByRole('button')).toHaveCount(0)
    await expect.poll(() => sent.length).toBe(count + 1)
    expect(sent.at(-1)).toEqual({ type, messageId: m.id })
    release()
    await expect(status(m)).toHaveText('Decision sent. Syncing…')
    await expect(card(m).getByRole('button')).toHaveCount(0)
  }
  await expect(status(approve)).toHaveText('Finishing the reply…')
  await expect(card(approve).getByRole('button')).toHaveCount(0)
  approve.approval.status = 'ready'
  publish()
  await page.route('**/api/action', (route) => route.fulfill({
    status: 409, json: { error: 'Could not save the decision.' },
  }), { times: 1 })
  await card(approve).getByRole('button', { name: 'Approve', exact: true }).click()
  await expect(card(approve).getByRole('alert')).toHaveText('Could not save the decision.')
  await decide(approve, 'Approve', 'Approving…', 'approveRequest')
  await expect(card(approve).getByRole('alert')).toHaveCount(0)
  const next = reply('', 'working', { approvalMessageId: approve.id })
  Object.assign(approve.approval, { status: 'done', followUpStatus: 'working', followUpStarted: false })
  publish()
  await expect(status(approve)).toHaveText('Approved. Starting…')
  approve.approval.followUpStarted = true
  publish()
  await expect(status(approve)).toHaveText('Approved. Working on it…')
  // Only the linked run changes. The original card must still refresh.
  for (const [value, text, expected] of [
    ['paused', 'Reconnect to continue.', 'Work paused.'],
    ['error', 'Connection failed.', 'follow-up failed.'],
    ['stopped', 'Stopped.', 'Work stopped.'],
    ['done', 'Renewal confirmed.', 'Follow-up complete.'],
  ]) {
    next.run.status = next.message.status = value
    next.message.text = text
    approve.approval.followUpStatus = value
    publish(next)
    await expect(status(approve)).toContainText(expected)
    await expect(log).toContainText(text)
    await clear()
    if (value === 'paused') {
      await expect(log.getByRole('button', { name: 'Resume', exact: true })).toBeEnabled()
      await expect(log.getByRole('button', { name: 'Stop', exact: true })).toBeEnabled()
      await page.setViewportSize({ width: 390, height: 844 })
      await decide(decline, 'Decline', 'Declining…', 'dismissRequest')
      decline.approval.status = 'dismissed'
      publish()
      await expect(status(decline)).toHaveText('Declined. No action taken.')
      await clear()
    }
  }
  await page.reload()
  await expect(status(approve)).toContainText('Follow-up complete.')
  await expect(status(decline)).toHaveText('Declined. No action taken.')
  await clear()
  expect(sent).toHaveLength(2)
  console.log('PASS approval and decline feedback, double taps, sync, follow-up progress, inline recovery and reload.')
} finally {
  release?.()
  await browser?.close()
  server.closeAllConnections()
  server.close()
}
