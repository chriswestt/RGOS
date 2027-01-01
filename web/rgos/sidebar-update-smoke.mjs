// Branded production build, in-memory worker and simulated deployment on loopback.
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { expect, webkit } from '@playwright/test'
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
  const { threadId } = await runtime.action({ type: 'createBot', name: 'Alex', order: ['claude'] })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const chat = origin + '/n/' + threadId
  browser = await webkit.launch({ headless: true })
  for (const mode of ['expanded', 'rail', 'phone']) {
    const phone = mode === 'phone'
    const page = await browser.newPage({
      viewport: { width: phone ? 390 : 1100, height: 844 },
      isMobile: phone, hasTouch: phone, reducedMotion: 'reduce', serviceWorkers: 'block',
    })
    page.setDefaultTimeout(7500)
    const errors = []
    page.on('pageerror', (error) => errors.push(error.message))
    let pending = false
    let loads = 0
    await page.route('**/*', (route) => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin !== origin) return route.abort()
      if (req.isNavigationRequest()) {
        loads++
        pending = false
      }
      if (pending && url.pathname === '/' && url.searchParams.has('fresh')) {
        return route.fulfill({
          contentType: 'text/html',
          body: '<script type="module" src="/assets/qa-build.js"></script>',
        })
      }
      if (url.pathname === '/assets/qa-build.js')
        return route.fulfill({ contentType: 'application/javascript', body: '// Ready' })
      return route.continue()
    })
    await page.goto(chat)
    const draft = 'Unsent notes for ' + mode
    const field = page.locator('.composer textarea')
    await field.fill(draft)
    await expect(page.locator('.dr-saved[aria-busy="false"]')).toHaveText('Draft saved on this device')
    const button = (name) => page.getByRole('button', { name, exact: true })
    if (phone) await button('Conversations').tap()
    if (mode === 'rail') await button('Toggle compact sidebar').click()
    const apps = page.locator('.sb-foot').getByRole('button', { name: 'Connect apps' })
    const update = page.locator('.up-icon')
    await expect(apps).toBeVisible()
    await expect(update).toHaveCount(0)

    // An active input method must prevent both automatic and requested reloads.
    pending = true
    await Promise.all([
      page.waitForResponse(origin + '/assets/qa-build.js'),
      page.evaluate(() => {
        window.dispatchEvent(new Event('compositionstart'))
        window.dispatchEvent(new Event('online'))
      }),
    ])
    await expect(update).toHaveAttribute('data-phase', 'ready', { timeout: 3500 })
    await expect(update).toHaveAccessibleName('Update ready')
    await expect(page.locator('.sb-foot .up-icon svg.lucide-cloud-download')).toBeVisible()
    await expect(update).toBeInViewport({ ratio: 0.99 })
    await expect(apps).toBeInViewport({ ratio: 0.99 })
    // Right of Connect apps in the owner row, immediately above it in the rail.
    const [cloud, connect] = await Promise.all([update.boundingBox(), apps.boundingBox()])
    const rail = mode === 'rail'
    const gap = rail ? connect.y - cloud.y - cloud.height : cloud.x - connect.x - connect.width
    const offset = rail
      ? connect.x + connect.width / 2 - cloud.x - cloud.width / 2
      : connect.y + connect.height / 2 - cloud.y - cloud.height / 2
    expect(gap, mode).toBeGreaterThanOrEqual(0)
    expect(gap, mode).toBeLessThanOrEqual(16)
    expect(Math.abs(offset), mode).toBeLessThan(2)
    if (process.env.RGOS_SCREENSHOTS)
      await page.screenshot({ path: process.env.RGOS_SCREENSHOTS + '/update-' + mode + '.png' })

    if (phone) await update.tap()
    else await update.click()
    await expect(update).toHaveAttribute('data-phase', 'waiting')
    const note = page.locator('.up-status[role="status"] .up-note')
    await expect(note).toHaveText('Finish typing first')
    await expect(note).toBeVisible()
    await expect(note).toBeInViewport({ ratio: 0.99 })
    const finishTyping = () => page.evaluate(() => window.dispatchEvent(new Event('compositionend')))
    if (rail) {
      // A server that goes away between discovery and activation must leave the chat usable.
      await page.route(
        (url) => url.origin === origin && url.searchParams.has('fresh'),
        (route) => route.fulfill({ status: 503, body: 'Restarting' }),
        { times: 1 },
      )
      await finishTyping()
      await expect(update).toHaveAttribute('data-phase', 'failed')
      await expect(note).toHaveText('Can’t reach the server. Try again.')
    }
    expect(loads).toBe(1)
    await expect(field).toHaveValue(draft)
    await Promise.all([page.waitForEvent('load'), rail ? update.click() : finishTyping()])
    await expect(page).toHaveURL(chat)
    await expect(field).toHaveValue(draft)
    await expect(update).toHaveCount(0)
    expect(loads).toBe(2)
    expect(errors).toEqual([])
    await page.close()
  }
  console.log('PASS sidebar update beside Connect apps, safe retry and draft recovery on desktop, rail and phone.')
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
}
