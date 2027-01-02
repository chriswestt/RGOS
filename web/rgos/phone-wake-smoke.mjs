// Actual WebKit and worker. A disposable login and scripted lifecycle events
// simulate iOS suspension, a vanished request, recovery and access refusal.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { webkit, expect } from '@playwright/test'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'

const runtime = createRuntime({
  path: ':memory:',
  memoryOptions: { env: {} },
  availability: async () => ({ claude: { ready: true } }),
  runWithFallback: async () => { throw Error('Unexpected model call') },
})
const server = createApp({
  runtime,
  push: { publicKey: null },
  subscribe: () => () => {},
  dist: process.env.RGOS_TEST_DIST ?? fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
})
let browser
try {
  const { threadId } = await runtime.action({ type: 'createBot', name: 'Example', order: ['claude'] })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  browser = await webkit.launch({ headless: true })
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true, serviceWorkers: 'block',
  })
  const errors = []
  page.on('pageerror', (error) => errors.push(error.message))
  await page.addInitScript(() => {
    let elapsed = 0, hidden = false
    const now = Date.now
    Date.now = () => now() + elapsed
    Object.defineProperties(document, {
      hidden: { get: () => hidden },
      visibilityState: { get: () => hidden ? 'hidden' : 'visible' },
    })
    window.sleepPhone = () => {
      hidden = true
      document.dispatchEvent(new Event('visibilitychange'))
      window.stream.dispatchEvent(new Event('error'))
      window.stream.dispatchEvent(new MessageEvent('message', { data: 'changed' }))
    }
    window.wakePhone = () => {
      elapsed += 20000
      hidden = false
      document.dispatchEvent(new Event('visibilitychange'))
      window.dispatchEvent(new Event('pageshow'))
      window.dispatchEvent(new Event('online'))
    }
    window.pulse = () => window.stream.dispatchEvent(new MessageEvent('message', { data: 'changed' }))
    const Source = window.EventSource
    window.EventSource = class extends Source {
      constructor(...args) {
        super(...args)
        window.stream = this
      }
    }
    window.sawOffline = false
    new MutationObserver(() => {
      if (document.querySelector('.connection')?.textContent.includes('Offline')) window.sawOffline = true
    }).observe(document, { subtree: true, childList: true, characterData: true })
  })
  const reads = []
  let mode = 'ok', hold, owner = 'A'
  await page.route('**/*', async (route) => {
    const url = new URL(route.request().url())
    if (url.origin !== origin) return route.abort()
    if (url.pathname !== '/api/state') return route.continue()
    const action = mode
    if (action === 'hold' || action === 'drop') mode = 'ok'
    const read = { delta: url.searchParams.has('since'), action }
    reads.push(read)
    if (action === 'drop' || action === 'down') return route.abort('failed')
    if (action === 'deny') return route.fulfill({ status: 503, json: { error: 'Disabled' } })
    const response = await route.fetch()
    const data = await response.json()
    read.compact = !data.bots && !data.routines && !!data.delta
    if (action === 'hold') await hold.promise
    await route.fulfill({ response, json: { ...data, csrf: owner, remote: true, phoneAlerts: false } }).catch(() => {})
  })
  const box = page.locator('.composer textarea')
  const offline = page.getByText(/Offline\. Reconnect to sync/)
  const pulse = () => page.evaluate(() => window.pulse())
  const pending = (count) => expect.poll(() => reads.length).toBeGreaterThanOrEqual(count)
  await page.goto(origin + '/n/' + threadId)
  await expect(box).toBeVisible()
  await pending(2)
  await page.waitForTimeout(250)
  const baseline = reads.length
  await box.fill('Unsent')
  await page.evaluate(() => window.sleepPhone())
  await page.waitForTimeout(200)
  assert.equal(reads.length, baseline, 'a hidden phone should not refresh')
  await page.evaluate(() => window.wakePhone())
  await pending(baseline + 1)
  await page.waitForTimeout(300)
  assert.equal(reads.length, baseline + 1, 'duplicate wake events')
  assert.equal(reads.at(-1).compact, true)
  await expect(box).toHaveValue('Unsent')

  mode = 'drop'
  await pulse()
  await pending(baseline + 3)
  await expect(box).toHaveValue('Unsent')
  await page.waitForTimeout(200)
  mode = 'hold'
  hold = Promise.withResolvers()
  await pulse()
  await pending(baseline + 4)
  await page.evaluate(() => { window.sleepPhone(); window.wakePhone() })
  await pending(baseline + 5)
  hold.resolve()
  await expect(box).toBeVisible()
  await page.waitForTimeout(400)
  assert.equal(await page.evaluate(() => window.sawOffline), false)
  assert.ok(reads.slice(1).every((item) => item.delta), 'unexpected history reload')
  console.log('PASS quiet resume, one foreground refresh, interrupted sync, only deltas after startup')

  const before = reads.length
  owner = 'B'
  await pulse()
  await pending(before + 2)
  assert.equal(reads[before + 1].delta, false, 'changed login requires a new full snapshot')
  await expect(box).toBeVisible()
  await page.waitForTimeout(350)
  mode = 'down'
  await pulse()
  await expect(offline).toBeVisible({ timeout: 6500 })
  await expect(box).toHaveCount(0)
  mode = 'ok'
  await offline.click()
  await expect(box).toBeVisible()
  await page.waitForTimeout(350)
  assert.equal(reads.at(-1).delta, true)
  mode = 'deny'
  await pulse()
  await expect(offline).toBeVisible({ timeout: 2000 })
  await expect(box).toHaveCount(0)
  const stopped = reads.length
  await page.evaluate(() => window.wakePhone())
  await page.waitForTimeout(350)
  assert.equal(reads.length, stopped)
  assert.deepEqual(errors, [])
  console.log('PASS login change, genuine outage, authenticated recovery and immediate access refusal')
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
}
