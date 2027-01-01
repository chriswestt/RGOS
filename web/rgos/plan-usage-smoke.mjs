// Real Settings and HTTP routes, isolated entirely from provider clients and
// owner accounts. The synthetic reader returns only quota windows and times.
import { chromium, webkit, expect } from '@playwright/test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'
import { PROVIDERS } from '../../rgos/server/providers.mjs'

const wk = process.env.RGOS_WEBKIT === '1'
const readings = []
const errors = []
let ready, mode, pending, starts
const runtime = createRuntime({
  path: ':memory:',
  memoryOptions: { env: {} },
  availability: async () => Object.fromEntries(PROVIDERS.map((id) => [id, { ready: ready.has(id) }])),
  runWithFallback: async () => {
    errors.push('Unexpected model call')
    throw Error()
  },
})
const bot = await runtime.action({ type: 'createBot', name: 'River', order: PROVIDERS })
const subscriptions = {
  status: () => ({
    canLaunch: false,
    providers: PROVIDERS.map((id) => ({
      id,
      client: id,
      installed: ready.has(id),
      enabled: ready.has(id),
      managed: true,
      model: '',
      needsModel: false,
      installUrl: 'https://example.invalid/',
    })),
  }),
  async usage(id, refresh) {
    readings.push({ id, refresh })
    if (!ready.has(id)) errors.push('Read a disconnected provider')
    if (refresh && mode === 'hold') await pending.promise
    if (mode === 'empty' && id === 'claude') return { windows: [] }
    if (mode === 'failed' && id === 'claude') throw Error('PRIVATE_FIXTURE_DIAGNOSTIC')
    const short = { label: '5 hours', windowMinutes: 300, resetsAt: starts + 192 * 60000 }
    const week = { label: 'Weekly', windowMinutes: 10080, resetsAt: starts + 3 * 86400000 }
    const windows = {
      claude: [
        { ...short, usedPercent: 38 },
        { ...week, usedPercent: 62 },
      ],
      chatgpt: [
        { ...short, usedPercent: refresh ? 81.5 : 24 },
        { ...week, usedPercent: 47 },
      ],
      gemini: [{ label: 'Daily', usedPercent: 0.02 }],
      grok: [{ label: 'Monthly', usedPercent: 99.99, resetsAt: starts + 23 * 86400000 }],
    }[id]
    return {
      checkedAt: Date.now(),
      windows: [...windows, { label: 'Session', usedPercent: 75, resetsAt: starts - 1 }],
    }
  },
}
const server = createApp({
  runtime: {
    ...runtime,
    async snapshot(since) {
      const data = await runtime.snapshot(since)
      if (mode !== 'chart') return data
      const threadId = bot.threadId
      const botId = data.bots[0].id
      data.routines.push({ id: 'schedule', threadId, title: 'Daily digest', history: [], paused: true })
      if (since) return data
      // Eight requests this week, a bot-only run and an older request.
      for (let i = 0; i < 10; i++) {
        const runId = 'example-' + i
        const createdAt = Date.now() - [0, 1, 1, 3, 3, 3, 4, 5, 5, 9][i] * 86400000
        const info = { threadId, createdAt, status: 'done' }
        data.runs.push({ ...info, id: runId, ...(i === 1 || i === 2 ? { routineId: 'schedule' } : {}) })
        if (i !== 8) data.messages.push({ ...info, id: 'prompt-' + i, runId, text: 'Fixture request' })
        data.messages.push({
          ...info,
          id: runId,
          runId,
          botId,
          provider: i === 0 ? 'chatgpt' : 'claude',
          ...(i === 3 ? { handoffFrom: 'another-bot' } : {}),
          text: 'Fixture reply',
        })
      }
      return data
    },
  },
  subscriptions,
  subscribe: () => () => {},
  dist: process.env.RGOS_TEST_DIST ?? fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
  push: { publicKey: null },
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port
const url = origin + '/n/' + bot.threadId

let browser
async function verify(phone) {
  const theme = phone ? 'dark' : 'light'
  ready = new Set(['claude', 'chatgpt'])
  starts = Date.now()
  readings.length = 0
  mode = 'normal'
  const context = await browser.newContext({
    viewport: phone ? { width: 320, height: 740 } : { width: 1440, height: 950 },
    isMobile: phone,
    hasTouch: phone,
    locale: 'en-US',
    colorScheme: theme,
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
  })
  try {
    await context.addInitScript(
      (theme) => localStorage.setItem('rgos.preferences.v1', JSON.stringify({ theme })),
      theme,
    )
    await context.route('**/*', (route) => {
      const request = route.request()
      const address = new URL(request.url())
      if (address.origin !== origin) {
        errors.push('Unexpected external request')
        return route.abort()
      }
      if (
        mode === 'offline' &&
        address.pathname === '/api/subscriptions/usage' &&
        request.postDataJSON().provider === 'claude'
      )
        return route.fulfill({ status: 503, json: { error: 'PRIVATE_FIXTURE_DIAGNOSTIC' } })
      return route.continue()
    })
    const page = await context.newPage()
    page.setDefaultTimeout(7500)
    // A device with the wrong clock must not hide current windows or
    // repeatedly request fresh samples from the server.
    if (phone)
      await page.addInitScript(() => {
        const actual = Date.now
        Date.now = () => actual() + 5 * 3600000
      })
    page.on('pageerror', (e) => errors.push(e.message))
    const dialog = page.getByRole('dialog')
    const plan = (name) => dialog.getByRole('region', { name: name + ' usage', exact: true })
    const refresh = (name) =>
      plan(name).getByRole('button', { name: 'Refresh ' + name + ' usage', exact: true })
    const week = dialog.locator('.wu')
    const bar = (name) => dialog.getByRole('progressbar', { name, exact: true })
    async function open() {
      const before = readings.length
      await page.goto(url)
      await expect(page.locator('.who strong')).toHaveText('River')
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      const branded = (await page.locator('.sb-foot').count()) > 0
      const prefetch = branded && !phone ? ['chatgpt', 'claude'].filter((id) => ready.has(id)) : []
      await expect.poll(() => readings.slice(before).map(({ id }) => id).sort()).toEqual(prefetch)
      await page.keyboard.press('Control+,')
      await expect(dialog).toHaveAccessibleName(branded && phone ? 'Settings' : 'General')
      if (branded || mode === 'chart') {
        if (branded && phone) await dialog.locator('button[data-tab="Usage"]').tap()
        else await dialog.getByRole('button', { name: 'Usage', exact: true }).click()
        await expect(dialog).toHaveAccessibleName('Usage')
        await expect(week).toBeVisible()
      }
      return branded ? week : dialog.getByRole('heading', { name: 'Setup', exact: true })
    }
    async function checkMeter(name, value, label = String(value)) {
      const node = bar(name)
      await expect(node).toHaveAttribute('aria-valuenow', String(value))
      await expect(node).toHaveAttribute('aria-valuetext', label + '% used')
      await expect(node).toHaveAttribute('aria-valuemin', '0')
      await expect(node).toHaveAttribute('aria-valuemax', '100')
      await expect(node.locator('..')).toContainText(label + '% used')
      const actual = await node.evaluate(
        (el) => (100 * el.firstElementChild.getBoundingClientRect().width) / el.getBoundingClientRect().width,
      )
      assert.ok(Math.abs(actual - value) < 0.2, name + ' rendered ' + actual + ' instead of ' + value)
    }
    async function layout() {
      const overflow = await page.evaluate(async () => {
        await document.fonts.ready
        await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
        const issues = Array.from(
          document.querySelectorAll(
            'html,.rp-popup,.rp-page,.pu-section,.pu-section .rp-card,.pu-line,.pu-meter,.pu-empty,.pu-top h3,.wu,.wu-top',
          ),
        )
          .filter((el) => el.scrollWidth > el.clientWidth + 1)
          .map((el) => [el.className, el.scrollWidth, el.clientWidth])
        // Refresh uses a larger hit area in the card's padded gutter.
        for (const control of document.querySelectorAll('.pu-top > *')) {
          const bounds = control.closest('.rp-card').getBoundingClientRect()
          const rect = control.getBoundingClientRect()
          if (rect.left < bounds.left - 1 || rect.right > bounds.right + 1)
            issues.push([control.tagName, rect.left, rect.right])
        }
        return issues
      })
      assert.deepEqual(overflow, [], theme + ' horizontal overflow')
    }
    const following = await open()
    await expect(dialog.getByRole('progressbar')).toHaveCount(4)
    assert.deepEqual(
      [...readings].sort((a, b) => a.id.localeCompare(b.id)),
      [
        { id: 'chatgpt', refresh: false },
        { id: 'claude', refresh: false },
      ],
    )
    await expect(dialog.locator('.pu-plan')).toHaveCount(2)
    await expect(plan('Claude')).toBeInViewport()
    await expect(bar('Claude Current session · 5 hr')).toBeInViewport()
    assert.ok((await plan('ChatGPT').boundingBox()).y < (await following.boundingBox()).y)
    await checkMeter('Claude Current session · 5 hr', 38)
    await checkMeter('Claude Weekly · All models', 62)
    await checkMeter('ChatGPT 5-hour limit', 24)
    await checkMeter('ChatGPT Weekly limit', 47)
    for (const name of ['Claude', 'ChatGPT']) {
      const times = plan(name).locator('time')
      await expect(times).toHaveCount(2)
      await expect(times.first()).toHaveText(/^Resets in 3 hr 12 min$/)
      await expect(times.last()).toHaveAttribute('datetime', new Date(starts + 3 * 86400000).toISOString())
      const link = plan(name).getByRole('link', { name: 'View ' + name + ' usage' })
      await expect(link).toHaveAttribute('rel', /noopener/)
      await expect(link).toHaveAttribute('target', '_blank')
      await expect(link).toHaveAttribute(
        'href',
        name === 'Claude' ? 'https://claude.ai/settings/usage' : 'https://chatgpt.com/codex/settings/usage',
      )
    }
    await layout()
    if (process.env.RGOS_SCREENSHOTS)
      await page.screenshot({
        path:
          process.env.RGOS_SCREENSHOTS +
          '/plan-usage-' +
          (phone ? 'phone' : 'desktop') +
          (wk ? '-webkit' : '') +
          '.png',
        animations: 'disabled',
      })

    // Recheck just one plan. Leave it in flight to verify the busy state.
    mode = 'hold'
    pending = Promise.withResolvers()
    await refresh('ChatGPT').click()
    await expect(refresh('ChatGPT')).toBeDisabled()
    await expect(refresh('Claude')).toBeEnabled()
    await expect.poll(() => readings.length).toBe(3)
    assert.deepEqual(readings[2], { id: 'chatgpt', refresh: true })
    pending.resolve()
    await checkMeter('ChatGPT 5-hour limit', 81.5)
    await checkMeter('Claude Current session · 5 hr', 38)

    // An unsuccessful probe and a transport outage must never display a
    // stale limit or a made-up zero, or expose provider diagnostics.
    for (const state of ['empty', 'failed', 'offline', 'normal']) {
      mode = state
      await refresh('Claude').click()
      await expect(refresh('Claude')).toBeEnabled()
      if (state === 'normal') await checkMeter('Claude Current session · 5 hr', 38)
      else {
        await expect(plan('Claude')).toContainText(
          state === 'offline' ? 'Couldn’t check usage. Try again.' : 'Claude didn’t report a usage limit.',
        )
        await expect(plan('Claude').getByRole('progressbar')).toHaveCount(0)
      }
      await expect(dialog).not.toContainText('PRIVATE_')
      await checkMeter('ChatGPT 5-hour limit', 81.5)
      await layout()
    }
    assert.deepEqual(readings.slice(3), Array(3).fill({ id: 'claude', refresh: true }))
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    ready = new Set(['gemini', 'grok'])
    await open()
    await checkMeter('Gemini Daily', 0.02, '<0.1')
    await checkMeter('Grok Monthly limit', 99.99, '>99.9')
    await expect(plan('Grok').locator('time')).toHaveText(/^Resets [A-Za-z]+ \d+, \d{4}/)
    await layout()
    await page.keyboard.press('Escape')
    await expect(dialog).toHaveCount(0)
    ready.clear()
    const before = readings.length
    const first = await open()
    await expect(dialog.locator('.pu-section')).toHaveCount(0)
    await expect(first).toBeInViewport()
    await layout()
    assert.equal(readings.length, before)
    await page.keyboard.press('Escape')
    ready = new Set(PROVIDERS)
    mode = 'chart'
    await open()
    await week.scrollIntoViewIfNeeded()
    await expect(dialog).not.toContainText('Fixture')
    await expect(week.locator('.wu-top strong')).toHaveText('8')
    await expect(week.locator('.wu-top')).toContainText('requests')
    const filter = (name) => week.getByRole('button', { name, exact: true })
    async function legend(view, names, counts) {
      await expect(filter(view)).toHaveAttribute('aria-pressed', 'true')
      await expect(week.locator('.wu-legend bdi')).toHaveText(names)
      await expect(week.locator('.wu-legend li > span')).toHaveText(counts)
      await expect(week.locator('.wu-bar i')).toHaveCount(counts.length)
    }
    await legend('By source', ['You', 'Routines'], ['6', '2'])
    await layout()
    if (process.env.RGOS_SCREENSHOTS)
      await page.screenshot({ path: process.env.RGOS_SCREENSHOTS + '/charts-' + theme + '.png' })
    await filter('By bot').click()
    await legend('By bot', ['River'], ['8'])
    await filter('By routine').click()
    await legend('By routine', ['Daily digest'], ['2'])
    await filter('By source').click()
    await legend('By source', ['You', 'Routines'], ['6', '2'])
  } finally {
    pending?.resolve()
    await context.close()
  }
}
try {
  browser = wk ? await webkit.launch({ headless: true }) : await chromium.launch({ headless: true })
  await verify(false)
  await verify(true)
  assert.deepEqual(errors, [])
  console.log(
    'PASS  Settings usage meters, provider isolation, refresh, recovery and weekly requests at desktop and 320px in ' +
      (wk ? 'WebKit' : 'Chrome'),
  )
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
}
