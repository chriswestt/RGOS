// A turn with tools that breaks off starts again by itself in the same reply. When that
// does not help, Resume carries on there. His message is never posted a second time.
// Real scheduler, tool bridge and event stream. The model and the computer are made up.
import { chromium, webkit, expect } from '@playwright/test'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'

// Use the turn's local shim, one call after another. A turn may be asked to speak first.
async function tools({ command, args, env }, calls) {
  const child = spawn(command, args, { env })
  const lines = createInterface({ input: child.stdout })
  let id = 0
  try {
    async function ask(name, input) {
      const params = { name, arguments: input }
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method: 'tools/call', params }) + '\n')
      const [line] = await once(lines, 'line', { signal: AbortSignal.timeout(5000) })
      return JSON.parse(line).result
    }
    for (const [name, input] of calls) {
      let result = await ask(name, input)
      if (/^Nothing ran yet\. First call update_owner/.test(result.content[0].text)) result = await ask(name, input)
      expect(result.isError, name + ': ' + result.content[0].text).toBeFalsy()
    }
  } finally {
    lines.close()
    child.kill()
  }
}

const ran = []
const listeners = new Set()
const turns = []
const runtime = createRuntime({
  path: ':memory:',
  memoryOptions: { env: {} },
  agentTurns: true,
  availability: async () => ({ claude: { ready: true } }),
  onChange: () => listeners.forEach((fn) => fn()),
  botComputer: {
    slug: (name) => name.toLowerCase(),
    health: async () => ({ ok: true }),
    run: async (input) => (ran.push(input.command), { code: 0, stdout: 'ran ' + input.command, stderr: '' }),
    read: async () => ({ text: 'Notes' }),
    write: async () => ({ bytes: 1 }),
    list: async () => ({ entries: [] }),
    search: async () => ({ matches: [] }),
  },
  // Each call waits here until the check answers it or breaks it off.
  runWithFallback: async ([provider], prompt, hooks) => {
    hooks.onStart?.(provider)
    const { promise, resolve, reject } = Promise.withResolvers()
    turns.push({
      prompt,
      mcp: hooks.tools?.mcp,
      answer: resolve,
      fail: () => reject(Object.assign(Error(), { code: 'failed' })),
    })
    return { provider, text: JSON.stringify({ text: await promise }), attempts: [] }
  },
})
const server = createApp({
  runtime,
  push: { publicKey: null },
  subscribe: (changed) => {
    listeners.add(changed)
    return () => listeners.delete(changed)
  },
  dist: process.env.RGOS_TEST_DIST ?? fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
})

const paused = 'I got partway and then hit a problem. What I did is listed below. Choose Resume to carry on.'
let browser
try {
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://127.0.0.1:' + server.address().port
  const { threadId } = await runtime.action({ type: 'createBot', name: 'Nova', order: ['claude'] })
  const engine = process.env.RGOS_WEBKIT === '1' ? webkit : chromium
  browser = await engine.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 1100, height: 850 }, serviceWorkers: 'block' })
  page.setDefaultTimeout(8000)
  const errors = []
  page.on('pageerror', (e) => errors.push(e.message))
  await page.route('**/*', (route) =>
    new URL(route.request().url()).origin === origin ? route.continue() : route.abort(),
  )
  await page.goto(origin + '/n/' + threadId)
  const log = page.getByRole('log')
  const mine = (text) => log.locator('article.mine', { hasText: text })
  const live = log.locator('.live-task')
  const resume = log.getByRole('button', { name: 'Resume', exact: true })
  const stop = log.getByRole('button', { name: 'Stop', exact: true })
  const again = log.getByRole('button', { name: 'Send again' })
  const dialog = page.getByRole('dialog', { name: 'Task activity', exact: true })
  const called = async (count, why) => {
    await expect.poll(() => turns.length, { message: why, timeout: 8000 }).toBe(count)
    return turns[count - 1]
  }
  async function send(text) {
    const field = page.getByRole('textbox', { name: 'Message', exact: true })
    await field.fill(text)
    await field.press('Enter')
  }
  const reply = async () => (await runtime.snapshot()).messages.filter((m) => m.botId).at(-1)
  // Anything shown even for a moment while a turn starts again.
  const watch = () =>
    page.evaluate(() => {
      const log = document.querySelector('[role=log]')
      const seen = (window.carrySeen = new Set())
      window.carryWatch?.disconnect()
      const look = () => {
        const text = log.innerText
        for (const words of ['Send it again', 'Send again', 'Resume', 'hit a problem', 'Interrupted'])
          if (text.includes(words)) seen.add(words)
        const working = log.querySelectorAll('.live-task').length
        if (working !== 1) seen.add(working + ' working rows')
      }
      look()
      window.carryWatch = new MutationObserver(look)
      window.carryWatch.observe(log, { subtree: true, childList: true, characterData: true })
    })
  const glimpsed = () => page.evaluate(() => (window.carryWatch.disconnect(), [...window.carrySeen]))

  // Story 1: it carries on by itself.
  await send('Build the deck')
  const first = await called(1, 'story 1: the first call never started')
  await expect(live, 'story 1: no working reply after sending').toHaveCount(1)
  await tools(first.mcp, [
    ['update_owner', { text: 'On it, building the deck.' }],
    ['file_read', { path: 'knowledge/INDEX.md' }],
    ['computer_run', { command: 'make-deck' }],
  ])
  await expect(log.locator('.work-update'), 'story 1: the opening line is not shown').toHaveText(['On it, building the deck.'])
  await watch()
  first.fail()
  const second = await called(2, 'story 1: the turn did not start again by itself')
  expect(second.prompt, 'story 1: the second call was not told the turn broke off').toContain('This turn broke off partway')
  await expect(mine('Build the deck'), 'story 1: not exactly one owner bubble during the retry').toHaveCount(1)
  await expect(live, 'story 1: the reply does not show as working during the retry').toHaveCount(1)
  await expect(again, 'story 1: a Send again button during the retry').toHaveCount(0)
  await expect(resume, 'story 1: a Resume button during the retry').toHaveCount(0)
  await expect(log, 'story 1: error text during the retry').not.toContainText(/Send it again|hit a problem/)
  await expect(log.locator('.work-update'), 'story 1: the opening line changed on retry').toHaveText(['On it, building the deck.'])
  expect(await glimpsed(), 'story 1: shown for a moment while it started again').toEqual([])
  second.answer('Deck is done.')
  await expect(log.locator('article.theirs', { hasText: 'Deck is done.' }), 'story 1: no finished reply').toHaveCount(1)
  await expect(live, 'story 1: still shows as working after the answer').toHaveCount(0)
  await expect(mine('Build the deck'), 'story 1: not exactly one owner bubble at the end').toHaveCount(1)
  await expect(log, 'story 1: "Send it again" is on the page').not.toContainText('Send it again')
  await expect(again, 'story 1: a Send again button after the answer').toHaveCount(0)
  await expect(resume, 'story 1: a Resume button after the answer').toHaveCount(0)
  expect(turns.length, 'story 1: the model was called more than twice').toBe(2)
  expect(ran, 'story 1: the computer ran something else').toEqual(['make-deck'])
  console.log('PASS a broken turn starts again by itself, still working, one owner message, no Send again')

  // Story 2: both automatic tries break too, then Resume.
  await send('Email the list')
  for (let i = 0; i < 3; i++) {
    const turn = await called(3 + i, 'story 2: try ' + (i + 1) + ' never started')
    await tools(turn.mcp, [['computer_run', { command: 'send-' + (i + 1) }]])
    turn.fail()
  }
  const stuck = log.locator('article.theirs', { hasText: paused })
  await expect(stuck, 'story 2: the reply does not say it paused partway').toHaveCount(1)
  const id = (await reply()).id
  expect((await reply()).status, 'story 2: the server reply is not paused').toBe('paused')
  await expect(live, 'story 2: still shows as working once paused').toHaveCount(0)
  await expect(stuck.getByRole('button', { name: 'Resume', exact: true }), 'story 2: no Resume under the reply').toBeVisible()
  await expect(stuck.getByRole('button', { name: 'Stop', exact: true }), 'story 2: no Stop under the reply').toBeVisible()
  await expect(resume, 'story 2: more than one Resume').toHaveCount(1)
  await expect(stop, 'story 2: more than one Stop').toHaveCount(1)
  await expect(again, 'story 2: a Send again button').toHaveCount(0)
  expect(turns.length, 'story 2: more than two automatic tries').toBe(5)
  await stuck.getByRole('button', { name: 'Message actions', exact: true }).press('Enter')
  await expect(page.getByRole('menuitem', { name: 'Send again' }), 'story 2: Send again in the reply menu').toHaveCount(0)
  await page.getByRole('menuitem', { name: 'Task activity', exact: true }).click()
  const trail = dialog.locator('.action-trail > button')
  await expect(trail, 'story 2: the step count is wrong').toHaveText('5 steps')
  await trail.click()
  const steps = dialog.locator('.action-trail ol li')
  await expect(steps, 'story 2: the steps are not listed').toHaveText([
    /Ran a script/,
    'Picked up where it broke off',
    /Ran a script/,
    'Picked up where it broke off',
    /Ran a script/,
  ])
  await page.keyboard.press('Escape')
  await expect(dialog).toHaveCount(0)

  const row = await stuck.elementHandle()
  await resume.click()
  const fourth = await called(6, 'story 2: Resume did not start another call')
  expect(fourth.prompt, 'story 2: the resumed call was not told the turn broke off').toContain('This turn broke off partway')
  await expect(live, 'story 2: not working after Resume').toHaveCount(1)
  await expect(resume, 'story 2: Resume stays after it was chosen').toHaveCount(0)
  await expect(log, 'story 2: the pause text stays while working').not.toContainText(paused)
  await expect(mine('Email the list'), 'story 2: a second owner bubble on Resume').toHaveCount(1)
  fourth.answer('All sent.')
  await expect(log.locator('article.theirs', { hasText: 'All sent.' }), 'story 2: no finished reply').toHaveCount(1)
  expect((await reply()).id, 'story 2: the answer is in a different reply').toBe(id)
  expect((await reply()).text).toBe('All sent.')
  await expect
    .poll(() => row.evaluate((el) => el.isConnected && el.textContent), { message: 'story 2: the paused row did not take the answer' })
    .toContain('All sent.')
  await expect(mine('Email the list'), 'story 2: not exactly one owner bubble').toHaveCount(1)
  await expect(log.locator('article.mine .msg'), 'story 2: a message was posted again').toHaveText(['Build the deck', 'Email the list'])
  await expect(log, 'story 2: the pause text is still in the chat').not.toContainText(paused)
  await expect(resume.or(stop).or(again), 'story 2: buttons left under the finished reply').toHaveCount(0)
  expect(errors, 'errors in the page').toEqual([])
  console.log('PASS two automatic tries, then Resume and Stop with the steps, and Resume finishes in the same reply')
} finally {
  await browser?.close()
  runtime.close()
  for (const turn of turns) turn.answer('Closed.')
  server.closeAllConnections()
  server.close()
}
