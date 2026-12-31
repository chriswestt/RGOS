// Production client and real reply contract, with disposable models and database.
import { chromium, expect, webkit } from '@playwright/test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'
import { PROVIDERS } from '../../rgos/server/providers.mjs'

const listeners = new Set()
const runtime = createRuntime({
  path: ':memory:',
  memoryOptions: { env: {} },
  availability: async () => Object.fromEntries(PROVIDERS.map((id) => [id, { ready: true }])),
  runWithFallback: async ([provider]) => ({
    provider,
    text: 'Fixture answer via ' + provider + '.',
    attempts: [],
  }),
  onChange: () => listeners.forEach((fn) => fn()),
})
const server = createApp({
  runtime,
  push: { publicKey: null },
  subscribe(fn) {
    listeners.add(fn)
    return () => listeners.delete(fn)
  },
  dist: process.env.RGOS_TEST_DIST ?? fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
let browser
try {
  const alice = await runtime.action({ type: 'createBot', name: 'Alice', order: PROVIDERS })
  const bob = await runtime.action({ type: 'createBot', name: 'Bob', order: PROVIDERS })
  const group = await runtime.action({
    type: 'createGroup',
    title: 'Project',
    botIds: [alice.botId, bob.botId],
  })
  const source = 'A very specific reference. ' + 'Long line '.repeat(25).trim()
  await runtime.action({ type: 'send', threadId: group.threadId, text: source, requestId: 'fixture-1' })
  await expect.poll(async () => (await runtime.snapshot()).runs[0]?.status).toBe('done')
  const [original, answer] = (await runtime.snapshot()).messages
  const wk = process.env.RGOS_WEBKIT === '1'
  browser = await (wk ? webkit : chromium).launch({ headless: true })
  const page = await browser.newPage({
    viewport: { width: 375, height: 720 },
    hasTouch: true,
    isMobile: true,
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(6000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page
    .context()
    .route('**/*', (route) =>
      new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
    )
  const btn = (name, root = page) => root.getByRole('button', { name, exact: true })
  const menu = (name) => page.getByRole('menuitem', { name, exact: true })
  const article = page.getByRole('article')
  const field = page.getByRole('textbox', { name: 'Message', exact: true })
  const quote = page.getByRole('group', { name: 'Reply reference' })
  const open = async (i) => btn('Message actions', article.nth(i)).tap()
  const reply = async (i) => {
    await open(i)
    await menu('Reply').tap()
  }
  async function capture(name) {
    if (process.env.RGOS_SCREENSHOTS)
      await page.screenshot({
        animations: 'disabled',
        path: process.env.RGOS_SCREENSHOTS + '/reply-' + name + '.png',
      })
    assert(
      await page.evaluate(() =>
        ['html', '.stream', '.send-area', '.composer'].every((s) => {
          const el = document.querySelector(s)
          return el.scrollWidth <= el.clientWidth + 1
        }),
      ),
    )
  }
  const url = origin + '/n/' + group.threadId
  await page.goto(url)
  await reply(0)
  await expect(quote).toContainText('A very specific reference')
  await btn('Conversations').tap()
  await btn('Alice', page.locator('.roster')).tap()
  await expect(quote).toHaveCount(0)
  await field.fill('Other chat draft')
  await page.goBack()
  await btn('Project', page.locator('.roster')).tap()
  await expect(quote).toContainText('A very specific reference')
  await capture('draft')
  await btn('Remove reply').tap()
  await expect(quote).toHaveCount(0)
  await btn('Reply to').tap()
  await menu('Bob').tap()
  await btn('Model for this message').tap()
  await menu('Gemini').tap()
  const text = 'Please clarify.'
  await field.fill(text)
  await reply(1)
  await expect(quote).toContainText('Fixture answer via claude.')
  await btn('Jump to quoted message from Alice', quote).tap()
  await expect(page).toHaveURL(url + '#m-' + answer.id)
  await expect(page.locator('article[aria-current="location"] .msg')).toContainText(answer.text)
  await expect(field).toHaveValue(text)
  const attempts = []
  await page.route('**/api/action', async (route) => {
    attempts.push(route.request().postDataJSON())
    if (attempts.length === 1) {
      await route.fetch()
      return route.abort()
    }
    return route.continue()
  })
  await btn('Send').tap()
  await expect(page.locator('.compose-error')).toBeVisible()
  await expect(quote).toContainText(answer.text)
  await btn('Send').tap()
  await expect(quote).toHaveCount(0)
  await page.unroute('**/api/action')
  assert.equal(attempts.length, 2)
  assert.deepEqual(attempts[0], attempts[1])
  assert.equal(attempts[0].replyTo, answer.id)
  assert.equal(attempts[0].text, text)
  assert.equal(attempts[0].botId, bob.botId)
  assert.equal(attempts[0].model, 'gemini')
  await expect(article).toHaveCount(4)
  const sent = article.nth(2)
  await expect(sent.locator('.msg')).toHaveText(text)
  await expect(btn('Earlier messages in context', sent)).toHaveCount(0)
  await expect(btn('Jump to quoted message from Alice', sent)).toBeVisible()
  await capture('sent')
  await page.reload()
  await btn('Jump to quoted message from Alice', sent).tap()
  await expect(page).toHaveURL(url + '#m-' + answer.id)
  await page.setViewportSize({ width: 1280, height: 800 })
  await reply(0)
  await field.fill('Keep this draft')
  await runtime.action({ type: 'setRecall', runId: original.runId, excluded: true })
  await expect(quote).toContainText('unavailable')
  await expect(btn('Send')).toBeDisabled()
  await open(0)
  await expect(menu('Reply')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await capture('excluded')
  await open(2)
  await expect(menu('Reply')).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(btn('Show source')).toBeVisible()
  await btn('Restore').click()
  await expect(btn('Show source')).toHaveCount(0)
  await expect(field).toHaveValue('Keep this draft')
  await reply(2)
  await expect(quote).toContainText(text)
  await expect(btn('Send')).toBeEnabled()
  await btn('Remove reply').click()
  await expect(field).toHaveValue('Keep this draft')
  // Return to this chat before the in-flight request resolves. A second
  // component must not treat the pending draft as editable or send it twice.
  let release
  const slow = new Promise((resolve) => {
    release = resolve
  })
  const held = page.waitForRequest('**/api/action')
  await page.route('**/api/action', async (route) => {
    await slow
    return route.continue()
  })
  await btn('Send').click()
  await held
  try {
    await btn('Alice', page.locator('.roster')).click()
    await field.fill('Private new draft')
    await btn('Project', page.locator('.roster')).click()
    await expect(field).toHaveValue('Keep this draft')
    await expect(field).toHaveAttribute('readonly', '', { timeout: 1000 })
    await expect(btn('Send')).toBeDisabled()
  } finally {
    release()
  }
  await expect(field).toHaveValue('')
  await expect(article).toHaveCount(6)
  await btn('Alice', page.locator('.roster')).click()
  await expect(field).toHaveValue('Private new draft')
  assert.deepEqual(errors, [])
  console.log(
    'PASS: quoted replies, independent drafts, source links, model and recipient, retry without duplication, recall exclusion and removal.',
  )
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
}
