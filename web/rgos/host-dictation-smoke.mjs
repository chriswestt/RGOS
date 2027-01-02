// Run the real WebKit audio graph, worklet, HTTP and composer. Only the
// microphone (a silent-to-the-speakers oscillator) and Whisper are fakes.
import { expect, webkit } from '@playwright/test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'

function syntheticInput() {
  Object.defineProperties(window, {
    SpeechRecognition: { value: undefined },
    webkitSpeechRecognition: { value: undefined },
  })
  window.mic = { mode: 'normal', opened: 0, stopped: 0 }
  Object.defineProperty(navigator, 'mediaDevices', {
    value: {
      async getUserMedia({ audio }) {
        if (!audio) throw Error()
        if (mic.mode === 'denied') throw new DOMException('Permission denied', 'NotAllowedError')
        const source = new AudioContext()
        const out = source.createMediaStreamDestination()
        const tone = source.createOscillator()
        const gain = source.createGain()
        gain.gain.value = mic.mode === 'quiet' ? 0 : 0.25
        tone.connect(gain).connect(out)
        tone.start()
        mic.opened++
        const track = out.stream.getAudioTracks()[0]
        mic.track = track
        const stop = track.stop.bind(track)
        track.stop = () => {
          mic.stopped++
          stop()
          void source.close()
        }
        await source.resume()
        return out.stream
      },
    },
  })
}

const listeners = new Set()
const runtime = createRuntime({
  path: ':memory:',
  memoryOptions: { env: {} },
  onChange: () => listeners.forEach((fn) => fn()),
  availability: async () => ({ claude: { ready: true } }),
  runWithFallback: async ([provider]) => ({ provider, text: 'Received.' }),
})
let transcript = ''
let delay = false
const clips = []
let resume
const server = createApp({
  runtime,
  subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)),
  push: { publicKey: null },
  dist: process.env.RGOS_TEST_DIST ?? fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
  async dictation(pcm) {
    clips.push(pcm)
    if (delay) await new Promise((done) => { resume = done })
    return { text: transcript }
  },
})
let browser
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  browser = await webkit.launch({ headless: true })
  for (const width of [1280, 390]) {
    const phone = width < 700
    const { threadId } = await runtime.action({ type: 'createBot', name: 'Reviewer ' + width, order: ['claude'] })
    const page = await browser.newPage({
      viewport: { width, height: 844 }, isMobile: phone, hasTouch: phone, serviceWorkers: 'block',
    })
    const errors = []
    const sends = []
    page.setDefaultTimeout(8000)
    page.on('pageerror', (error) => errors.push(error.message))
    await page.route('**/*', (route) => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin !== origin) return route.abort()
      if (url.pathname === '/api/action' && req.method() === 'POST') {
        const action = req.postDataJSON()
        if (action.type === 'send') sends.push(action.text)
      }
      return route.continue()
    })
    await page.addInitScript(syntheticInput)
    await page.goto(origin + '/n/' + threadId)
    const field = page.getByRole('textbox', { name: 'Message', exact: true })
    const mic = page.getByRole('button', { name: 'Dictate message', exact: true })
    const stop = page.getByRole('button', { name: 'Stop dictation', exact: true })
    const send = page.locator('.composer').getByRole('button', { name: 'Send', exact: true })
    const tap = (control) => phone ? control.tap() : control.click()
    const mode = (name) => page.evaluate((value) => { window.mic.mode = value }, name)
    const closed = () => page.evaluate(() => window.mic.opened === window.mic.stopped && window.mic.track.readyState === 'ended')

    await field.fill('Agenda.')
    transcript = 'review notes'
    await tap(mic)
    await expect(stop).toBeVisible()
    await expect(field).toHaveValue('Agenda. review notes')
    await expect(stop).toContainText(/0:0[1-9]/)
    await expect(send).toBeInViewport({ ratio: 0.99 })
    assert.equal(clips.at(-1).length, 64000)
    transcript = 'Review notes.'
    await tap(stop)
    await expect(field).toHaveValue('Agenda. Review notes.')
    await expect(field).toBeEditable()
    assert.ok(await closed())
    assert.deepEqual(sends, [])

    await mode('denied')
    await tap(mic)
    await expect(page.getByText(/Allow microphone access for RGOS/)).toBeVisible()
    await expect(field).toHaveValue('Agenda. Review notes.')
    await mode('quiet')
    const count = clips.length
    await tap(mic)
    await expect(stop).toContainText(/0:0[1-9]/)
    await expect(send).toBeDisabled()
    await tap(stop)
    await expect(page.getByText(/No speech detected/)).toBeVisible()
    assert.equal(clips.length, count)
    assert.ok(await closed())

    // Send can be tapped immediately after speaking, before the first preview.
    await mode('normal')
    await field.fill('')
    delay = true
    transcript = 'Meet on Friday.'
    await tap(mic)
    await tap(send)
    await expect.poll(() => !!resume).toBe(true)
    assert.deepEqual(sends, [])
    assert.ok(await closed())
    delay = false
    resume()
    resume = undefined
    await expect(page.locator('article.theirs').filter({ hasText: 'Received.' })).toBeVisible()
    await expect(field).toHaveValue('')
    assert.deepEqual(sends, ['Meet on Friday.'])

    // Hiding the window cancels a pending send. A late response stays inert.
    delay = true
    await tap(mic)
    await tap(send)
    await expect.poll(() => !!resume).toBe(true)
    await page.evaluate(() => window.dispatchEvent(new Event('rgos:window-hidden')))
    delay = false
    resume()
    resume = undefined
    await expect(mic).toBeVisible()
    await expect(field).toBeEditable()
    assert.ok(await closed())
    assert.deepEqual(sends, ['Meet on Friday.'])
    assert.deepEqual(errors, [])
    await page.close()
    console.log('PASS private dictation with WebKit audio capture, permission denial, Stop, Send and hide at ' + width)
  }
} finally {
  resume?.()
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
}
