// Install beside a pinned playwright-core on an isolated Linux host.
// This process receives one bounded document, never an account or a URL to fetch.
import { chromium } from 'playwright-core'
import { createServer } from 'node:http'
import { chmodSync, rmSync } from 'node:fs'

const socket = '/run/rgos-browser/render.sock'
process.umask(0o077)
let busy = false
const service = createServer(async (req, res) => {
  if (busy || req.method !== 'POST' || req.url !== '/') return res.writeHead(503).end()
  busy = true
  let browser, payload
  const close = () => browser?.close().catch(() => {})
  const timer = setTimeout(() => process.exit(1), 18000)
  res.once('close', close)
  try {
    const chunks = []
    let bytes = 0
    for await (const chunk of req) {
      if ((bytes += chunk.length) > 1_000_000) throw Error()
      chunks.push(chunk)
    }
    browser = await chromium.launch({ chromiumSandbox: true, headless: true, timeout: 8000 })
    if (res.destroyed) return
    const page = await browser.newPage({
      javaScriptEnabled: false,
      serviceWorkers: 'block',
      acceptDownloads: false,
    })
    const target = 'https://document.invalid/'
    let served = false
    await page.context().route('**/*', (route) => {
      if (served || route.request().url() !== target) return route.abort()
      served = true
      return route.fulfill({
        status: 200,
        contentType: 'text/html; charset=utf-8',
        headers: {
          'Content-Security-Policy':
            "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
        },
        body: Buffer.concat(chunks),
      })
    })
    await page.goto(target, { waitUntil: 'domcontentloaded', timeout: 4500 })
    const result = await page.evaluate(() => ({
      title: document.title.slice(0, 256),
      text: document.body.innerText.trim().slice(0, 12000),
      links: Array.from(document.links)
        .slice(0, 80)
        .map((a) => [a.innerText.trim().slice(0, 100), (a.getAttribute('href') || '').slice(0, 1024)]),
    }))
    payload = JSON.stringify(result)
  } catch {
    console.error('Document rendering failed.')
  } finally {
    res.removeListener('close', close)
    await close()
    clearTimeout(timer)
    busy = false
    if (payload) res.end(payload)
    else res.writeHead(502).end()
  }
})
service.requestTimeout = 5000
rmSync(socket, { force: true })
service.listen(socket, () => chmodSync(socket, 0o660))
