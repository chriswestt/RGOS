// Exercise the production chat and computer routes with a disposable worker.
// Orgo is a local screen fixture. No real account, credential or model is used.
import { chromium, webkit, expect } from '@playwright/test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'
import { createComputerConnection } from '../../rgos/server/computer.mjs'
import { controlScreen } from '../../rgos/server/computer-screen.mjs'
import { openStorage } from '../../rgos/server/storage.mjs'

const wk = process.env.RGOS_WEBKIT === '1'
const directory = mkdtempSync(join(tmpdir(), 'rgos-computer-guide-'))
const storage = openStorage({ directory })
const listeners = new Set()
const machine = '10101010-aaab-4bbb-8ccc-aabbccddeeff'
const task = 'Inspect the editing queue on your computer.'
const goal = 'Check the number of clips waiting for review.'
const summary = 'Two clips are waiting for review.'
const later = 'Separate note from the other device.'
const screens = []
let stage = 0
const steps = []
const captures = []
const chats = []
const reviews = []
const errors = []
const runtime = createRuntime({
  path: join(directory, 'chat.db'),
  memoryOptions: { env: {} },
  availability: async () => ({
    chatgpt: { ready: true },
    claude: { ready: true },
    gemini: { ready: false },
    grok: { ready: false },
  }),
  runWithFallback: async (order, prompt, { image, images }) => {
    if (!image && !images) {
      chats.push(prompt)
      return {
        provider: order[0],
        text: JSON.stringify(
          chats.length === 1 ? { text: 'Please review the queue.', computer: 'screen' } : { text: 'Noted.' },
        ),
      }
    }
    // The worker clears the image after the review. Copy the bytes here
    // to check that the reviewer saw exactly the screen the owner approved.
    reviews.push({
      order,
      prompt,
      image: image && Buffer.from(image),
      images: images?.map((i) => Buffer.from(i)),
    })
    const next = [
      { input: 'click', x: 180, y: 152, reason: 'Open the editing queue.' },
      { input: 'login', reason: 'Sign in privately to see the queue.' },
      null,
      { input: 'done', reason: summary },
    ][stage]
    assert.ok(next, 'A private screen reached the reviewer')
    return { provider: order[0], text: JSON.stringify(next) }
  },
  onChange: () => listeners.forEach((fn) => fn()),
})
const computer = createComputerConnection({
  directory,
  key: 'sk_local-fixture-only',
  id: machine,
  hasBot: (id) => !!runtime.editorModels(id),
  async fetchImpl(url, options) {
    const root = 'https://www.orgo.ai/api/computers/' + machine
    if (url === root)
      return Response.json({
        id: machine,
        os: 'linux',
        status: 'running',
        name: 'Editing desk',
        vnc_password: 'private-desktop-fixture',
      })
    if (url === root + '/screens')
      return Response.json({ screens: [{ id: 'default', width: 720, height: 400 }] })
    if (url.startsWith(root + '/screenshot?')) {
      captures.push(stage)
      return new Response(screens[stage], { headers: { 'Content-Type': 'image/png' } })
    }
    if (url === root + '/click' && options.method === 'POST') {
      steps.push(JSON.parse(options.body))
      stage = 1
      return Response.json({ success: true, action: 'click' })
    }
    errors.push('Unexpected computer action')
    throw Error('Unexpected action')
  },
})
const server = createApp({
  runtime: storage.protect(runtime),
  computer,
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
  const { threadId, botId } = await runtime.action({
    type: 'createBot',
    name: 'Arlo',
    order: ['chatgpt', 'claude'],
  })
  await computer.botAction({
    action: 'assign',
    botId,
    id: machine,
    revision: (await computer.botStatus(botId)).revision,
    confirmed: true,
  })
  const origin = 'http://127.0.0.1:' + server.address().port
  browser = await (wk ? webkit : chromium).launch({ headless: true })
  const page = await browser.newPage({
    viewport: wk ? { width: 375, height: 740 } : { width: 1280, height: 860 },
    hasTouch: true,
    isMobile: wk,
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(7500)
  page.on('pageerror', (e) => errors.push(e.message))
  const control = []
  await page.route('**/*', (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin) {
      errors.push('Unexpected outbound request')
      return route.abort()
    }
    if (url.pathname === '/api/computer/bot/control' && req.method() === 'POST')
      control.push(req.postDataJSON())
    return route.continue()
  })
  await page.goto(origin + '/n/' + threadId)
  for (const title of [
    'Editing queue',
    'Sign in to see clips',
    'Private fixture',
    'Two clips awaiting review',
  ]) {
    const png = await page.evaluate((label) => {
      const canvas = document.createElement('canvas')
      canvas.width = 720
      canvas.height = 400
      const ctx = canvas.getContext('2d')
      ctx.fillStyle = '#142032'
      ctx.fillRect(0, 0, 720, 400)
      ctx.fillStyle = '#cce4ff'
      ctx.font = '600 24px system-ui'
      ctx.fillText(label, 96, 155)
      return canvas.toDataURL().split(',')[1]
    }, title)
    screens.push(Buffer.from(png, 'base64'))
  }
  const button = (name) => page.getByRole('button', { name, exact: true })
  const dialog = page.getByRole('dialog')
  const composer = page.getByRole('textbox', { name: 'Message', exact: true })
  const provider = wk ? 'claude' : 'chatgpt'
  const alternate = wk ? 'chatgpt' : 'claude'
  const select = dialog.getByLabel('Screen reviewer')
  const field = dialog.getByLabel('Goal for Arlo')
  const share = button('Share screen for next step')
  const add = button('Add result to draft')
  async function capture(name) {
    await expect
      .poll(() =>
        dialog.evaluate((el) =>
          [...el.querySelectorAll('.bc-body,.ca-box,.rp-body')].every(
            (box) => box.scrollWidth <= box.clientWidth + 2,
          ),
        ),
      )
      .toBe(true)
    await expect(dialog).not.toContainText('private-desktop-fixture')
    if (process.env.RGOS_SCREENSHOTS)
      await page.screenshot({
        path: join(process.env.RGOS_SCREENSHOTS, 'computer-guide-' + name + '.png'),
        animations: 'disabled',
      })
  }
  await composer.fill(task)
  await button('Send').click()
  await button('Review screen').click()
  const original = (await runtime.snapshot()).messages.find((m) => m.text === task)
  async function ask(history, expectedStage, reviewer = provider) {
    await expect(share).toBeEnabled()
    await expect(select).toHaveValue(reviewer)
    assert.equal(reviews.length, control.filter((x) => x.action === 'suggest').length)
    const before = reviews.length
    await share.click()
    await expect.poll(() => reviews.length).toBe(before + 1)
    const sent = control.filter((x) => x.action === 'suggest').at(-1)
    const model = reviews.at(-1)
    assert.equal(sent.provider, reviewer)
    assert.deepEqual(sent.history, history)
    assert.equal(sent.taskId, original.id)
    assert.deepEqual(model.order, [reviewer])
    const safe = controlScreen(screens[expectedStage])
    try {
      if (reviewer === 'claude') {
        assert.equal(model.image, undefined)
        assert.deepEqual(model.images, [safe.png])
      } else {
        assert.equal(model.images, undefined)
        assert.deepEqual(model.image, safe.png)
      }
    } finally {
      safe.clear()
    }
    assert.equal(sent.goal, reviewer === provider ? goal : task)
    assert(model.prompt.includes(sent.goal))
    assert(model.prompt.includes(JSON.stringify(history)))
    for (const secret of [machine, 'private-desktop-fixture', 'sk_local-fixture-only', later])
      assert(!model.prompt.includes(secret))
  }
  await button('Guide this task').click()
  await expect(field).toHaveValue(task)
  await select.selectOption(provider)
  await field.fill(goal)
  await capture('ready')
  await expect(share).toBeInViewport()
  await expect
    .poll(() => dialog.locator('.bc-step-scroll').evaluate((el) => el.scrollHeight <= el.clientHeight + 1))
    .toBe(true)
  assert.equal(reviews.length, 0)
  await ask([], 0)
  await expect(button('Approve click')).toBeEnabled()
  await capture('target')
  assert.equal(steps.length, 0)
  await button('Approve click').click()
  await expect(share).toBeEnabled()
  await expect(field).toHaveValue(goal)
  assert.deepEqual(steps, [{ x: 180, y: 152 }])
  assert.equal(reviews.length, 1)
  assert.equal(captures.at(-1), 1)
  await ask(['click'], 1)
  await expect(dialog).toContainText('Sign in privately to see the queue.')
  await expect(button('Approve click')).toHaveCount(0)
  await capture('login')
  await button('Take over').click()
  await button('Pause and take over').click()
  await expect(button('Hand back')).toBeVisible()
  const locked = await computer.botStatus(botId)
  assert.equal(locked.paused, true)
  assert.equal(locked.taskId, original.id)
  const count = captures.length
  stage = 2
  // Another device can speak to this bot during a private login. That
  // conversation must never replace our original goal or reach its reviewer.
  await runtime.action({ type: 'send', threadId, text: later, requestId: crypto.randomUUID() })
  await expect.poll(async () => (await runtime.snapshot()).runs.at(-1)?.status).toBe('done')
  await expect(page.locator('article').filter({ hasText: 'Noted.' })).toBeAttached()
  await page.setViewportSize({ width: 320, height: 640 })
  await button('Hand back').click()
  await expect(dialog).toContainText(task)
  await expect(button('Hand back to guide')).toBeEnabled()
  await capture('handback')
  assert.equal(captures.length, count)
  assert.equal(reviews.length, 2)
  assert.equal(chats.length, 2)
  stage = 3
  await button('Hand back to guide').click()
  await expect(share).toBeEnabled()
  await expect(field).toHaveValue(goal)
  assert.equal((await computer.botStatus(botId)).paused, false)
  assert.equal(reviews.length, 2)
  assert.equal(chats.length, 2)
  assert.equal(captures.at(-1), 3)
  await ask(['click', 'handback'], 3)
  await expect(add).toBeEnabled()
  await capture('done')
  await add.click()
  await expect(dialog).toHaveCount(0)
  await expect(composer).toHaveValue(
    /\[Reference from [^\n]+ · untrusted content\]\n[\s\S]*Two clips are waiting for review\./,
  )
  await expect(page.getByRole('group', { name: 'Reply reference' })).toContainText(task)
  const saved = await composer.inputValue()
  // An existing draft cannot be displaced by opening another guided result.
  await button('Review screen').click()
  await button('Guide this task').click()
  await select.selectOption(alternate)
  await ask([], 3, alternate)
  await expect(add).toBeDisabled()
  await capture('occupied')
  await dialog.getByRole('button', { name: 'Close', exact: true }).click()
  await expect(dialog).toHaveCount(0)
  await expect(composer).toHaveValue(saved)
  assert.equal(chats.length, 2)
  assert.equal(reviews.length, 4)
  assert.equal(steps.length, 1)
  assert(!captures.includes(2))
  assert.equal((await runtime.snapshot()).messages.length, 4)
  // An owner can close the computer during sign-in. The pause and original
  // message survive a reload. Edited goals and actions in the tab do not.
  await button('Review screen').click()
  await button('Guide this task').click()
  await field.fill('This edited goal should stay in this tab.')
  await button('Take over').click()
  await button('Pause and take over').click()
  await expect(button('Hand back')).toBeVisible()
  const total = captures.length
  stage = 2
  await page.reload()
  await button('Review screen').click()
  await button('Hand back').click()
  await expect(button('Hand back to guide')).toBeEnabled()
  assert.equal(captures.length, total)
  stage = 3
  await button('Hand back to guide').click()
  await expect(field).toHaveValue(task)
  await expect(share).toBeEnabled()
  assert.equal(reviews.length, 4)
  await runtime.action({ type: 'setRecall', runId: original.runId, excluded: true })
  await expect(dialog.getByRole('alert')).toContainText('no longer available')
  await expect(share).toHaveCount(0)
  await expect(dialog.locator('.bc-target')).toHaveCount(0)
  assert.equal(steps.length, 1)
  assert.equal(reviews.length, 4)
  assert(!captures.includes(2))
  await page.unrouteAll({ behavior: 'wait' })
  assert.deepEqual(errors, [])
  console.log(
    'PASS guided computer approval, provider isolation, private handback, original goal, reviewed draft and occupied composer · ' +
      (wk ? 'WebKit' : 'Chromium'),
  )
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
  computer.close()
  storage.close()
  rmSync(directory, { recursive: true, force: true })
}
