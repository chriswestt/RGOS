// Disposable worker and simulated providers. Requests are held, refused or cut
// off on purpose, so every claim here is about what shows before a reply.
import { chromium, expect, webkit } from '@playwright/test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../rgos/server/http.mjs'
import { PROVIDERS } from '../../rgos/server/providers.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'

const directory = mkdtempSync(join(tmpdir(), 'rgos-instant-'))
const listeners = new Set()
let slow = false
const runtime = createRuntime({
  path: join(directory, 'chat.sqlite'),
  memoryOptions: { env: {} },
  availability: async () => Object.fromEntries(PROVIDERS.map((id) => [id, { ready: true, reason: 'x' }])),
  runWithFallback: ([provider]) =>
    slow ? new Promise(() => {}) : Promise.resolve({ provider, text: 'Fixture answer.', attempts: [] }),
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
const wk = process.env.RGOS_WEBKIT === '1'
let browser
try {
  const ada = await runtime.action({ type: 'createBot', name: 'Ada', order: PROVIDERS })
  await runtime.action({ type: 'createBot', name: 'Bo', order: PROVIDERS })
  browser = await (wk ? webkit : chromium).launch()
  const context = await browser.newContext({ viewport: { width: 1100, height: 760 }, serviceWorkers: 'block' })
  await context.addInitScript(() => {
    if (location.protocol === 'http:') localStorage.setItem('rgos.rail', 'true')
  })
  context.setDefaultTimeout(6000)
  const errors = [],
    sends = []
  context.on('weberror', (e) => errors.push(e.error().message))
  context.on('request', (r) => {
    if (r.url().endsWith('/api/action')) sends.push(r.postDataJSON())
  })
  const page = await context.newPage()
  await page.goto(origin + '/n/' + ada.threadId)
  const button = (name, root = page) => root.getByRole('button', { name, exact: true })
  const field = page.getByRole('textbox', { name: 'Message', exact: true })
  const mine = page.locator('article.mine')
  const failed = page.locator('.out-failed')
  const saved = () =>
    expect(page.locator('.dr-saved[aria-busy="false"]')).toHaveText('Draft saved on this device')
  const stored = async (text) => (await runtime.snapshot()).messages.filter((m) => m.text === text).length
  // Handle the next action request by hand.
  async function next(handle) {
    const seen = Promise.withResolvers()
    await page.route('**/api/action', (route) => (seen.resolve(), handle(route)), { times: 1 })
    return seen.promise
  }
  const hold = async () => {
    const gate = Promise.withResolvers()
    const reached = next((route) => gate.promise.then(() => route.continue()).catch(() => {}))
    return { reached, release: gate.resolve }
  }
  // Watch every frame. A message and its stand-in must never show together.
  await page.evaluate(() => {
    window.doubled = []
    const look = () => {
      const texts = [...document.querySelectorAll('article.mine .msg')].map((el) => el.textContent)
      for (const [i, text] of texts.entries()) if (texts.indexOf(text) !== i) window.doubled.push(text)
      requestAnimationFrame(look)
    }
    look()
  })

  // The message shows and the composer is free while the request is held.
  // A second message can follow, and both arrive in the order written.
  let gate = await hold()
  await field.fill('First of two')
  await field.press('Enter')
  await expect(mine).toHaveText(['First of two'], { timeout: 500 })
  await expect(field).toHaveValue('')
  await expect(field).toBeEditable()
  await expect(field).toBeFocused()
  await field.fill('Second of two')
  await field.press('Enter')
  await expect(mine).toHaveText(['First of two', 'Second of two'], { timeout: 500 })
  await expect(page.getByText('Sending…').first()).toBeVisible()
  assert.equal(await stored('First of two'), 0)
  gate.release()
  await expect.poll(() => stored('Second of two')).toBe(1)
  await expect(page.locator('[aria-busy="true"].mine')).toHaveCount(0)
  await expect(mine).toHaveText(['First of two', 'Second of two'])
  assert.deepEqual(sends.map((p) => p.text), ['First of two', 'Second of two'])
  await expect(page.locator('.dr-strip')).toHaveCount(0)

  // A refusal keeps the message in the chat with its reason. Text typed since
  // stays in the composer. Trying again repeats the same request.
  sends.length = 0
  void next((route) => route.abort())
  await field.fill('Lost on the way')
  await field.press('Enter')
  await expect(failed).toContainText('Not sent.')
  await field.fill('Typed afterwards')
  await saved()
  await button('Edit').click()
  await expect(page.locator('.compose-error')).toContainText('Send or clear your current message')
  await expect(field).toHaveValue('Typed afterwards')
  await button('Send again').click()
  await expect(failed).toHaveCount(0)
  await expect.poll(() => stored('Lost on the way')).toBe(1)
  await expect(field).toHaveValue('Typed afterwards')
  assert.equal(sends.length, 2)
  assert.deepEqual(sends[0], sends[1])
  await field.fill('')

  // Edit puts it back in the composer, and sending unchanged text is still
  // the same request.
  sends.length = 0
  void next((route) => route.abort())
  await field.fill('Take this back')
  await field.press('Enter')
  await button('Edit').click()
  await expect(failed).toHaveCount(0)
  await expect(field).toHaveValue('Take this back')
  await expect(mine.filter({ hasText: 'Take this back' })).toHaveCount(0)
  await saved()
  await field.press('Enter')
  await expect.poll(() => stored('Take this back')).toBe(1)
  assert.equal(sends[0].requestId, sends[1].requestId)

  // The server has it but the reply was cut off. It settles by itself.
  void next(async (route) => {
    await route.fetch()
    await route.abort()
  })
  await field.fill('Reply cut off')
  await field.press('Enter')
  await expect.poll(() => stored('Reply cut off')).toBe(1)
  await expect(failed).toHaveCount(0)
  await expect(mine.filter({ hasText: 'Reply cut off' })).toHaveCount(1)
  await expect(page.locator('.dr-strip')).toHaveCount(0)

  // Leaving the chat does not hide a failure.
  gate = await hold()
  await page.unroute('**/api/action')
  const cut = Promise.withResolvers()
  await page.route('**/api/action', (route) => cut.promise.then(() => route.abort()), { times: 1 })
  await field.fill('Sent, then left')
  await field.press('Enter')
  await button('Bo', page.locator('.roster')).click()
  await expect(field).toHaveAttribute('placeholder', 'Message Bo')
  cut.resolve()
  const row = button('Ada', page.locator('.roster'))
  await expect(row).toHaveAccessibleDescription(/Message not sent/)
  await row.click()
  await expect(failed).toContainText('Not sent.')
  assert.deepEqual(await page.evaluate(() => window.doubled), [])
  // A reload finds it on this device. Nothing was sent without the owner.
  await page.reload()
  await expect(field).toHaveValue('Sent, then left')
  assert.equal(await stored('Sent, then left'), 0)
  await field.press('Enter')
  await expect.poll(() => stored('Sent, then left')).toBe(1)

  // Closing the window during delivery loses nothing either.
  gate = await hold()
  await field.fill('Window closed early')
  await field.press('Enter')
  await gate.reached
  await page.reload()
  await expect(field).toHaveValue('Window closed early')
  gate.release()
  await field.fill('')
  await expect(page.locator('.dr-strip')).toHaveCount(0)

  // Stop answers at once. If the server refuses, the task is shown running.
  slow = true
  await field.fill('Long task')
  await field.press('Enter')
  const working = page.locator('article.is-typing')
  await expect(working).toHaveCount(1)
  const refusal = Promise.withResolvers()
  void next((route) =>
    refusal.promise.then(() => route.fulfill({ status: 400, json: { error: 'Run is not available.' } })),
  )
  await expect(button('Stop task')).toHaveCount(0)
  await field.fill('stop')
  await field.press('Enter')
  await expect(working).toHaveCount(0, { timeout: 500 })
  refusal.resolve()
  await expect(page.locator('.compose-error')).toContainText('Run is not available.')
  await expect(working).toHaveCount(1)
  await expect(button('Stop task')).toHaveCount(0)
  await field.fill('stop')
  await field.press('Enter')
  await expect(working).toHaveCount(0)
  await expect
    .poll(async () => (await runtime.snapshot()).runs.at(-1).status)
    .toBe('stopped')

  // A rename reaches the sidebar before the server replies.
  gate = await hold()
  await button('Bo', page.locator('.roster')).press('Shift+F10')
  await page.getByRole('menuitem', { name: 'Rename', exact: true }).click()
  await page.getByRole('textbox', { name: 'Bot name' }).fill('Bonnie')
  await page.getByRole('textbox', { name: 'Bot name' }).press('Enter')
  await expect(page.locator('.roster').getByText('Bonnie', { exact: true })).toHaveCount(1, { timeout: 1000 })
  assert(!(await runtime.snapshot()).bots.some((bot) => bot.name === 'Bonnie'))
  gate.release()
  await expect(page.getByRole('dialog')).toHaveCount(0)
  await expect.poll(async () => (await runtime.snapshot()).bots.some((b) => b.name === 'Bonnie')).toBe(true)

  // No fade on anything the pointer crosses.
  const fades = await page.locator('.chat-link, .roster button, .composer button').evaluateAll((els) =>
    els.filter((el) => getComputedStyle(el).transitionDuration.split(', ').some((time) => parseFloat(time) > 0)).length,
  )
  assert.equal(fades, 0)
  assert.deepEqual(errors, [])
  console.log(
    'PASS (' + (wk ? 'WebKit' : 'Chrome') + '): message shown and composer free before the reply, ordered queue, ' +
      'no doubles, retry with one request ID, edit, lost reply, leaving the chat, reload and closed window, ' +
      'instant stop with rollback, instant rename, no hover fade.',
  )
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
  rmSync(directory, { recursive: true, force: true })
}
