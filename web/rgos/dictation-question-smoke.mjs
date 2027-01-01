// Real production UI, HTTP, task worker and SSE, with deterministic provider responses.
// A bot's questions open by themselves over the message box. Not while the owner is
// speaking to a dictation app: his words are pasted when he stops and need the box.
import { chromium, webkit, expect } from '@playwright/test'
import { once } from 'node:events'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'
import { PROVIDERS, runWithFallback } from '../../rgos/server/providers.mjs'

const listeners = new Set()
const gates = new Map()
const gate = (task) => gates.get(task) ?? gates.set(task, Promise.withResolvers()).get(task)
const fixture = JSON.stringify({
  text: 'Two choices will help me shape the edit.',
  questions: [
    { question: 'Where will you post the video?', options: ['Instagram Reels', 'YouTube', 'LinkedIn'] },
    { question: 'How should the opening feel?', options: ['Fast and playful', 'Quiet and cinematic'] },
  ],
})
const runtime = createRuntime({
  path: ':memory:',
  memoryOptions: { env: {} },
  availability: async () => Object.fromEntries(PROVIDERS.map((id) => [id, { ready: true }])),
  onChange: () => listeners.forEach((fn) => fn()),
  runWithFallback: (order, prompt, hooks) =>
    runWithFallback(order, prompt, {
      ...hooks,
      run: async (provider, text) => gate(text.split('Current task: ').at(-1)).promise,
    }),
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
let browser
try {
  browser = await (process.env.RGOS_WEBKIT === '0' ? chromium : webkit).launch({ headless: true })
  // One chat for each case, so no answer of one is taken for another.
  async function chat(name, task) {
    const { threadId } = await runtime.action({ type: 'createBot', name, order: ['claude'] })
    const page = await browser.newPage({ viewport: { width: 1260, height: 820 }, serviceWorkers: 'block' })
    page.setDefaultTimeout(7500)
    const errors = []
    page.on('pageerror', (e) => errors.push(e.message))
    await page.route('**/*', (r) => (new URL(r.request().url()).origin === origin ? r.continue() : r.abort()))
    await page.goto(origin + '/n/' + threadId)
    const composer = page.getByRole('textbox', { name: 'Message', exact: true })
    const dialog = page.getByRole('dialog', { name: 'Questions from ' + name })
    const answer = page.getByRole('button', { name: 'Answer 2 questions', exact: true })
    // Sent from the keyboard, the cursor stays in the box, which is empty again.
    await composer.fill(task)
    await expect(async () => {
      if (await composer.inputValue()) await composer.press('Enter')
      await expect(composer).toHaveValue('', { timeout: 1000 })
    }).toPass()
    await expect(composer).toBeFocused()
    const asks = () => gate(task).resolve(fixture)
    return { page, composer, dialog, answer, asks, errors }
  }

  // 1. He holds a key to talk. The questions arrive. The box keeps the cursor.
  {
    const { page, composer, dialog, answer, asks, errors } = await chat('Nova', 'Plan the shoot')
    await page.keyboard.down('Control')
    await page.waitForTimeout(800)
    asks()
    await expect(answer).toBeVisible()
    await page.waitForTimeout(500)
    await expect(dialog, 'the questions opened over the box while a dictation key was held').toHaveCount(0)
    await expect(composer).toBeFocused()
    // He lets go, and the words arrive as a paste does.
    await page.keyboard.up('Control')
    await page.keyboard.insertText('Spoken words')
    await expect(composer).toHaveValue('Spoken words')
    // The card is still there to answer.
    await answer.click()
    await expect(dialog).toBeVisible()
    expect(errors).toEqual([])
    await page.close()
    console.log('PASS questions that arrive while a key is held to talk leave the cursor in the box')
  }

  // 2. Hands-free: a short press starts it, and nothing is held while he speaks.
  {
    const { page, composer, dialog, answer, asks, errors } = await chat('Ada', 'Cut the teaser')
    await page.keyboard.down('Alt')
    await page.keyboard.up('Alt')
    await page.waitForTimeout(1500)
    asks()
    await expect(answer).toBeVisible()
    await page.waitForTimeout(500)
    await expect(dialog, 'the questions opened over the box during hands-free speaking').toHaveCount(0)
    await expect(composer).toBeFocused()
    await page.keyboard.down('Alt')
    await page.keyboard.up('Alt')
    await page.keyboard.insertText('Spoken words')
    await expect(composer).toHaveValue('Spoken words')
    expect(errors).toEqual([])
    await page.close()
    console.log('PASS questions that arrive during hands-free speaking leave the cursor in the box')
  }

  // 3. A click into the box after the short press does not end it.
  {
    const { page, composer, dialog, answer, asks, errors } = await chat('Mia', 'Pick the music')
    await page.keyboard.down('Alt')
    await page.keyboard.up('Alt')
    await composer.click()
    await page.waitForTimeout(800)
    asks()
    await expect(answer).toBeVisible()
    await page.waitForTimeout(500)
    await expect(dialog, 'a click ended hands-free speaking').toHaveCount(0)
    await expect(composer).toBeFocused()
    expect(errors).toEqual([])
    await page.close()
    console.log('PASS a click during hands-free speaking does not end it')
  }

  // 4. Nobody is speaking: the questions open by themselves, as before. A key pressed
  // with a click is a shortcut, not the start of a dictation.
  {
    const { page, composer, dialog, asks, errors } = await chat('Kit', 'Write the hook')
    await page.keyboard.down('Alt')
    await composer.click()
    await page.keyboard.up('Alt')
    await page.waitForTimeout(10500)
    asks()
    await expect(dialog).toBeVisible()
    expect(errors).toEqual([])
    await page.close()
    console.log('PASS with no dictation under way the questions still open by themselves')
  }
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
}
