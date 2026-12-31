// Exercise the production renderer, the authenticated relay, and an actual
// RFB server on loopback. Only Orgo and model access are simulated.
import { chromium, expect, webkit } from '@playwright/test'
import { once } from 'node:events'
import { randomUUID, createHash, X509Certificate } from 'node:crypto'
import { createServer as http } from 'node:http'
import { createServer as https } from 'node:https'
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import assert from 'node:assert/strict'
import { createComputerConnection } from '../../rgos/server/computer.mjs'
import { createApp } from '../../rgos/server/http.mjs'
import { openStorage } from '../../rgos/server/storage.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'

const dependency = createRequire(new URL('../../rgos/package.json', import.meta.url))
const { RfbServerConnection } = dependency('rfb2')
const { WebSocket, WebSocketServer, createWebSocketStream } = dependency('ws')
const directory = mkdtempSync(join(tmpdir(), 'rgos-live-'))
const storage = openStorage({ directory })
const wk = process.env.RGOS_WEBKIT === '1'
const listeners = new Set()
const calls = []
const runtime = createRuntime({
  path: join(directory, 'chat.sqlite'),
  memoryOptions: { env: {} },
  availability: async () => ({ chatgpt: { ready: true } }),
  onChange: () => listeners.forEach((f) => f()),
  runWithFallback: async ([provider], text) => {
    calls.push(text)
    return {
      provider,
      text: calls.length === 1 ? 'Check the screen before continuing.' : 'Back on the same task.',
      attempts: [],
    }
  },
})
const host = new WebSocketServer({ host: '127.0.0.1', port: 0 })
await once(host, 'listening')
const id = randomUUID(),
  password = 'test-display-private',
  key = 'sk_fixture-private'
const inputs = [],
  faults = [],
  wire = [],
  screens = []
let display, picture
const width = 880,
  height = 508
host.on('connection', (socket) => {
  const stream = createWebSocketStream(socket)
  stream.on('error', () => {})
  display = new RfbServerConnection(stream, { width, height, password, name: 'private-display-title' })
  display.on('error', () => {})
  display.on('pointer', (d) => inputs.push(d))
  display.on('key', (d) => inputs.push(d))
  display.on('updateRequest', ({ incremental }) => {
    if (incremental) return
    screens.push(display)
    display.sendUpdate([{ type: 'pixels', x: 0, y: 0, width, height, data: picture }])
    display.cutText('private-clipboard')
  })
})
const computer = createComputerConnection({
  directory,
  key,
  id,
  hasBot: (b) => !!runtime.editorModels(b),
  async fetchImpl(url) {
    const root = 'https://www.orgo.ai/api/computers/' + id
    if (url === root + '/screens') return Response.json({ screens: [{ id: 'default', width, height }] })
    assert.equal(url, root)
    return Response.json({ id, name: 'Editing desk', os: 'linux', status: 'running', vnc_password: password })
  },
  dialDisplay(machine, credential) {
    assert.equal(machine, id)
    assert.equal(credential, password)
    return new WebSocket('ws://127.0.0.1:' + host.address().port)
  },
})
const hosted = process.env.RGOS_LIVE_HTTPS === '1'
const args = []
function secureHost() {
  const key = join(directory, 'key.pem')
  const cert = join(directory, 'cert.pem')
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-days',
      '1',
      '-keyout',
      key,
      '-out',
      cert,
      '-subj',
      '/CN=localhost',
    ],
    { stdio: 'ignore' },
  )
  const tls = { key: readFileSync(key), cert: readFileSync(cert) }
  const pub = new X509Certificate(tls.cert).publicKey.export({ type: 'spki', format: 'der' })
  args.push('--ignore-certificate-errors-spki-list=' + createHash('sha256').update(pub).digest('base64'))
  return https(tls)
}
const server = hosted ? secureHost() : http()
const secret = randomUUID() + randomUUID()
let browser
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = (hosted ? 'https' : 'http') + '://127.0.0.1:' + server.address().port
  createApp({
    server,
    ...(hosted && { origin, secret, ownerComputer: true }),
    runtime: storage.protect(runtime),
    computer,
    push: { publicKey: null },
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
    dist: process.env.RGOS_TEST_DIST ?? fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
  })
  const { threadId, botId } = await runtime.action({ type: 'createBot', name: 'Olive', order: ['chatgpt'] })
  const desktop = await computer.botStatus(botId)
  await computer.botAction({ action: 'assign', confirmed: true, revision: desktop.revision, botId, id })
  await runtime.action({
    type: 'send',
    threadId,
    requestId: 'studio-calibration',
    text: 'Review the next cut of our tour.',
  })
  await expect.poll(async () => (await runtime.snapshot()).runs[0].status).toBe('done')
  browser = await (wk ? webkit : chromium).launch({ headless: true, args })
  const page = await browser.newPage({
    viewport: { width: 1190, height: 870 },
    hasTouch: true,
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(8500)
  page.on('pageerror', (e) => faults.push(e.message))
  page.on('websocket', (ws) => {
    assert.equal(ws.url(), origin.replace(/^http/, 'ws') + '/api/computer/bot/live')
    ws.on('framereceived', ({ payload }) => {
      if (payload.length < 5000) wire.push(String(payload))
    })
  })
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  )
  await page.goto(origin + '/n/' + threadId)
  if (hosted) {
    await page.getByLabel('Owner key').fill(secret)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(page.getByLabel('Owner key')).toHaveCount(0)
  }
  // Neutral, offline target with a recognizable test pattern to check
  // geometry and channel ordering, never a capture of the user's display.
  picture = Buffer.from(
    await page.evaluate(
      ({ width, height }) => {
        const canvas = document.createElement('canvas')
        canvas.width = width
        canvas.height = height
        const c = canvas.getContext('2d')
        const gradient = c.createLinearGradient(0, 0, width, height)
        gradient.addColorStop(0, '#182957')
        gradient.addColorStop(1, '#19857a')
        c.fillStyle = gradient
        c.fillRect(0, 0, width, height)
        c.fillStyle = '#101828'
        c.fillRect(0, 0, width, 32)
        c.fillStyle = '#f7ffff'
        c.font = '14px system-ui'
        c.fillText('Test desktop', 16, 21)
        c.fillStyle = '#fafbfe'
        c.beginPath()
        c.roundRect(112, 90, 656, 326, 14)
        c.fill()
        c.fillStyle = '#d7dfe9'
        c.fillRect(112, 140, 656, 1)
        c.fillStyle = '#485368'
        c.fillText('Studio    /    Review', 144, 122)
        c.fillStyle = '#0e2148'
        c.font = 'bold 32px system-ui'
        c.fillText('Harbor tour', 150, 220)
        c.font = '17px system-ui'
        c.fillStyle = '#526279'
        c.fillText('Review the latest cut before recording the voiceover.', 150, 262)
        c.fillStyle = '#2367cf'
        c.beginPath()
        c.roundRect(150, 307, 164, 48, 11)
        c.fill()
        c.fillStyle = '#ffffff'
        c.fillText('Open project', 177, 337)
        const data = c.getImageData(0, 0, width, height).data
        for (let i = 0; i < data.length; i += 4) {
          const r = data[i]
          data[i] = data[i + 2]
          data[i + 2] = r
          data[i + 3] = 0
        }
        let s = ''
        for (let i = 0; i < data.length; i += 8192) s += String.fromCharCode(...data.subarray(i, i + 8192))
        return btoa(s)
      },
      { width, height },
    ),
    'base64',
  )
  const button = (name) => page.getByRole('button', { name, exact: true })
  const click = async (name) => button(name).click()
  const canvas = page.locator('.ld-mount canvas')
  const snap = async (name) => {
    assert(
      await page.evaluate(
        () =>
          document.documentElement.scrollWidth <= innerWidth &&
          [...document.querySelectorAll('.rp-body,.ld-body,.ld-buttons')].every(
            (el) => el.scrollWidth <= el.clientWidth + 1,
          ),
      ),
    )
    if (process.env.RGOS_SCREENSHOTS)
      await page.screenshot({
        path: join(process.env.RGOS_SCREENSHOTS, name + '.png'),
        animations: 'disabled',
      })
  }
  const pixel = (x, y) =>
    canvas.evaluate((el, { x, y }) => [...el.getContext('2d').getImageData(x, y, 1, 1).data].slice(0, 3), {
      x,
      y,
    })
  const firstFrame = () => expect.poll(() => pixel(160, 320), { timeout: 8000 }).toEqual([35, 103, 207])
  const clickRemote = async () => {
    const b = await canvas.boundingBox()
    await page.mouse.click(b.x + (b.width * 200) / width, b.y + (b.height * 330) / height)
  }
  await click('Bot computer')
  await click('Watch live')
  await expect(page.getByText('View only', { exact: true })).toBeVisible({ timeout: 10000 })
  await firstFrame()
  await clickRemote()
  await page.keyboard.press('a')
  await snap('computer-live-watch')
  assert.equal(inputs.length, 0)
  await click('Actual size')
  await click('Fit screen')
  display.sendUpdate([
    { type: 'pixels', x: 160, y: 320, width: 1, height: 1, data: Buffer.from([203, 100, 35, 0]) },
  ])
  await expect.poll(() => pixel(160, 320)).toEqual([35, 100, 203])
  await click('Take over')
  assert.equal((await computer.botStatus(botId)).paused, false)
  await click('Pause and take over')
  await expect(button('Open private control')).toBeVisible()
  const paused = await computer.botStatus(botId)
  assert(paused.paused && paused.taskId && !paused.takeover)
  await snap('computer-live-paused')
  // Closing a panel must not strand the owner during login. Reopening in
  // this page still requires a click, with no screen or chat request before it.
  await page.getByRole('dialog').getByRole('button', { name: 'Close', exact: true }).click()
  await click('Bot computer')
  await expect(button('Open private control')).toBeVisible()
  assert.equal(host.clients.size, 0)
  assert.equal(screens.length, 1)
  assert.equal((await computer.botStatus(botId)).revision, paused.revision)
  await click('Open private control')
  await expect(page.getByText('You have control', { exact: true })).toBeVisible()
  await firstFrame()
  await clickRemote()
  await page.keyboard.press('a')
  await expect.poll(() => inputs.some((it) => it.keysym === 97 && it.down)).toBeTruthy()
  assert(inputs.some((it) => it.buttons === 1 && Math.abs(it.x - 200) < 3 && Math.abs(it.y - 330) < 3))
  await snap('computer-live-controlled')
  await page.setViewportSize({ width: 320, height: 680 })
  await snap('computer-live-phone')
  await button('Screen keyboard').tap()
  for (const key of ['a', '@', 'Enter', '123', '_']) await button(key).tap()
  await expect
    .poll(() => inputs.filter((it) => it.down).map((it) => it.keysym))
    .toEqual([97, 97, 64, 0xff0d, 95])
  await snap('computer-live-keys')
  await page.setViewportSize({ width: 680, height: 320 })
  await expect(button('Hand back')).toBeInViewport({ ratio: 1 })
  await expect(button('Enter')).toBeInViewport({ ratio: 1 })
  await expect(canvas).toBeInViewport({ ratio: 0.98 })
  await snap('computer-live-landscape')
  await page.setViewportSize({ width: 320, height: 680 })
  await button('Screen keyboard').tap()
  await page.keyboard.press('Escape')
  await expect(button('Open private control')).toBeVisible()
  await expect(canvas).toHaveCount(0)
  assert.equal((await computer.botStatus(botId)).paused, true)
  await expect.poll(() => host.clients.size).toBe(0)
  await click('Open private control')
  await firstFrame()
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { configurable: true, value: true })
    document.dispatchEvent(new Event('visibilitychange'))
    delete document.hidden
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(canvas).toHaveCount(0)
  await expect(page.getByText('Screen hidden')).toBeVisible()
  await click('End control')
  await expect.poll(() => host.clients.size).toBe(0)
  await click('Open private control')
  await firstFrame()
  await page.evaluate(() => window.dispatchEvent(new Event('rgos:window-hidden')))
  await expect(canvas).toHaveCount(0)
  await expect(page.getByText('Screen hidden')).toBeVisible()
  await click('End control')
  await expect.poll(() => host.clients.size).toBe(0)
  assert.equal((await computer.botStatus(botId)).paused, true)
  await click('Open private control')
  await firstFrame()
  await click('Hand back')
  await page.getByLabel('Continue this task with Olive').check()
  await click('Hand back and continue')
  await expect(page.locator('article.theirs').last()).toContainText('Back on the same task.')
  const state = await runtime.snapshot()
  assert.deepEqual(state.messages.at(-2).context, [paused.taskId])
  assert.match(calls.at(-1), /Review the next cut of our tour/)
  assert.equal((await computer.botStatus(botId)).paused, false)
  assert.equal(calls.length, 2)
  assert.equal(screens.length, 5)
  assert.deepEqual(faults, [])
  const persisted = await page.evaluate(() =>
    JSON.stringify([localStorage, sessionStorage, document.body.innerText]),
  )
  for (const channel of [persisted, JSON.stringify(state), wire.join(''), calls.join('')]) {
    for (const hidden of [secret, key, password, 'private-display-title', 'private-clipboard'])
      assert(!channel.includes(hidden))
  }
  console.log(
    'PASS real RFB loopback, scaled screen, incremental pixels, view-only, private input, tab hide, auth isolation, same-task handback · ' +
      (wk ? 'WebKit' : 'Chromium') +
      (hosted ? ' HTTPS owner' : ' local'),
  )
} finally {
  await browser?.close()
  computer.close()
  server.closeAllConnections()
  server.close()
  for (const client of host.clients) client.terminate()
  host.close()
  runtime.close()
  storage.close()
  rmSync(directory, { recursive: true, force: true })
}
