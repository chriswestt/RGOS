// Storage pressure in a real browser using only synthetic private chats.
import { fileURLToPath } from 'node:url'
import { chromium, expect, webkit } from '@playwright/test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'
import { PROVIDERS } from '../../rgos/server/providers.mjs'
const wk = process.env.RGOS_WEBKIT === '1'
const runtime = createRuntime({
  path: ':memory:',
  memoryOptions: { env: {} },
  availability: async () => Object.fromEntries(PROVIDERS.map((p) => [p, { ready: true }])),
  runWithFallback: async () => assert.fail('No send'),
})
const server = createApp({
  runtime,
  push: { publicKey: null },
  subscribe: () => () => {},
  dist: process.env.RGOS_TEST_DIST ?? fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const host = 'http://127.0.0.1:' + server.address().port
let browser
try {
  const chats = []
  for (let i = 1; i <= 41; i++)
    chats.push((await runtime.action({ type: 'createBot', name: 'Team ' + i, order: PROVIDERS })).threadId)
  browser = await (wk ? webkit.launch() : chromium.launch({ headless: true }))
  const page = await browser.newPage({ viewport: { width: 1280, height: 812 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(7000)
  const problems = [],
    payloads = []
  page.on('pageerror', (e) => problems.push(e.message))
  await page.route('**/*', async (r) => {
    const req = r.request()
    if (req.method() === 'POST') payloads.push(new URL(req.url()).pathname)
    if (new URL(req.url()).origin !== host) return r.abort()
    return r.continue()
  })
  const text = page.getByRole('textbox', { name: 'Message', exact: true })
  const button = (name, base = page) => base.getByRole('button', { name, exact: true })
  const open = async (i) => {
    await page.goto(host + '/n/' + chats[i])
    await expect(text).toHaveValue('')
  }
  await open(0)
  await button('Settings').first().click()
  const toggle = page.getByRole('switch', { name: 'Recover drafts on this device' })
  await toggle.click()
  await expect(page.getByText('0 of 40 drafts')).toBeVisible()
  await page.keyboard.press('Escape')
  for (let i = 0; i < 40; i++) {
    if (i > 0) {
      await button('Team ' + (i + 1), page.locator('.roster')).click()
      await expect(text).toHaveAttribute('placeholder', 'Message Team ' + (i + 1))
    }
    await text.fill('Private note ' + i)
    await expect(text).toHaveValue('Private note ' + i)
    await expect(page.getByText('Draft saved on this device', { exact: true })).toBeVisible()
  }
  await open(40)
  await text.fill('At capacity')
  await expect(page.locator('.dr-strip')).toContainText('storage is full')
  await button('Send').click()
  await expect(button('Send')).toBeEnabled()
  await expect(page.getByText(/storage is full/)).toHaveCount(1)
  await expect(page.locator('.compose-error')).toHaveCount(0)
  await expect(text).toHaveValue('At capacity')
  assert(payloads.every((p) => p === '/api/draft-recovery'))
  await button('Team 1', page.locator('.roster')).click()
  await button('Saved draft').click()
  await button('Restore').click()
  await expect(text).toHaveValue('Private note 0')
  await text.fill('')
  await expect(page.locator('.dr-strip')).toHaveCount(0, { timeout: 3500 })
  await button('Team 41', page.locator('.roster')).click()
  await expect(text).toHaveValue('At capacity')
  await expect(page.getByText('Draft saved on this device', { exact: true })).toBeVisible()
  await expect(page.locator('.compose-error')).toHaveCount(0)
  await open(40)
  await button('Saved draft').click()
  await button('Restore').click()
  await expect(text).toHaveValue('At capacity')
  assert(payloads.every((p) => p === '/api/draft-recovery'))
  assert.equal((await runtime.snapshot()).runs.length, 0)
  assert.deepEqual(problems, [])
  console.log(
    'PASS',
    wk ? 'WebKit' : 'Chrome',
    '40 private copies, 41st blocked without send or eviction, oldest restored and cleared, composer intact, retry saved and recovered.',
  )
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
}
