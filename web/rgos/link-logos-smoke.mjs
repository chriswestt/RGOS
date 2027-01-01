// Run against the branded build. The server serves one read-only synthetic chat.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, webkit } from '@playwright/test'
import { createApp } from '../../rgos/server/http.mjs'
import { PROVIDERS } from '../../rgos/server/providers.mjs'

const links = [
  ['slides', 'Launch deck', 'https://docs.google.com/presentation/d/demo/edit'],
  ['docs', 'Speaker notes', 'https://docs.google.com/document/d/notes/edit'],
  ['sheets', 'Schedule', 'https://docs.google.com/spreadsheets/d/schedule/edit'],
  ['forms', 'Survey', 'https://docs.google.com/forms/d/e/demo/viewform'],
  ['forms', 'Short survey link', 'https://forms.gle/example'],
  ['drive', 'Photos', 'https://drive.google.com/drive/folders/photos'],
  ['vercel', 'Site preview', 'https://launch-demo.vercel.app/'],
  ['slides', 'Team deck', 'https://docs.google.com/a/example.org/presentation/u/0/d/demo/edit'],
  [null, 'Other site', 'https://google.com.example.org/document/d/demo'],
]
const reply = links.map(([, label, url]) => '- [' + label + '](' + url + ')').join('\n')
const bot = { id: crypto.randomUUID(), name: 'Milo', instructions: '', order: ['claude'] }
const thread = { id: crypto.randomUUID(), title: bot.name, group: false, botIds: [bot.id], updatedAt: Date.now() }
const run = { id: crypto.randomUUID(), threadId: thread.id, status: 'done', createdAt: thread.updatedAt }
const common = { runId: run.id, threadId: thread.id, status: run.status, createdAt: run.createdAt }
const messages = [
  { ...common, id: crypto.randomUUID(), botId: null, provider: null, text: links[0][2] },
  { ...common, id: crypto.randomUUID(), botId: bot.id, provider: 'claude', text: reply },
]
const providers = Object.fromEntries(PROVIDERS.map((id) => [id, { ready: true }]))
const server = createApp({
  runtime: { snapshot: async () => ({ bots: [bot], threads: [thread], runs: [run], messages, providers }) },
  subscribe: () => () => {},
  push: { publicKey: null },
  dist: process.env.RGOS_TEST_DIST ?? fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const origin = 'http://127.0.0.1:' + server.address().port

async function artwork(link) {
  const image = link.locator('.rl-icon img')
  await expect(image).toBeVisible()
  await expect(image).toHaveCSS('opacity', '1')
  return image.evaluate(async (img) => {
    await img.decode()
    if (!img.naturalWidth || !img.naturalHeight) throw Error('Empty logo')
    return img.currentSrc
  })
}

let browser
try {
  browser = await webkit.launch({ headless: true })
  for (const width of [390, 1320]) {
    for (const theme of ['light', 'dark']) {
      const page = await browser.newPage({
        viewport: { width, height: width === 390 ? 844 : 958 },
        colorScheme: theme,
        reducedMotion: 'reduce',
        serviceWorkers: 'block',
      })
      const errors = []
      page.on('pageerror', (error) => errors.push(error.message))
      await page.route('**/*', (route) => {
        const url = new URL(route.request().url())
        if (url.origin === origin || url.protocol === 'data:') return route.continue()
        errors.push('Unexpected external request to ' + url.href)
        return route.abort()
      })
      await page.addInitScript(() => localStorage.setItem('rgos.preferences.v1', '{"theme":"system"}'))
      await page.goto(origin + '/n/' + thread.id)
      await expect(page.locator('html')).toHaveAttribute('data-theme', theme)
      const log = page.getByRole('log')
      const answer = log.locator('article.theirs .answer')
      await expect(answer.locator('.rl-link')).toHaveCount(links.length, { timeout: 10000 })
      const logos = new Map()
      for (const [service, label, url] of links) {
        const link = answer.locator('.rl-link[title="' + url + '"]')
        await expect(link.locator('bdi')).toHaveText(label)
        if (!service) {
          await expect(link.locator('.rl-globe svg')).toBeVisible()
          await expect(link.locator('img, .ca-app-icon')).toHaveCount(0)
          continue
        }
        await expect(link.locator('img')).toHaveAttribute('data-logo', service)
        const src = await artwork(link)
        if (logos.has(service)) assert.equal(src, logos.get(service), label)
        logos.set(service, src)
      }
      assert.equal(new Set(logos.values()).size, logos.size, 'Each service needs distinct artwork')
      const card = log.locator('article.mine .rl-card')
      await expect(card.locator('strong')).toHaveText('Google Slides')
      assert.equal(await artwork(card), logos.get('slides'), 'Card and inline Slides logos should match')
      assert.ok(await log.evaluate((el) => el.scrollWidth <= el.clientWidth + 2), 'Chat overflows horizontally')
      if (process.env.RGOS_SCREENSHOTS)
        await page.screenshot({
          animations: 'disabled',
          path: join(process.env.RGOS_SCREENSHOTS, `link-logos-${width}-${theme}-wk.png`),
        })
      // Reopen the saved chat with a raw URL in the bot reply.
      const raw = 'https://docs.google.com/document/u/0/d/raw/edit'
      messages[1].text = 'My draft is ready. ' + raw
      try {
        await page.reload()
        const reopened = answer.locator('.rl-link[title="' + raw + '"]')
        assert.equal(await artwork(reopened), logos.get('docs'), 'Raw document URL after reload')
      } finally {
        messages[1].text = reply
      }
      await page.close()
      assert.deepEqual(errors, [])
    }
  }
  console.log('PASS local chat and link card logos in WebKit at phone and desktop widths in both themes')
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
}
