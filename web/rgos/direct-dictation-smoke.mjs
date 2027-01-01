// Branded composer on loopback, with synthetic Web Speech and an in-memory worker.
import { expect, webkit } from '@playwright/test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'

function mockSpeech() {
  let active
  const stats = { starts: 0, stops: 0, recordings: 0 }
  class Recognition {
    start() {
      if (active || !this.continuous || !this.interimResults) throw Error('Unexpected recognition')
      active = this
      stats.starts++
      this.onstart?.()
    }
    stop() {
      // Web Speech can still deliver the last words after stop() returns.
      stats.stops++
    }
    abort() {
      active = undefined
    }
  }
  Object.defineProperties(window, {
    SpeechRecognition: { value: undefined },
    webkitSpeechRecognition: { value: Recognition },
  })
  Object.defineProperty(navigator, 'mediaDevices', {
    value: {
      async getUserMedia() {
        stats.recordings++
        throw Error('Unexpected recording')
      },
    },
  })
  const event = (final, interim) => {
    const results = final.map((transcript) => Object.assign([{ transcript }], { isFinal: true }))
    if (interim) results.push(Object.assign([{ transcript: interim }], { isFinal: false }))
    return { results }
  }
  window.testSpeech = {
    stats,
    say: (final, interim) => active.onresult(event(final, interim)),
    end(error) {
      const speech = active
      active = undefined
      if (error) speech.onerror({ error })
      speech.onend?.()
    },
    hide() {
      const { onresult, onend } = active
      window.dispatchEvent(new Event('rgos:window-hidden'))
      // Simulate callbacks already queued before the window was hidden.
      onresult(event(['Late words']))
      onend()
    },
  }
}

const listeners = new Set()
let calls = 0
const runtime = createRuntime({
  path: ':memory:',
  memoryOptions: { env: {} },
  onChange: () => listeners.forEach((fn) => fn()),
  availability: async () => ({ claude: { ready: true } }),
  runWithFallback: async ([provider]) => {
    calls++
    return { provider, text: 'Received your message.' }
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
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  browser = await webkit.launch({ headless: true })
  for (const width of [1280, 390, 320]) {
    const phone = width < 700
    const { threadId } = await runtime.action({ type: 'createBot', name: 'Editor ' + width, order: ['claude'] })
    const page = await browser.newPage({
      viewport: { width, height: width === 320 ? 670 : 844 },
      isMobile: phone, hasTouch: phone, serviceWorkers: 'block',
    })
    const errors = []
    const sends = []
    const before = calls
    page.setDefaultTimeout(6000)
    page.on('pageerror', (error) => errors.push(error.message))
    await page.context().route('**/*', (route) => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin !== origin) return route.abort()
      if (url.pathname === '/api/action' && req.method() === 'POST') {
        const action = req.postDataJSON()
        if (action.type === 'send') sends.push(action)
      }
      return route.continue()
    })
    await page.addInitScript(mockSpeech)
    await page.goto(origin + '/n/' + threadId)
    const field = page.getByRole('textbox', { name: 'Message', exact: true })
    const button = (name) => page.getByRole('button', { name, exact: true })
    const mic = button('Dictate message')
    const stop = button('Stop dictation')
    const timer = page.locator('.dictation-control')
    const send = page.locator('.composer').getByRole('button', { name: 'Send', exact: true })
    const tap = (control) => phone ? control.tap() : control.click()
    const say = (final, interim) => page.evaluate(([a, b]) => window.testSpeech.say(a, b), [final, interim])
    const stats = () => page.evaluate(() => window.testSpeech.stats)

    await field.fill('Agenda.')
    await tap(mic)
    await expect(button('Start')).toHaveCount(0)
    await expect(stop).toBeVisible()
    assert.equal((await stats()).starts, 1)
    await say([], 'review')
    await expect(field).toHaveValue('Agenda. review')
    await say([], 'review notes')
    await expect(field).toHaveValue('Agenda. review notes')
    await say(['Review notes.'], 'plan Monday')
    await expect(field).toHaveValue('Agenda. Review notes. plan Monday')
    await say(['Review notes.'], 'plan Tuesday')
    await expect(field).toHaveValue('Agenda. Review notes. plan Tuesday')
    await expect(timer).toContainText(/\d+:(?:0[1-9]|[1-5]\d)/)
    for (const control of [field, timer, stop, send]) {
      await expect(control).toBeVisible()
      await expect(control).toBeInViewport({ ratio: 0.99 })
    }
    if (process.env.RGOS_SCREENSHOTS)
      await page.screenshot({
        path: join(process.env.RGOS_SCREENSHOTS, 'direct-dictation-' + width + '.png'),
        animations: 'disabled',
      })
    await tap(stop)
    assert.equal((await stats()).stops, 1)
    await say(['Review notes.', 'Plan Tuesday.'])
    await page.evaluate(() => window.testSpeech.end())
    await expect(field).toHaveValue('Agenda. Review notes. Plan Tuesday.')
    await expect(field).toBeEditable()
    await expect(timer).toBeHidden()
    await field.fill('Keep this edit.')
    await tap(mic)
    await page.evaluate(() => window.testSpeech.end('not-allowed'))
    await expect(mic).toBeVisible()
    await expect(field).toHaveValue('Keep this edit.')
    await expect(field).toBeEditable()
    assert.equal(sends.length, 0)

    // Hiding the chat while Send awaits final speech cancels delivery.
    await tap(mic)
    await say([], 'still speaking')
    await expect(field).toHaveValue('Keep this edit. still speaking')
    await tap(send)
    assert.equal((await stats()).stops, 2)
    await page.evaluate(() => window.testSpeech.hide())
    await expect(mic).toBeVisible()
    await expect(field).toBeEditable()
    await expect(field).not.toHaveValue(/Late words/)
    assert.equal(sends.length, 0)

    // Even an empty draft can be sent once interim words are visible.
    await field.fill('')
    await tap(mic)
    await say([], 'meet on Thursday')
    await expect(field).toHaveValue('meet on Thursday')
    await tap(send)
    assert.deepEqual(await stats(), { starts: 4, stops: 3, recordings: 0 })
    assert.equal(sends.length, 0)
    assert.equal(calls, before)
    await say(['Meet on Friday.'])
    await page.evaluate(() => window.testSpeech.end())
    await expect(page.locator('article.theirs').filter({ hasText: 'Received your message.' })).toBeVisible()
    await expect(field).toHaveValue('')
    await expect(mic).toBeVisible()
    assert.deepEqual(sends.map((action) => [action.threadId, action.text]), [[threadId, 'Meet on Friday.']])
    assert.equal(calls, before + 1)

    // Closing the mic without a final result leaves the words editable.
    // A rejected or late engine result cannot submit them.
    if (!phone) {
      await page.keyboard.press('Meta+d')
      await expect(stop).toBeVisible()
      await say([], 'unfinished')
      await page.keyboard.press('Meta+d')
      await page.evaluate(() => window.testSpeech.end())
      await expect(field).toHaveValue('unfinished')
      await expect(field).toBeEditable()
      await tap(mic)
      await say([], 'draft')
      await tap(send)
      await page.evaluate(() => window.testSpeech.end('network'))
      await expect(field).toHaveValue('unfinished draft')
      await expect(field).toBeEditable()
      await expect(timer).toBeHidden()
      assert.equal(sends.length, 1)
    }
    assert.deepEqual(errors, [])
    await page.close()
    console.log('PASS direct dictation, live edits, Stop, permission denial, hide and one final Send at ' + width)
  }
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
}
