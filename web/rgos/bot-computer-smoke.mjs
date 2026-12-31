// Exercise real HTTP, SQLite, origin controls, chat and reviewed screen flow.
// Only Orgo and the subscription runner are simulated.
import { chromium, webkit, expect } from '@playwright/test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import process from 'node:process'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'
import { createAttachments } from '../../rgos/server/attachments.mjs'
import { createComputerConnection } from '../../rgos/server/computer.mjs'
import { openStorage } from '../../rgos/server/storage.mjs'
const wk = process.env.RGOS_WEBKIT === '1'
const directory = mkdtempSync(join(tmpdir(), 'rgos-computer-ui-'))
const storage = openStorage({ directory })
const listeners = new Set(),
  prompts = [],
  suggestions = [],
  steps = [],
  errors = [],
  visits = []
const attachments = createAttachments({
  directory,
  storage: { status: () => ({ freeBytes: 4 * 1024 ** 3 }) },
})
let image,
  suggestionInterrupted = false,
  frames = 0
const machine = '10101010-aaaa-4bbb-8ccc-aabbccddeeff'
const runtime = createRuntime({
  path: join(directory, 'chat.db'),
  attachments,
  memoryOptions: { env: {} },
  availability: async () =>
    Object.fromEntries(
      ['chatgpt', 'claude', 'gemini', 'grok'].map((id) => [id, { ready: id === 'chatgpt' }]),
    ),
  runWithFallback: async (order, prompt, { image, signal }) => {
    if (image && prompt.includes('Owner goal:')) {
      assert.deepEqual(order, ['chatgpt'])
      suggestions.push({ prompt, image: Buffer.from(image) })
      if (prompt.includes('Hold review for takeover')) {
        await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }))
        suggestionInterrupted = true
        throw Error('Cancelled')
      }
      return {
        provider: 'chatgpt',
        text: JSON.stringify({ input: 'click', x: 268, y: 110, reason: 'Inspect the preview.' }),
      }
    }
    prompts.push(prompt)
    return {
      provider: order[0],
      text: image
        ? 'One image received.'
        : prompts.length === 1
          ? JSON.stringify({ text: 'Open YouTube Studio, then take over to sign in.', computer: 'studio' })
          : prompts.length === 2
            ? JSON.stringify({ text: 'Here is the document workspace.', computer: 'drive' })
            : JSON.stringify({ text: 'Here is your next step.', computer: 'login' }),
    }
  },
  onChange: () => listeners.forEach((fn) => fn()),
})
const computer = createComputerConnection({
  directory,
  key: 'sk_only-host-fixture',
  id: machine,
  hasBot: (id) => !!runtime.editorModels(id),
  async fetchImpl(url, options) {
    assert(url.startsWith('https://www.orgo.ai/api/computers/' + machine))
    if (url.endsWith('/screens'))
      return Response.json({ screens: [{ id: 'default', width: 720, height: 400 }] })
    if (url.includes('/screenshot?')) {
      frames++
      return new Response(image, { headers: { 'Content-Type': 'image/png' } })
    }
    if (url.endsWith('/bash')) {
      visits.push(JSON.parse(options.body).command)
      return Response.json({ success: true, action: 'bash', exit_code: 0 })
    }
    if (url.endsWith('/click') || url.endsWith('/scroll')) {
      assert.equal(options.method, 'POST')
      const action = url.split('/').at(-1)
      steps.push({ action, ...JSON.parse(options.body) })
      return Response.json({ success: true, action })
    }
    return Response.json({
      id: machine,
      os: 'linux',
      name: 'Editing desk',
      status: 'running',
      vnc_password: 'never-visible',
    })
  },
})
const server = createApp({
  runtime: storage.protect(runtime),
  computer,
  attachments,
  push: { publicKey: null },
  dist: process.env.RGOS_TEST_DIST ?? fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
  subscribe(fn) {
    listeners.add(fn)
    return () => listeners.delete(fn)
  },
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
let browser
try {
  const { threadId, botId } = await runtime.action({ type: 'createBot', name: 'Arlo', order: ['chatgpt'] })
  const other = await runtime.action({ type: 'createBot', name: 'Casey', order: ['claude'] })
  const origin = 'http://127.0.0.1:' + server.address().port
  browser = await (wk ? webkit.launch() : chromium.launch({ headless: true }))
  const page = await browser.newPage({
    viewport: { width: 1320, height: 900 },
    hasTouch: true,
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(6000)
  page.on('pageerror', (e) => errors.push(String(e)))
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        writeText: async (text) => {
          window.copied = text
        },
      },
    })
  })
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  )
  const btn = (name) => page.getByRole('button', { name, exact: true })
  const field = page.getByRole('textbox', { name: 'Message', exact: true })
  const dialog = page.getByRole('dialog')
  const check = async (name) => {
    await expect
      .poll(() =>
        dialog.evaluate((el) =>
          Array.from(el.querySelectorAll('.bc-body,.ca-box,.rp-body')).every(
            (i) => i.scrollWidth <= i.clientWidth + 2,
          ),
        ),
      )
      .toBeTruthy()
    await expect(dialog).not.toContainText('never-visible')
    if (process.env.RGOS_SCREENSHOTS)
      await page.screenshot({
        path: join(process.env.RGOS_SCREENSHOTS, 'computer-' + name + '.png'),
        animations: 'disabled',
      })
  }
  await page.goto(origin + '/n/' + threadId)
  image = Buffer.from(
    await page.evaluate(() => {
      const c = document.createElement('canvas')
      c.width = 720
      c.height = 400
      const ctx = c.getContext('2d')
      ctx.fillStyle = '#192335'
      ctx.fillRect(0, 0, 720, 400)
      ctx.fillStyle = '#acdeee'
      ctx.font = '600 28px system-ui'
      ctx.fillText('Screen preview · test fixture', 44, 110)
      ctx.fillStyle = '#c8d0e3'
      ctx.font = '20px system-ui'
      ctx.fillText('No account connected', 44, 154)
      return c.toDataURL().split(',')[1]
    }),
    'base64',
  )
  await field.fill('Help me check my YouTube Studio dashboard.')
  await btn('Send').click()
  await btn('Review YouTube Studio visit').click()
  await expect(dialog.getByRole('link', { name: 'Get started with Orgo' })).toHaveAttribute(
    'href',
    'https://www.orgo.ai/start',
  )
  await expect(dialog.getByRole('link', { name: 'Manage Orgo keys' })).toHaveAttribute(
    'href',
    'https://www.orgo.ai/api-keys',
  )
  await dialog.getByLabel('Orgo computer ID').fill(machine)
  await btn('Review assignment').click()
  assert.equal((await computer.botStatus(botId)).assigned, false)
  await btn('Confirm assignment').click()
  await btn('Review visit').waitFor()
  await expect(dialog.getByRole('combobox')).toHaveValue('https://studio.youtube.com/')
  await btn('Review visit').click()
  assert.equal(visits.length, 0)
  await check('confirm')
  await btn('Approve visit').click()
  await btn('Watch every 5s').click()
  const photo = dialog.getByAltText('Arlo computer screen')
  await expect(photo).toBeVisible()
  assert.equal(visits.length, 1)
  assert(visits[0].includes('https://studio.youtube.com/'))
  await check('desktop')
  const viewer = page.getByRole('dialog', { name: 'Arlo computer screen', exact: true })
  const viewButton = (name) => viewer.getByRole('button', { name, exact: true })
  const expandedImage = viewer.getByRole('img', { name: 'Arlo computer screen · Expanded' })
  const viewport = viewer.getByRole('region', { name: 'Screenshot' })
  async function checkViewer(name) {
    await expect(viewer).toContainText('Read-only')
    await expect(viewer).not.toContainText('never-visible')
    await expect(viewButton('Restore preview')).toBeInViewport({ ratio: 1 })
    await expect(viewButton('Fit screen')).toBeInViewport({ ratio: 1 })
    assert(
      await viewer.evaluate(
        (el) => el.scrollHeight <= el.clientHeight + 1 && el.scrollWidth <= el.clientWidth + 1,
      ),
    )
    if (process.env.RGOS_SCREENSHOTS)
      await page.screenshot({
        path: join(process.env.RGOS_SCREENSHOTS, 'computer-' + name + '.png'),
        animations: 'disabled',
      })
  }
  await btn('Expand screen').press('Enter')
  await expect(viewport).toBeFocused()
  await expect(btn('Take over')).toHaveCount(0)
  const watching = await expandedImage.getAttribute('src')
  // Watching continues through expansion. The next snapshot should replace
  // the displayed frame without leaving the viewer or resetting the zoom.
  await page.keyboard.press('1')
  await expect(viewer.getByRole('status')).toHaveText('100%')
  await expect(expandedImage).not.toHaveAttribute('src', watching, { timeout: 10000 })
  await expect(viewButton('Actual size')).toHaveAttribute('aria-pressed', 'true')
  await viewButton('Pause updates').click()
  const lastFrame = await expandedImage.getAttribute('src')
  const held = frames
  await page.keyboard.press('0')
  await expect(viewButton('Fit screen')).toHaveAttribute('aria-pressed', 'true')
  await checkViewer('expanded')
  for (let i = 0; i < 10; i++) {
    await page.keyboard.press('Tab')
    await expect.poll(() => viewer.evaluate((el) => el.contains(document.activeElement))).toBe(true)
  }
  await page.keyboard.press('Escape')
  await expect(viewer).toHaveCount(0)
  await expect(btn('Expand screen')).toBeFocused()
  await expect(photo).toHaveAttribute('src', lastFrame)
  await expect(btn('Watch every 5s')).toBeVisible()
  assert.equal(frames, held)
  assert.equal(visits.length, 1)
  await btn('Review a screen step').click()
  const mark = btn('Mark a target on the main screen')
  await expect(mark).toBeVisible()
  assert.equal(suggestions.length, 0)
  assert.equal(steps.length, 0)
  const goal = dialog.getByLabel('Goal for Arlo')
  await expect(goal).toHaveValue('Help me check my YouTube Studio dashboard.')
  await goal.fill('Inspect the title.')
  await btn('Ask ChatGPT for one step').click()
  await expect(btn('Approve click')).toBeVisible()
  await check('target')
  assert.equal(suggestions.length, 1)
  assert.match(suggestions[0].prompt, /Inspect the title/)
  assert(!suggestions[0].prompt.includes(machine))
  assert(!suggestions[0].prompt.includes('YouTube Studio'))
  assert.equal(steps.length, 0)
  await btn('Approve click').click()
  await expect(goal).toBeVisible()
  assert.deepEqual(steps, [{ action: 'click', x: 268, y: 110 }])
  await mark.press('Enter')
  await mark.press('ArrowRight')
  await btn('Scroll down').click()
  await btn('Approve scroll down').click()
  await expect(goal).toBeVisible()
  assert.deepEqual(steps.at(-1), { action: 'scroll', x: 361, y: 200, direction: 'down', amount: 3 })
  await mark.click()
  await btn('Discard step').click()
  assert.equal(steps.length, 2)
  assert.equal(suggestions.length, 1)
  // The button moved between marking the target and confirming the step.
  // A fresh screenshot must block dispatch independently of the browser.
  const originalImage = image
  await mark.press('Enter')
  image = Buffer.from(
    await page.evaluate(() => {
      const changed = document.createElement('canvas')
      changed.width = 720
      changed.height = 400
      changed.getContext('2d').fillRect(0, 0, 720, 400)
      return changed.toDataURL().split(',')[1]
    }),
    'base64',
  )
  await btn('Approve click').click()
  await expect(dialog.getByRole('alert')).toContainText('screen changed')
  assert.equal(steps.length, 2)
  image = originalImage
  // App switching in the middle of a pending capture must leave no newly
  // rendered screenshot, even if the response was already on its way.
  await page.evaluate(() => {
    const fetch = window.fetch
    window.fetch = async (...args) => {
      const result = await fetch(...args)
      if (String(args[0]) === '/api/computer/bot/control' && JSON.parse(args[1].body).action === 'frame') {
        window.fetch = fetch
        Object.defineProperty(document, 'hidden', { value: true, configurable: true })
        document.dispatchEvent(new Event('visibilitychange'))
        delete document.hidden
        document.dispatchEvent(new Event('visibilitychange'))
      }
      return result
    }
  })
  await btn('Refresh screen').click()
  await expect(dialog.getByRole('alert')).toContainText('Screen hidden')
  await expect(mark).toHaveCount(0)
  await expect(btn('Approve click')).toHaveCount(0)
  await btn('Refresh screen').click()
  await mark.press('Enter')
  // Leave an unapproved target directly from screen review.
  await expect(btn('Approve click')).toBeVisible()
  await btn('Take over').click()
  await expect(btn('Approve click')).toHaveCount(0)
  await expect(mark).toHaveCount(0)
  assert.equal((await computer.botStatus(botId)).paused, false)
  await btn('Cancel').click()
  await btn('Review a screen step').click()
  await mark.waitFor()
  await btn('Back to computer').click()
  await btn('Review a screen step').click()
  await mark.waitFor()
  await goal.fill('Hold review for takeover')
  await btn('Ask ChatGPT for one step').click()
  await expect.poll(() => suggestions.length).toBe(2)
  await btn('Take over').click()
  await btn('Pause and take over').click()
  await expect.poll(() => suggestionInterrupted).toBe(true)
  await expect(dialog.getByRole('link', { name: 'Open Orgo dashboard' })).toHaveAttribute(
    'href',
    'https://www.orgo.ai/start',
  )
  assert((await computer.botStatus(botId)).paused)
  await expect(dialog.getByText('RGOS access paused')).toBeVisible()
  await check('private-desktop')
  assert.equal(await page.evaluate(() => window.copied), undefined)
  await btn('Copy computer ID').click()
  await expect(dialog.getByText('ID copied.')).toBeVisible()
  assert.equal(await page.evaluate(() => window.copied), machine)
  assert.equal(steps.length, 2)
  assert.equal(visits.length, 1)
  await expect(btn('Review a screen step')).toHaveCount(0)
  assert.equal(prompts.length, 1)
  await expect(photo).toHaveCount(0)
  const frozen = frames
  const originalTask = (await computer.botStatus(botId)).taskId
  assert.equal(originalTask, (await runtime.snapshot()).messages.find((m) => !m.botId).id)
  // Another device or a scheduled task can add messages during the login.
  // Reopening from that newer request must still resume the original one.
  await runtime.action({
    type: 'send',
    threadId,
    requestId: crypto.randomUUID(),
    text: 'Where is my document workspace?',
  })
  await expect.poll(async () => (await runtime.snapshot()).runs.at(-1)?.status).toBe('done')
  // Let this tab finish its real SSE refresh before navigating away. The
  // worker can be done while WebKit is still receiving its state response.
  await expect(page.locator('article').filter({ hasText: 'Here is the document workspace.' })).toBeVisible()
  await page.reload()
  await page.setViewportSize({ width: 360, height: 740 })
  await btn('Review Google Drive visit').click()
  await expect(btn('Hand back')).toBeVisible()
  // A new document has no proof from the old confirmation.
  await expect(btn('Open private control')).toHaveCount(0)
  await check('private-phone')
  await btn('Hand back').click()
  await dialog.getByLabel('Continue this task with Arlo').check()
  const note = dialog.getByLabel('Optional progress update')
  for (const text of ['111 222', 'Sign-in code: 111222', 'password = fixture', 'sk_fixture_example']) {
    await note.fill(text)
    await expect(dialog.getByRole('alert')).toContainText('Remove the possible')
    await expect(btn('Hand back and continue')).toBeDisabled()
  }
  assert.equal((await computer.botStatus(botId)).paused, true)
  assert.equal(prompts.length, 2)
  await note.fill('Analytics is open.')
  await expect(btn('Hand back and continue')).toBeEnabled()
  await check('phone')
  assert.equal(frames, frozen)
  await expect(dialog.locator('blockquote')).toHaveText('Help me check my YouTube Studio dashboard.')
  const response = page.waitForRequest(
    (r) => new URL(r.url()).pathname === '/api/action' && r.postDataJSON()?.type === 'send',
  )
  await btn('Hand back and continue').click()
  assert.equal((await response).postDataJSON().replyTo, originalTask)
  await page.getByRole('log').getByText('Here is your next step.', { exact: true }).waitFor()
  assert.equal(prompts.length, 3)
  assert.match(prompts[2], /Analytics is open/)
  assert.match(prompts[2], /Help me check my YouTube Studio/)
  assert(!prompts.join('').includes(machine))
  assert(!(await computer.botStatus(botId)).paused)
  // A bot's login suggestion cannot start a capture, choose an unrelated
  // visit or grant control. The owner must opt in even to see the preview.
  await btn('Review takeover').click()
  await expect(dialog.getByText(/requested a takeover/)).toBeVisible()
  await expect(btn('Review visit')).toHaveCount(0)
  await expect(btn('Show preview')).toHaveCount(0)
  await check('login')
  await btn('Take over').click()
  await btn('Cancel').click()
  await btn('Show computer controls').click()
  assert.equal(frames, frozen)
  assert.equal(visits.length, 1)
  assert.equal(steps.length, 2)
  assert.equal((await computer.botStatus(botId)).paused, false)
  await btn('Show preview').click()
  await photo.waitFor()
  const still = await photo.getAttribute('src')
  const captures = frames
  await page.setViewportSize({ width: 320, height: 650 })
  await btn('Expand screen').tap()
  await expect(expandedImage).toHaveAttribute('src', still)
  await viewButton('Actual size').tap()
  await expect.poll(() => viewport.evaluate((el) => el.scrollWidth)).toBe(720)
  await viewButton('Zoom in').tap()
  await expect(viewer.getByRole('status')).toHaveText('125%')
  await viewport.evaluate((el) => el.scrollTo(35, 0))
  await expect.poll(() => viewport.evaluate((el) => el.scrollLeft)).toBe(35)
  await checkViewer('expanded-phone')
  await viewButton('Zoom out').tap()
  await expect(viewer.getByRole('status')).toHaveText('100%')
  await viewButton('Fit screen').tap()
  await expect.poll(() => viewport.evaluate((el) => el.scrollWidth <= el.clientWidth + 1)).toBe(true)
  await page.setViewportSize({ width: 667, height: 320 })
  await checkViewer('expanded-landscape')
  assert.equal(frames, captures)
  await viewButton('Refresh preview').tap()
  await expect(expandedImage).not.toHaveAttribute('src', still)
  const refreshed = await expandedImage.getAttribute('src')
  await viewButton('Restore preview').tap()
  await expect(viewer).toHaveCount(0)
  await expect(photo).toHaveAttribute('src', refreshed)
  assert.equal(frames, captures + 1)
  assert.equal(prompts.length, 3)
  await page.setViewportSize({ width: 360, height: 740 })
  await btn('Review with bot').click()
  await btn('Send image to ChatGPT').waitFor()
  assert.equal(prompts.length, 3)
  await btn('Send image to ChatGPT').click()
  await page.getByRole('log').getByText('One image received.', { exact: true }).waitFor()
  await page.goto(origin + '/n/' + other.threadId)
  await btn('More actions').click()
  await page.getByRole('menuitem', { name: 'Bot computer' }).click()
  await dialog.getByLabel('Orgo computer ID').fill(machine)
  await btn('Review assignment').click()
  await btn('Confirm assignment').click()
  await expect(dialog.getByRole('alert')).toContainText('another bot')
  assert.deepEqual(errors, [])
  console.log(
    'Bot computer recovery, changed target, hidden capture, cancelled suggestion, private takeover and reviewed continuation passed.',
  )
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
  attachments.close()
  computer.close()
  storage.close()
  rmSync(directory, { recursive: true, force: true })
}
