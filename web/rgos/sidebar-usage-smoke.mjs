// Branded UI and real HTTP routes. Only the subscription clients are stand-ins.
import { expect, webkit } from '@playwright/test'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'

const errors = []
const providers = ['claude', 'chatgpt']
const runtime = createRuntime({
  path: ':memory:',
  memoryOptions: { env: {} },
  availability: async () => ({ claude: { ready: true }, chatgpt: { ready: true } }),
  runWithFallback: async () => {
    errors.push('Unexpected model call')
    throw Error('Unexpected model call')
  },
})
const identities = []
let weeklyOnly = false
const subscriptions = {
  async identity(id) {
    identities.push(id)
    return { email: id + '@example.com', plan: id === 'claude' ? 'Max' : 'Pro' }
  },
  status: () => ({
    canLaunch: false,
    providers: providers.map((id) => ({ id, client: id, installed: true, enabled: true, managed: true })),
  }),
  async usage(id) {
    if (!providers.includes(id)) errors.push('Unexpected usage request for ' + id)
    const checkedAt = Date.now()
    const session = { label: '5 hours', windowMinutes: 300, resetsAt: checkedAt + 192 * 60000 }
    const week = { label: 'Weekly', windowMinutes: 10080, resetsAt: checkedAt + 3 * 86400000 }
    const windows = id === 'claude'
      ? [
          { ...session, usedPercent: 38 },
          { ...week, usedPercent: 62 },
          { ...week, label: 'Weekly · Fable', usedPercent: 91 },
        ]
      : [
          ...(!weeklyOnly ? [{ ...session, usedPercent: 24 }] : []),
          { ...week, usedPercent: 47 },
        ]
    return { checkedAt, windows }
  },
}
const server = createApp({
  runtime,
  subscriptions,
  push: { publicKey: null },
  subscribe: () => () => {},
  dist: process.env.RGOS_TEST_DIST ?? fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
})

let browser
try {
  const { threadId } = await runtime.action({ type: 'createBot', name: 'River', order: providers })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  browser = await webkit.launch({ headless: true })
  for (const mode of ['expanded', 'rail', 'phone']) {
    const phone = mode === 'phone'
    const context = await browser.newContext({
      viewport: phone ? { width: 320, height: 640 } : { width: 1200, height: 800 },
      isMobile: phone,
      hasTouch: phone,
      locale: 'en-US',
      colorScheme: phone ? 'dark' : 'light',
      serviceWorkers: 'block',
      reducedMotion: 'reduce',
    })
    await context.route('**/*', (route) => {
      if (new URL(route.request().url()).origin === origin) return route.continue()
      errors.push('Unexpected external request')
      return route.abort()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(7500)
    page.on('pageerror', (error) => errors.push(error.message))
    identities.length = 0
    weeklyOnly = mode === 'rail'
    await page.goto(origin + '/n/' + threadId)
    const button = (name) => page.getByRole('button', { name, exact: true })
    if (phone) await button('Conversations').tap()
    if (mode === 'rail') await button('Toggle compact sidebar').click()
    await expect(page.locator('.workspace.expanded')).toHaveCount(mode === 'rail' ? 0 : 1)

    const usage = page.locator('.roster .sidebar-usage')
    const panel = page.locator('.usage-popover')
    await expect(usage.locator('button[data-provider]')).toHaveCount(2)
    await expect(panel).toBeHidden()
    expect(identities).toEqual([])
    for (const id of providers) {
      const trigger = usage.locator('button[data-provider="' + id + '"]')
      await expect(trigger).toBeInViewport({ ratio: 0.99 })
      await expect(trigger).toHaveAccessibleName(/\S/)
      if (phone) await trigger.tap()
      else if (mode === 'rail') await trigger.click()
      else await trigger.hover()
      await expect(panel).toBeVisible()
      await expect(panel).toHaveRole('dialog')
      const claude = id === 'claude'
      await expect(panel).toContainText(claude ? 'Claude Code' : 'Codex')
      if (claude || !weeklyOnly) await expect(panel).toContainText('Session (5h)')
      else await expect(panel).not.toContainText('Session (5h)')
      await expect(panel).toContainText('Weekly')
      await expect(panel).toContainText(id + '@example.com')
      await expect(panel).toContainText(claude ? 'Max' : 'Pro')
      const fractions = await trigger.locator('.quota-fill').evaluateAll((rings) => rings.map((ring) =>
        Math.round(parseFloat(ring.getAttribute('stroke-dasharray')) / (2 * Math.PI * Number(ring.getAttribute('r'))) * 100),
      ))
      expect(fractions).toEqual(claude ? [38, 62] : weeklyOnly ? [47] : [24, 47])
      if (claude) await expect(panel).toContainText('Weekly · Fable')
      else await expect(panel).not.toContainText('Fable')
      for (const value of claude ? [38, 62, 91] : weeklyOnly ? [47] : [24, 47]) await expect(panel).toContainText(value + '%')
      await expect(panel).toBeInViewport({ ratio: 0.999 })
      // The popup must leave both meters available for a direct switch.
      const box = await panel.boundingBox()
      for (const peer of await usage.locator('button[data-provider]').all()) {
        const other = await peer.boundingBox()
        expect(box.x >= other.x + other.width || box.x + box.width <= other.x ||
          box.y >= other.y + other.height || box.y + box.height <= other.y).toBe(true)
      }
      const overflow = await panel.evaluate((node) => node.scrollWidth - node.clientWidth)
      expect(overflow, mode + ' ' + id + ' horizontal overflow').toBeLessThanOrEqual(1)
      if (process.env.RGOS_SCREENSHOTS)
        await page.screenshot({
          path: process.env.RGOS_SCREENSHOTS + '/sidebar-usage-' + mode + '-' + id + '-webkit.png',
          animations: 'disabled',
        })
      await page.keyboard.press('Escape')
      await expect(panel).toBeHidden()
      if (phone) await expect(page.locator('.workspace.drawer-open')).toBeVisible()
    }
    await page.locator('.sb-profile').click()
    const profile = page.locator('.profile-usage')
    await expect(profile.locator('[data-provider]')).toHaveCount(2)
    const meter = profile.locator('[data-provider="claude"]')
    await expect(meter.locator('.quota-track')).toHaveCount(2)
    if (phone) await meter.tap()
    else await meter.hover()
    await expect(panel).toBeVisible()
    await expect(panel).toContainText('Weekly · Fable')
    await expect(panel).toContainText('claude@example.com')
    if (process.env.RGOS_SCREENSHOTS)
      await page.screenshot({
        path: process.env.RGOS_SCREENSHOTS + '/profile-' + mode + '.png',
        animations: 'disabled',
      })
    await panel.locator('.quota-link').click()
    await expect(page.locator('.pu-plan').first()).toBeVisible()
    await context.close()
  }
  expect(errors).toEqual([])
  console.log('PASS  Sidebar usage on hover, click and tap in WebKit, including compact and 320px layouts.')
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
}
