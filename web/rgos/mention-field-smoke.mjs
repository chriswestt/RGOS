// Built client, disposable worker and synthetic replies. No provider or personal data.
import { expect, webkit } from '@playwright/test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'
import { PROVIDERS } from '../../rgos/server/providers.mjs'
import { openReplyTo } from './check-ui-d.mjs'

const listeners = new Set()
let fail = false
const runtime = createRuntime({
  path: ':memory:',
  memoryOptions: { env: {} },
  onChange: () => listeners.forEach((fn) => fn()),
  availability: async () => Object.fromEntries(PROVIDERS.map((id) => [id, { ready: true }])),
  runWithFallback: async ([provider]) => {
    if (fail) throw Error('Fixture failure')
    return { provider, text: 'Received.', attempts: [] }
  },
})
const server = createApp({
  runtime,
  subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
  push: { publicKey: null },
  dist: process.env.RGOS_TEST_DIST ?? fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
})
let browser
try {
  const create = (name) => runtime.action({ type: 'createBot', name, order: PROVIDERS })
  const long = 'Operations ' + 'A'.repeat(53)
  await create(long)
  const sam = await create('Sam')
  const lead = await create('Research Lead')
  const research = await create('Research')
  const members = [research.botId, lead.botId, sam.botId]
  const group = await runtime.action({ type: 'createGroup', title: 'Reports', botIds: members })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  browser = await webkit.launch({ headless: true })
  const errors = []
  for (const width of [1080, 320]) {
    const phone = width < 700
    const page = await browser.newPage({
      isMobile: phone, hasTouch: phone, serviceWorkers: 'block', viewport: { width, height: phone ? 525 : 768 },
    })
    page.setDefaultTimeout(5000)
    page.on('pageerror', (e) => errors.push(e.message))
    const posts = []
    await page.route('**/*', (route) => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin !== origin) return route.abort()
      if (url.pathname === '/api/action' && req.postDataJSON().type === 'send') posts.push(req.postDataJSON())
      return route.continue()
    })
    const field = page.getByRole('textbox', { name: 'Message', exact: true })
    const list = page.getByRole('listbox')
    const option = (name) => list.getByRole('option', { name, exact: true })
    const tap = (node) => phone ? node.tap() : node.click()
    async function checkBounds() {
      await expect.poll(async () => {
        const box = await page.locator('.mention-picker').boundingBox()
        return box.x >= 0 && box.x + box.width <= width + 1 && box.y >= 0 &&
          box.y + box.height <= (await field.boundingBox()).y
      }).toBe(true)
      assert(await list.evaluate((el) => el.scrollWidth <= el.clientWidth + 1))
      if (process.env.RGOS_SCREENSHOTS)
        await page.screenshot({ path: process.env.RGOS_SCREENSHOTS + '/mentions-' + width + '.png', animations: 'disabled' })
    }
    async function send(text, recipients) {
      const count = posts.length
      await expect(field).toHaveValue(text)
      await tap(page.locator('.composer').getByRole('button', { name: 'Send', exact: true }))
      await expect.poll(() => posts.length).toBe(count + 1)
      const post = posts.at(-1)
      assert.equal(post.text, text.trim())
      if (post.threadId === group.threadId && !post.botId)
        assert.deepEqual(post.expectedBotIds.sort(), [...recipients].sort())
      await expect.poll(async () => {
        const { messages } = await runtime.snapshot()
        const run = messages.findLast((m) => !m.botId && m.text === text.trim())?.runId
        return messages.filter((m) => m.runId === run && m.botId && m.status === 'done').map((m) => m.botId).sort()
      }).toEqual([...recipients].sort())
      await expect(field).toHaveValue('')
    }

    await page.goto(origin + '/n/' + group.threadId)
    await field.fill('Contact owner@research.example')
    await expect(list).toHaveCount(0)
    await field.fill('@')
    await expect(list.getByRole('option')).toHaveCount(5)
    await expect(list.getByRole('option').first()).toHaveAccessibleName('Research')
    await expect(option(long)).toBeDisabled()
    await expect(list.getByRole('group', { name: 'Outside this group' })).toContainText(long)
    await checkBounds()
    await field.press('Escape')
    await expect(list).toHaveCount(0)
    await expect(field).toHaveValue('@')
    await field.fill('@Op')
    await expect(option(long)).toBeDisabled()
    await field.press('Enter')
    await expect(field).toHaveValue('@Op')
    await field.dispatchEvent('compositionstart')
    await field.fill('@Re')
    await field.dispatchEvent('keydown', { key: 'Enter', isComposing: true })
    await expect(list).toHaveCount(0)
    await field.dispatchEvent('compositionend')
    await expect(list).toBeVisible()
    await field.fill('Please review.')
    await field.evaluate((el) => el.setSelectionRange(7, 7))
    await field.pressSequentially('@research l')
    await tap(option('Research Lead'))
    await expect(field).toHaveValue('Please @Research Lead review.')
    await expect(field).toBeFocused()
    assert.equal(await field.evaluate((el) => el.selectionStart), 'Please @Research Lead '.length)
    await expect(list).toHaveCount(0)
    await field.fill('@')
    await field.press('ArrowUp')
    await expect(option('@everyone')).toHaveAttribute('aria-selected', 'true')
    await field.press('ArrowDown')
    await field.press('ArrowDown')
    await field.press('Enter')
    await expect(field).toHaveValue('@Research Lead ')
    await page.keyboard.insertText('@')
    await expect(option('Research Lead').getByLabel('Already mentioned')).toHaveCount(1)
    await page.keyboard.insertText('Sa')
    await field.press('Tab')
    await expect(field).toHaveValue('@Research Lead @Sam ')
    assert.equal(posts.length, 0)
    await page.keyboard.insertText('Compare notes ' + width)
    await send('@Research Lead @Sam Compare notes ' + width, [lead.botId, sam.botId])
    await field.fill('@ev')
    await tap(option('@everyone'))
    await page.keyboard.insertText('Check in ' + width)
    await send('@everyone Check in ' + width, members)

    if (!phone) {
      // A lost request comes back to the draft. Renaming a bot before a
      // retry must not route @Research Lead to the shorter @Research.
      const attempts = []
      await page.route('**/api/action', (route) => {
        attempts.push(route.request().postDataJSON())
        return attempts.length === 1 ? route.abort() : route.continue()
      })
      const pending = '@Research Lead Review this again.'
      const submit = page.locator('.composer').getByRole('button', { name: 'Send', exact: true })
      await field.fill(pending)
      await tap(submit)
      await expect(page.locator('.compose-error')).toBeVisible()
      await expect(field).toHaveValue(pending)
      const rename = (name) => runtime.action({ type: 'updateBot', botId: lead.botId, name, order: PROVIDERS })
      await rename('Editorial Lead')
      await expect(page.locator('.roster').getByRole('button', { name: 'Editorial Lead', exact: true })).toBeVisible()
      await tap(submit)
      await expect(page.locator('.compose-error')).toContainText('recipients changed')
      assert.deepEqual(attempts[0], attempts[1])
      assert.deepEqual(attempts[0].expectedBotIds, [lead.botId])
      assert(!(await runtime.snapshot()).messages.some((m) => m.text === pending))
      await page.unroute('**/api/action')
      await field.fill('')
      await rename('Research Lead')

      // Bare assignments use the same subset check as @names for Send again.
      fail = true
      const text = 'Research Lead and Sam, please review.'
      const { runId } = await runtime.action({
        type: 'send', threadId: group.threadId, requestId: 'failed-subset', text,
      })
      await expect.poll(async () => (await runtime.snapshot()).runs.find((r) => r.id === runId).status).toBe('error')
      fail = false
      const count = posts.length
      await tap(page.getByRole('button', { name: 'Send again', exact: true }).last())
      await expect.poll(() => posts.length).toBe(count + 1)
      assert.equal(posts.at(-1).text, text)
      assert.deepEqual(posts.at(-1).expectedBotIds.sort(), [lead.botId, sam.botId].sort())
    }
    await openReplyTo(page, phone ? 'tap' : 'click')
    await tap(page.getByRole('menuitem', { name: 'Sam', exact: true }))
    await field.fill('@')
    await expect(list).toHaveAccessibleName(/Sending to Sam/)
    await expect(option('@everyone')).toHaveCount(0)
    await tap(option('Research'))
    await page.keyboard.insertText('looks good ' + width)
    await send('@Research looks good ' + width, [sam.botId])

    const direct = origin + '/n/' + sam.threadId
    await page.goto(direct)
    await field.fill('@')
    await expect(list).toHaveAccessibleName(/Sending to Sam/)
    await expect(list.getByRole('option')).toHaveCount(4)
    await expect(option('@everyone')).toHaveCount(0)
    await tap(option(long))
    await expect(page).toHaveURL(direct)
    await page.keyboard.insertText('reviewed this ' + width)
    await send('@' + long + ' reviewed this ' + width, [sam.botId])
    assert.equal(posts.at(-1).threadId, sam.threadId)
    await page.close()
  }
  assert.deepEqual(errors, [])
  console.log('PASS WebKit mention picker, keyboard, IME, touch, caret, subset, everyone, Reply to and direct chat.')
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
}
