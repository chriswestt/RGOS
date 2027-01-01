// Branded production build, in-memory worker and a simulated deployment on loopback.
// A dictation app types nothing while the owner speaks and pastes the words when he
// stops. The window must not reload in between, or the box is gone when they arrive.
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { chromium, expect, webkit } from '@playwright/test'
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
// Longer than the 15 seconds the updater waits in a window that is in use.
const spoken = 20000
let browser
try {
  const { threadId } = await runtime.action({ type: 'createBot', name: 'Alex', order: ['claude'] })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const chat = origin + '/n/' + threadId
  browser = await (process.env.RGOS_WEBKIT === '0' ? chromium : webkit).launch({ headless: true })
  async function open() {
    const page = await browser.newPage({ viewport: { width: 1100, height: 844 }, reducedMotion: 'reduce', serviceWorkers: 'block' })
    page.setDefaultTimeout(7500)
    const seen = { loads: 0, pending: false, errors: [] }
    page.on('pageerror', (error) => seen.errors.push(error.message))
    await page.route('**/*', (route) => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin !== origin) return route.abort()
      if (req.isNavigationRequest()) {
        seen.loads++
        seen.pending = false
      }
      if (seen.pending && url.pathname === '/' && url.searchParams.has('fresh'))
        return route.fulfill({ contentType: 'text/html', body: '<script type="module" src="/assets/qa-build.js"></script>' })
      if (url.pathname === '/assets/qa-build.js')
        return route.fulfill({ contentType: 'application/javascript', body: '// Ready' })
      // After an update the chat arrives late, so a key can go down before the box is there.
      if (seen.loads > 1 && url.pathname === '/api/state') return setTimeout(() => route.continue().catch(() => {}), 1500)
      return route.continue()
    })
    await page.goto(chat)
    const field = page.locator('.composer textarea')
    await expect(field).toBeVisible()
    // A new version appears on the server, and the window finds it.
    const deploy = async () => {
      seen.pending = true
      await Promise.all([
        page.waitForResponse(origin + '/assets/qa-build.js'),
        page.evaluate(() => window.dispatchEvent(new Event('online'))),
      ])
      await expect(page.locator('.up-icon')).toHaveAttribute('data-phase', 'ready', { timeout: 3500 })
    }
    return { page, field, seen, deploy }
  }

  // 1. The cursor is in the empty box and he speaks: nothing is typed, and nothing reloads.
  {
    const { page, field, seen, deploy } = await open()
    await field.focus()
    expect(await page.evaluate(() => document.hasFocus()), 'the test window is not in front').toBe(true)
    await deploy()
    await page.waitForTimeout(spoken)
    expect(seen.loads, 'the window reloaded while the cursor sat in the box').toBe(1)
    await expect(field).toBeFocused()
    // The words arrive, as a paste does.
    await page.keyboard.insertText('Spoken words')
    await expect(field).toHaveValue('Spoken words')
    await field.fill('')
    // He goes to another app. The window updates there, unseen, and the cursor is back
    // in the box even though a dictation key goes down while the page comes up.
    const loaded = page.waitForEvent('domcontentloaded', { timeout: 15000 })
    await page.evaluate(() => {
      document.hasFocus = () => false
    })
    await loaded
    await expect(field).toHaveCount(0)
    await page.evaluate(() => window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Control' })))
    await expect(field).toBeFocused()
    await expect(page).toHaveURL(chat)
    await expect(page.locator('.up-icon')).toHaveCount(0)
    expect(seen.loads).toBe(2)
    expect(seen.errors).toEqual([])
    await page.close()
    console.log('PASS a cursor in the box holds the update back, and it is back in the box after the window updated')
  }

  // 2. A push-to-talk key is held, wherever the cursor is.
  {
    const { page, field, seen, deploy } = await open()
    await field.evaluate((el) => el.blur())
    await page.keyboard.down('Control')
    await deploy()
    await page.waitForTimeout(spoken)
    expect(seen.loads, 'the window reloaded while a dictation key was held').toBe(1)
    const loaded = page.waitForEvent('load', { timeout: 15000 })
    await page.keyboard.up('Control')
    await loaded
    expect(seen.loads).toBe(2)
    expect(seen.errors).toEqual([])
    await page.close()
    console.log('PASS a held modifier key holds the update back until it is let go')
  }

  // 3. Nobody is writing: the window still updates by itself, as before.
  {
    const { page, field, seen, deploy } = await open()
    await field.evaluate((el) => el.blur())
    const loaded = page.waitForEvent('load', { timeout: 30000 })
    await deploy()
    await loaded
    await expect(page).toHaveURL(chat)
    expect(seen.loads).toBe(2)
    expect(seen.errors).toEqual([])
    await page.close()
    console.log('PASS an idle window with no cursor in a box still updates by itself')
  }
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
}
