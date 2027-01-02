// Standalone production UI check. Only the disposable fixture worker can be reached.
import { expect, webkit } from '@playwright/test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'

const listeners = new Set()
const refresh = () => listeners.forEach((fn) => fn())
const chatgpt = [
  { id: 'gpt-5.6-sol', label: 'GPT-5.6 Sol', default: true, fast: true,
    efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], defaultEffort: 'medium' },
  { id: 'gpt-5.6-terra', label: 'GPT-5.6 Terra', fast: true, efforts: ['medium', 'high'], defaultEffort: 'medium' },
  ...Array.from({ length: 8 }, (_, i) => ({ id: 'gpt-5.' + i, label: 'Fixture ' + (i + 1) })),
]
const providers = {
  chatgpt: { ready: true, models: chatgpt },
  claude: { ready: true, models: [{ id: 'claude-sonnet-4', label: 'Claude Sonnet 4', default: true, efforts: ['low', 'high'] }] },
  gemini: { ready: false, models: [{ id: 'offline', label: 'Offline', default: true }] },
  grok: { ready: true },
}
const runtime = createRuntime({
  path: ':memory:',
  memoryOptions: { env: {} },
  onChange: refresh,
  availability: async () => structuredClone(providers),
  runWithFallback: async ([provider]) => ({ provider, text: 'Received.' }),
})
const server = createApp({
  runtime,
  subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
  push: { publicKey: null },
  dist: process.env.RGOS_TEST_DIST ?? fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
})
let browser
try {
  const { threadId } = await runtime.action({
    type: 'createBot', name: 'Design', order: ['chatgpt', 'claude', 'gemini'],
    appearance: { version: null, confirmed: true, color: '#3064d8', shape: 'Rounded', letters: 'DC' },
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  browser = await webkit.launch()
  for (const width of [1150, 320]) {
    const phone = width === 320
    const page = await browser.newPage({
      isMobile: phone, hasTouch: phone, serviceWorkers: 'block', viewport: { width, height: phone ? 568 : 770 },
    })
    const tap = (button) => phone ? button.tap() : button.click()
    const errors = [], sends = []
    page.setDefaultTimeout(6500)
    page.on('pageerror', (error) => errors.push(error.message))
    await page.route('**/*', (route) => {
      const req = route.request(), url = new URL(req.url())
      if (url.origin !== origin) return route.abort()
      if (url.pathname === '/api/action' && req.postDataJSON().type === 'send') sends.push(req.postDataJSON())
      return route.continue()
    })
    await page.goto(origin + '/n/' + threadId)
    const field = page.locator('.composer textarea')
    const trigger = page.getByRole('button', { name: 'Model for this message' })
    const picker = page.locator('.model-menu')
    const search = picker.getByRole('searchbox')
    const tab = (name) => picker.getByRole('tab', { name, exact: true })
    const button = (name) => picker.getByRole('button', { name, exact: true })
    const effort = picker.getByRole('slider')
    const fast = button('Fast')
    await tap(trigger)
    await expect(picker.getByRole('tab')).toHaveCount(3)
    await expect(tab('ChatGPT')).toHaveAttribute('aria-selected', 'true')
    await expect(picker).not.toContainText(/Compare models|Connect subscriptions|Offline/)
    if (phone) await expect(search).not.toBeFocused()
    else await expect(search).toBeFocused()
    await expect(picker.locator('[aria-current=true]')).toHaveAccessibleName('GPT-5.6 Sol')
    await expect(effort).toHaveAttribute('aria-valuetext', 'Medium')
    await effort.press('End')
    await expect(effort).toHaveAttribute('aria-valuetext', 'Ultra')
    await expect(picker.locator('kbd')).toHaveCount(9)
    const rect = await picker.boundingBox()
    assert(rect.x >= 0 && rect.x + rect.width <= width && rect.y >= 0 && rect.y + rect.height <= (phone ? 568 : 770))
    const track = await picker.locator('.model-track').boundingBox()
    assert(track.width >= 260 && track.height === 24 && track.y > (await fast.boundingBox()).y + 30)
    const labels = await picker.locator('kbd').evaluateAll((all) => all.map((el) => el.getBoundingClientRect().right))
    assert.equal(new Set(labels).size, 1)
    if (!phone) await picker.hover({ position: { x: 2, y: 2 } })
    if (process.env.RGOS_SCREENSHOTS)
      await picker.screenshot({ path: process.env.RGOS_SCREENSHOTS + '/picker-' + width + '.png', animations: 'disabled' })
    await tap(fast)
    await expect(fast).toHaveAttribute('aria-pressed', 'true')
    await tap(button('Favorite GPT-5.6 Terra'))
    await tap(tab('Favorites'))
    await expect(button('GPT-5.6 Terra')).toBeVisible()
    await expect(button('GPT-5.6 Sol')).toHaveCount(0)
    await tap(tab('ChatGPT'))
    await search.fill('NOMATCH')
    await expect(picker).toContainText('No matching models')
    await search.fill('terra')
    await expect(picker.locator('.model-choice')).toHaveCount(1)
    await search.press('ArrowDown')
    await expect(button('GPT-5.6 Terra')).toBeFocused()
    await page.keyboard.press('Control+1')
    await expect(picker).toHaveCount(0)
    await expect(trigger).toHaveText('GPT-5.6 Terra')
    await tap(trigger)
    await expect(fast).toHaveAttribute('aria-pressed', 'false')
    await expect(effort).toHaveAttribute('aria-valuetext', 'Medium')
    await tap(fast)
    await effort.press('End')
    await page.keyboard.press('Escape')
    await expect(trigger).toBeFocused()
    await field.fill('Test a saved selection ' + width)
    await expect(page.getByText('Draft saved on this device', { exact: true })).toBeVisible()
    await page.reload()
    await expect(trigger).toHaveText('GPT-5.6 Terra')
    await tap(trigger)
    await expect(button('Favorite GPT-5.6 Terra')).toHaveAttribute('aria-pressed', 'true')
    await expect(fast).toHaveAttribute('aria-pressed', 'true')
    await expect(effort).toHaveAttribute('aria-valuetext', 'High')
    await page.keyboard.press('Escape')
    await tap(page.locator('.composer').getByRole('button', { name: 'Send', exact: true }))
    await expect.poll(() => sends.length).toBe(1)
    assert.equal(sends[0].model, 'chatgpt')
    assert.deepEqual(sends[0].modelOptions, { variant: 'gpt-5.6-terra', fast: true, effort: 'high' })
    await expect(field).toHaveValue('')
    await tap(trigger)
    await expect(button('GPT-5.6 Sol')).toHaveAttribute('aria-current', 'true')
    await tap(fast)
    await tap(fast)
    await page.keyboard.press('Escape')
    await field.fill('Use standard speed ' + width)
    await tap(page.locator('.composer').getByRole('button', { name: 'Send', exact: true }))
    await expect.poll(() => sends.length).toBe(2)
    assert.deepEqual(sends[1].modelOptions, { variant: 'gpt-5.6-sol', fast: false })
    await expect(field).toHaveValue('')
    await tap(trigger)
    await tap(tab('Claude'))
    await tap(button('Claude Sonnet 4'))
    await tap(trigger)
    await expect(effort).toHaveAttribute('aria-valuetext', 'Auto')
    await expect(fast).toHaveCount(0)
    providers.claude.ready = false
    providers.chatgpt.ready = false
    refresh()
    await expect(picker).toContainText('No connected models available.')
    await expect(picker.locator('.provider-logo')).toHaveCount(0)
    await expect(picker).not.toContainText(/Compare models|Connect subscriptions/)
    providers.claude.ready = true
    providers.chatgpt.ready = true
    refresh()
    await expect(tab('Claude')).toBeVisible()
    await expect(tab('ChatGPT')).toBeVisible()
    await page.close()
    assert.deepEqual(errors, [])
  }
  console.log('PASS connected model tabs, favorites, search, shortcuts, tuning, saved drafts, reset and live disconnects.')
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
}
