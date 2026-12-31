import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { chromium, expect } from '@playwright/test'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'
import { createVault } from '../../rgos/server/vault.mjs'

const directory = mkdtempSync(join(tmpdir(), 'rgos-vault-ui-'))
const vault = createVault({ directory, key: randomBytes(32) })
const runtime = createRuntime({
  path: ':memory:',
  availability: async () => ({}),
  runWithFallback: async () => {
    throw Error('no model')
  },
})
const server = createApp({
  runtime,
  vault,
  push: { publicKey: null },
  subscribe: () => () => {},
  dist: fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
})
let browser
try {
  const { threadId } = await runtime.action({ type: 'createBot', name: 'Test', order: ['claude'] })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ serviceWorkers: 'block' })
  page.setDefaultTimeout(5000)
  const posts = []
  await page.route('**/*', (route) => {
    const r = route.request()
    if (r.method() === 'POST') posts.push([new URL(r.url()).pathname, r.postData()])
    return new URL(r.url()).origin === origin ? route.continue() : route.abort()
  })
  await page.goto(origin + '/n/' + threadId)
  const field = page.getByRole('textbox', { name: 'Message', exact: true })
  await field.fill('Keep this draft')
  const sample = 'simulated-credential-123'
  const intercepted = await field.evaluate((el, s) => {
    const clipboardData = new DataTransfer()
    clipboardData.setData('text/plain', 'Password: ' + s)
    return !el.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, clipboardData }))
  }, sample)
  expect(intercepted).toBe(true)
  const secret = page.getByLabel('API key or password')
  await expect(secret).toHaveValue(sample)
  await page.getByLabel('Entry name').fill('Demo')
  await page.getByRole('button', { name: 'Save to vault' }).click()
  await expect(page.getByText('Saved for all agents.', { exact: false })).toBeVisible()
  await expect(secret).toHaveValue('')
  await page.keyboard.press('Escape')
  await expect(field).toHaveValue('Keep this draft')
  await page.reload()
  await expect(field).toHaveValue('Keep this draft')
  await page.getByRole('button', { name: 'More actions' }).click()
  await page.getByText('Shared vault', { exact: true }).click()
  await expect(page.getByText('Demo · Stored only')).toBeVisible()
  expect(posts.filter(([, body]) => body?.includes(sample)).map(([path]) => path)).toEqual(['/api/vault'])
  expect(JSON.stringify(await runtime.snapshot())).not.toContain(sample)
  expect((await runtime.snapshot()).messages).toHaveLength(0)
  await page.getByRole('button', { name: 'Remove Demo' }).click()
  await page.getByRole('button', { name: 'Confirm removal' }).click()
  await expect(page.getByText('Demo · Stored only')).toHaveCount(0)
  console.log('PASS shared vault paste, save, no transcript, draft preserved, reload and removal')
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
  rmSync(directory, { recursive: true, force: true })
}
