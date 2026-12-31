// Disposable worker, simulated providers and two real tabs. No owner data.
import { chromium, expect, webkit } from '@playwright/test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'
import { createAttachments } from '../../rgos/server/attachments.mjs'
import { PROVIDERS } from '../../rgos/server/providers.mjs'

const directory = mkdtempSync(join(tmpdir(), 'rgos-drafts-'))
const listeners = new Set()
const storage = { status: () => ({ state: 'ok', freeBytes: 10 * 1024 ** 3 }) }
const attachments = createAttachments({ directory, storage })
const runtime = createRuntime({
  path: join(directory, 'fixture.sqlite'),
  attachments,
  memoryOptions: { env: {} },
  availability: async () => Object.fromEntries(PROVIDERS.map((id) => [id, { ready: true }])),
  runWithFallback: async ([provider]) => ({
    provider,
    text: 'Fixture answer via ' + provider + '.',
    attempts: [],
  }),
  onChange: () => listeners.forEach((fn) => fn()),
})
const server = createApp({
  runtime,
  attachments,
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
  const alice = await runtime.action({ type: 'createBot', name: 'Alice', order: PROVIDERS })
  const bob = await runtime.action({ type: 'createBot', name: 'Bob', order: PROVIDERS })
  const team = await runtime.action({
    type: 'createGroup',
    title: 'Launch notes',
    botIds: [alice.botId, bob.botId],
  })
  const url = origin + '/n/' + team.threadId
  await runtime.action({
    type: 'send',
    threadId: team.threadId,
    text: 'How did the shoot go?',
    requestId: 'fixture-1',
  })
  await expect.poll(async () => (await runtime.snapshot()).runs[0]?.status).toBe('done')
  const answer = (await runtime.snapshot()).messages[1]
  browser = await (wk ? webkit.launch() : chromium.launch({ headless: true }))
  const context = await browser.newContext({
    serviceWorkers: 'block',
    viewport: { width: 375, height: 760 },
    hasTouch: true,
    isMobile: true,
  })
  context.setDefaultTimeout(7500)
  await context.route('**/*', (r) =>
    new URL(r.request().url()).origin === origin ? r.continue() : r.abort(),
  )
  const errors = [],
    sends = [],
    checks = []
  let uploads = 0
  context.on('weberror', (err) => errors.push(err.error().message))
  context.on('request', (req) => {
    if (req.method() !== 'POST') return
    const path = new URL(req.url()).pathname
    if (path === '/api/draft-recovery') checks.push(req.postDataJSON())
    if (path === '/api/action') sends.push(req.postDataJSON())
    if (path === '/api/attachments') uploads++
  })
  const page = await context.newPage()
  const button = (name, root = page) => root.getByRole('button', { name, exact: true })
  const menu = (name) => page.getByRole('menuitem', { name, exact: true })
  const fieldOn = (p) => p.getByRole('textbox', { name: 'Message', exact: true })
  const field = fieldOn(page)
  const saved = (p = page) => expect(p.getByText('Draft saved on this device', { exact: true })).toBeVisible()
  const toggle = page.getByRole('switch', { name: 'Recover drafts on this device' })
  const settings = async () => {
    await button('More actions').click()
    await menu('Settings').click()
    await expect(toggle).toBeVisible()
  }
  const capture = async (name) => {
    assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1))
    if (process.env.RGOS_SCREENSHOTS)
      await page.screenshot({
        animations: 'disabled',
        path: join(process.env.RGOS_SCREENSHOTS, 'draft-' + name + '.png'),
      })
  }
  const inventory = () =>
    page.evaluate(async () => {
      const open = indexedDB.open('rgos.drafts.v1')
      const db = await new Promise((resolve, reject) => {
        open.onsuccess = () => resolve(open.result)
        open.onerror = reject
      })
      const tx = db.transaction(['drafts', 'files'])
      const [rows, files] = await Promise.all(
        ['drafts', 'files'].map(
          (name) =>
            new Promise((resolve, reject) => {
              const request = tx.objectStore(name).getAll()
              request.onsuccess = () => resolve(request.result)
              request.onerror = reject
            }),
        ),
      )
      db.close()
      const records = [...rows, ...files]
      return {
        count: rows.length,
        parts: files.length,
        ivs: records.map((r) => [...r.iv].join(',')),
        raw:
          JSON.stringify([localStorage, records]) +
          records.map((r) => new TextDecoder().decode(r.data)).join(''),
      }
    })
  const count = async (rows, parts = 0) =>
    expect
      .poll(async () => {
        const result = await inventory()
        return [result.count, result.parts]
      })
      .toEqual([rows, parts])
  const restore = async (p = page) => {
    await button('Saved draft', p).click()
    await button('Restore', p).click()
    await expect(p.getByRole('dialog')).toHaveCount(0)
  }
  await page.goto(url)
  await field.fill('Only in this tab')
  await page.reload()
  await expect(field).toHaveValue('')
  assert.deepEqual(checks, [])
  await settings()
  await expect(toggle).not.toBeChecked()
  await toggle.click()
  await expect(page.getByText('0 of 40 drafts')).toBeVisible()
  await page.keyboard.press('Escape')
  await button('Message actions', page.getByRole('article').nth(1)).click()
  await menu('Reply').click()
  await button('Reply to').click()
  await menu('Bob').click()
  await button('Model for this message').click()
  await menu('Gemini').click()
  const note = 'Private timeline • 13'
  const file = {
    name: 'unreleased-takes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('Private scene markers | blue, gold, rose'),
  }
  await page.locator('input[aria-label="Choose attachments"]').setInputFiles(file)
  await saved()
  const original = await inventory()
  await context.setOffline(true)
  await field.fill(note)
  await saved()
  const stored = await inventory()
  assert.equal(stored.count, 1)
  assert.equal(stored.parts, 1)
  assert.notEqual(stored.ivs[0], original.ivs[0])
  assert.equal(stored.ivs[1], original.ivs[1])
  assert.notEqual(stored.ivs[0], stored.ivs[1])
  for (const value of [note, file.name, file.buffer.toString()]) assert(!stored.raw.includes(value))
  assert.equal(uploads, 0)
  assert.deepEqual(checks, [{ action: 'unlock' }])
  await context.setOffline(false)
  await page.reload()
  await expect(field).toHaveValue('')
  await button('Saved draft').click()
  await expect(page.getByText('1 attachment', { exact: true })).toBeVisible()
  await capture('library')
  await button('Restore').click()
  await expect(field).toHaveValue(note)
  await expect(page.getByRole('group', { name: 'Reply reference' })).toContainText(answer.text)
  await expect(page.getByText(file.name, { exact: true })).toBeVisible()
  await capture('restored')
  assert.equal(sends.length + uploads, 0)
  await button('Send').click()
  await expect(field).toHaveValue('')
  await count(0)
  assert.equal(uploads, 1)
  assert.equal(sends.length, 1)
  assert.equal(sends[0].replyTo, answer.id)
  assert.equal(sends[0].botId, bob.botId)
  assert.equal(sends[0].model, 'gemini')
  const contents = await fetch(origin + '/api/attachments/' + sends[0].attachmentIds[0] + '?download=1')
  assert.equal(contents.status, 200)
  assert.deepEqual(Buffer.from(await contents.arrayBuffer()), file.buffer)
  // Cold launch with a slow key request. Keyboard submission must stay
  // blocked while typing works. Unlocking must never send the text for us.
  const gate = Promise.withResolvers()
  await page.route('**/api/draft-recovery', (r) => gate.promise.then(() => r.continue()), { times: 1 })
  const lost = 'Confirmation lost in transit'
  try {
    await page.reload()
    await field.fill('Confirmation lost')
    await expect(page.getByText('Opening drafts…')).toBeVisible()
    await expect(button('Send')).toBeDisabled()
    await field.press('Control+Enter')
    await field.pressSequentially(' in transit')
    await expect(field).toHaveValue(lost)
    await expect(page.locator('.compose-error')).toHaveCount(0)
    assert.equal(sends.length, 1)
  } finally {
    gate.resolve()
  }
  await saved()
  await expect(button('Send')).toBeEnabled()
  await expect(field).toHaveValue(lost)
  await expect(page.locator('.compose-error')).toHaveCount(0)
  assert.equal(sends.length, 1)
  await page.route(
    '**/api/action',
    async (r) => {
      const res = await r.fetch()
      assert(res.ok())
      await r.abort()
    },
    { times: 1 },
  )
  await button('Send').click()
  await expect(page.locator('.compose-error')).toBeVisible()
  await saved()
  await page.reload()
  await restore()
  await expect(page.getByText('Already sent. Check this chat for the original message.')).toBeVisible()
  await count(0)
  assert.equal((await runtime.snapshot()).messages.filter((m) => m.text === lost).length, 1)
  assert.equal(sends.length, 2)
  const retry = 'Did not reach the Mac'
  await field.fill(retry)
  await page.route('**/api/action', (r) => r.abort(), { times: 1 })
  await button('Send').click()
  await expect(page.locator('.compose-error')).toBeVisible()
  await page.reload()
  await restore()
  await expect(field).toHaveValue(retry)
  assert.equal(sends.length, 3)
  await button('Send').click()
  await expect(field).toHaveValue('')
  await count(0)
  assert.equal(sends.length, 4)
  assert.deepEqual(sends[2], sends[3])
  assert.deepEqual(
    checks.filter((r) => r.action === 'check'),
    [1, 2].map((i) => ({ action: 'check', threadId: team.threadId, requestId: sends[i].requestId })),
  )
  await page.reload()
  await field.fill('Clean up this saved copy')
  await saved()
  await page.reload()
  await button('Saved draft').click()
  await button('Discard saved copy').click()
  await button('Keep').click()
  await count(1)
  await button('Discard saved copy').click()
  await button('Discard draft').click()
  await count(0)
  // A confirmation is bound to one revision, not every future edit of a row.
  const other = await context.newPage()
  await field.fill('Version one')
  await saved()
  await other.goto(url)
  await button('Saved draft', other).click()
  await button('Discard saved copy', other).click()
  await expect(button('Discard draft', other)).toBeVisible()
  await field.fill('Version two')
  await saved()
  await expect(button('Discard draft', other)).toHaveCount(0)
  await button('Restore', other).click()
  await expect(fieldOn(other)).toHaveValue('Version two')
  await field.fill('An independent change')
  await saved()
  await count(2)
  await expect(button('Saved draft')).toBeVisible()
  await button('Send').click()
  await expect(field).toHaveValue('')
  await count(1)
  await expect(fieldOn(other)).toHaveValue('Version two')
  await fieldOn(other).fill('')
  await count(0)
  await other.close()
  await page.reload()
  // A restored draft keeps its original routing, even if a bot's allowed
  // providers have changed. Sending must wait for an explicit replacement.
  await button('Reply to').click()
  await menu('Bob').click()
  await button('Model for this message').click()
  await menu('Gemini').click()
  await field.fill('Wait for a model selection')
  await saved()
  await runtime.action({ type: 'updateBot', botId: bob.botId, name: 'Bob', order: ['claude'] })
  await page.reload()
  await restore()
  await expect(field).toHaveValue('Wait for a model selection')
  await expect(button('Send')).toBeDisabled()
  await expect(page.getByText(/model is no longer allowed/)).toBeVisible()
  await button('Model for this message').click()
  await menu('Claude').click()
  await expect(button('Send')).toBeEnabled()
  await field.fill('')
  await count(0)
  await page.reload()
  // Closing the chat while a file is being decrypted must not consume a copy.
  await field.fill('Read this after navigation')
  await saved()
  await page.reload()
  await button('Conversations').click()
  await button('Alice', page.locator('.roster')).click()
  await expect(page).toHaveURL(origin + '/n/' + alice.threadId)
  await button('Conversations').click()
  await button('Launch notes', page.locator('.roster')).click()
  await expect(page).toHaveURL(url)
  await page.evaluate(() => {
    const subtle = crypto.subtle
    const decrypt = subtle.decrypt.bind(subtle)
    subtle.decrypt = async (...args) => {
      await new Promise((resolve) => {
        window.resumeTestRead = resolve
      })
      return decrypt(...args)
    }
  })
  await button('Saved draft').click()
  await button('Restore').click()
  await page.waitForFunction(() => !!window.resumeTestRead)
  await page.goBack()
  await expect(page).toHaveURL(origin + '/')
  await page.evaluate(() => window.resumeTestRead())
  await page.goForward()
  await expect(page).toHaveURL(url)
  await expect(button('Saved draft')).toBeVisible()
  await page.reload()
  await restore()
  await expect(field).toHaveValue('Read this after navigation')
  await field.fill('')
  await count(0)
  await page.reload()
  // An incomplete record must never be presented as valid content.
  await field.fill('Damaged copy')
  await saved()
  await page.evaluate(async () => {
    const open = indexedDB.open('rgos.drafts.v1')
    const db = await new Promise((resolve, reject) => {
      open.onsuccess = () => resolve(open.result)
      open.onerror = reject
    })
    const tx = db.transaction(['drafts'], 'readwrite')
    const drafts = tx.objectStore('drafts')
    const any = drafts.openCursor()
    any.onsuccess = () => {
      const cursor = any.result
      cursor.update({ ...cursor.value, data: new ArrayBuffer(0) })
    }
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve
      tx.onabort = reject
    })
    db.close()
  })
  await page.reload()
  await button('Saved draft').click()
  await button('Restore').click()
  await expect(page.getByRole('dialog').getByRole('alert')).toContainText('damaged')
  await button('Discard saved copy').click()
  await button('Discard draft').click()
  await count(0)
  await expect(field).toHaveValue('')
  await field.fill('Open composer remains')
  await saved()
  await settings()
  await toggle.click()
  await button('Turn off and erase').click()
  await expect(toggle).not.toBeChecked()
  await count(0)
  await page.keyboard.press('Escape')
  await expect(field).toHaveValue('Open composer remains')
  await page.reload()
  await expect(field).toHaveValue('')
  assert.deepEqual(errors, [])
  console.log(
    'PASS (' +
      (wk ? 'WebKit' : 'Chrome') +
      '): opt-in, offline drafts, encrypted attachment round trip, reply routing, typing during unlock, lost send receipts, safe retry, independent tabs, changed permissions, navigation, damaged copy, discard and opt-out.',
  )
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
  attachments.close()
  rmSync(directory, { recursive: true, force: true })
}
