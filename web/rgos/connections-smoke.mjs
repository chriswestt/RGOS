// Exercise the built phone UI and real request handling with in-memory fakes.
// No provider CLI, Terminal, Orgo account or external network is required.
import { chromium, expect, webkit } from '@playwright/test'
import assert from 'node:assert/strict'
import { Buffer } from 'node:buffer'
import { once } from 'node:events'
import process from 'node:process'
import { fileURLToPath } from 'node:url'
import { createApp } from '../../rgos/server/http.mjs'
import { createRuntime } from '../../rgos/server/runtime.mjs'
import { PROVIDERS, binaries } from '../../rgos/server/providers.mjs'

let enabled = false
let signedIn = true
const configured = {}
const ended = Date.now() - 60_000
let connected = false
let managed = false
let recoveryLocked = false
let legacy = false
let legacyUnavailable = false
const actions = []
let signIn
const key = 'sk_example_only_offline_smoke_test'
const machine = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'
function providerStatus() {
  return {
    canLaunch: true,
    signIn,
    providers: PROVIDERS.map((id) => ({
      id,
      client: binaries[id],
      installed: id !== 'grok',
      managed: false,
      enabled: id === 'chatgpt' && enabled,
      needsModel: id === 'grok' || id === 'gemini',
      model: '',
      installUrl: '/unused',
      ...configured[id],
    })),
  }
}
const subscriptions = {
  status: providerStatus,
  action(data) {
    assert.equal(data.provider, 'chatgpt')
    assert(!Object.hasOwn(data, 'method'))
    actions.push(data.action)
    switch (data.action) {
      case 'connect':
        assert.deepEqual(data, { action: 'connect', provider: 'chatgpt', confirmed: true })
        signIn = { ticket: crypto.randomUUID(), provider: 'chatgpt', phase: 'browser' }
        break
      case 'cancelSignIn':
        assert.equal(data.ticket, signIn.ticket)
        signIn.phase = 'cancelled'
        break
      case 'disable':
        enabled = false
        break
      case 'check':
        assert.deepEqual(data, { action: 'check', provider: 'chatgpt' })
        signedIn = !signedIn
        break
      default:
        assert.fail('Unexpected subscription action')
    }
    return providerStatus()
  },
}
const captures = []
function computerStatus() {
  if (recoveryLocked) return { configured: true, state: 'locked', managed: 'env' }
  const settings = {
    ...(managed ? { managed: 'env' } : connected ? { managed: 'memory' } : {}),
    ...(legacy ? { legacy: true } : {}),
    ...(legacyUnavailable ? { legacyUnavailable: true } : {}),
  }
  return connected
    ? {
        configured: true,
        ...settings,
        state: 'running',
        diskGB: 128,
        ramGB: 8,
        screens: 2,
        displays: [{ id: 'default' }, { id: 'screen-100', width: 1280, height: 720 }],
      }
    : { configured: false, state: 'unconfigured', ...settings }
}
const computer = {
  status: computerStatus,
  screenshot(screen) {
    captures.push(screen)
    return Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
      'base64',
    )
  },
  action(data) {
    actions.push(data.action)
    if (data.action === 'allowSharedPreview') {
      assert.deepEqual(data, { action: 'allowSharedPreview', id: machine, confirmed: true })
      assert(recoveryLocked)
      recoveryLocked = false
      return computerStatus()
    }
    if (data.action === 'removeLegacy') {
      assert.deepEqual(data, { action: 'removeLegacy' })
      assert(legacy)
      legacy = false
      return computerStatus()
    }
    assert(!managed)
    if (data.action === 'list') {
      assert.deepEqual(data, { action: 'list', key })
      return {
        computers: [
          { id: 'cccccccc-bbbb-4ccc-8ddd-eeeeeeeeeeee', name: 'Other desktop', state: 'stopped' },
          { id: machine, name: 'Shared workspace', state: 'running', diskGB: 128 },
        ],
      }
    }
    if (data.action === 'connect') {
      assert.deepEqual(data, { action: 'connect', key, id: machine })
      connected = true
    } else {
      assert.deepEqual(data, { action: 'disconnect' })
      connected = false
    }
    return computerStatus()
  },
}
const runtime = createRuntime({
  path: ':memory:',
  memoryOptions: { env: {} },
  availability: async () =>
    Object.fromEntries(
      PROVIDERS.map((id) => [
        id,
        {
          ready: configured[id]?.enabled ?? (id === 'chatgpt' && enabled && signedIn),
          reason: 'Offline test',
          ...(id === 'chatgpt' ? { lastAttempt: { outcome: 'quota', ended } } : {}),
        },
      ]),
    ),
  runWithFallback: async () => assert.fail('Setup must not run a model'),
})
const server = createApp({
  runtime,
  subscriptions,
  computer,
  push: { publicKey: null },
  dist: process.env.RGOS_TEST_DIST ?? fileURLToPath(new URL('../../rgos/dist', import.meta.url)),
  subscribe: () => () => {},
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const url = 'http://127.0.0.1:' + server.address().port
let browser
try {
  browser =
    process.env.RGOS_WEBKIT === '1'
      ? await webkit.launch({ headless: true })
      : await chromium.launch({ headless: true })
  const page = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
    serviceWorkers: 'block',
  })
  page.setDefaultTimeout(7000)
  const errors = []
  await page.context().route('**/*', (route) => {
    if (new URL(route.request().url()).origin === url) return route.continue()
    errors.push('Unexpected external request')
    return route.abort()
  })
  page.on('pageerror', (err) => errors.push(err.message))
  page.on('response', (res) => {
    if (res.status() >= 400) errors.push(res.status() + ' ' + new URL(res.url()).pathname)
  })
  const dialog = page.getByRole('dialog', { name: 'Connect apps' })
  const model = dialog.getByRole('region', { name: 'Configured model' })
  const btn = (name) => dialog.getByRole('button', { name, exact: true })
  const search = dialog.getByRole('searchbox', { name: 'Search apps' })
  const portrait = async () =>
    assert(
      await dialog.evaluate(
        (el) =>
          [el, ...el.querySelectorAll('.ca-scroll,.ca-configured,.ca-configured b')].every(
            (node) => node.scrollWidth <= node.clientWidth + 1,
          ) && document.documentElement.scrollWidth <= window.innerWidth,
      ),
    )
  async function screenshot(name) {
    if (process.env.RGOS_SCREENSHOTS)
      await page.screenshot({
        animations: 'disabled',
        path: process.env.RGOS_SCREENSHOTS + '/connections-' + name + '.png',
      })
  }

  await page.goto(url)
  await page.getByRole('button', { name: 'Connect apps', exact: true }).first().click()
  await expect(btn('Connect ChatGPT')).toBeVisible()
  await expect(btn('Connect Orgo')).toBeVisible()
  await portrait()
  await screenshot('catalog')
  await search.fill('OpenAI')
  await expect(btn('Connect ChatGPT')).toBeVisible()
  await expect(btn('Connect Claude')).toHaveCount(0)
  await search.fill('unknown app')
  await btn('Show all apps').click()
  await expect(search).toHaveValue('')
  await btn('Subscriptions').click()
  await expect(btn('Connect Orgo')).toHaveCount(0)
  await btn('Connect ChatGPT').click()
  await expect(dialog.getByText('Limit reached')).toHaveCount(0)
  await expect(model).toHaveCount(0)
  await expect(dialog).toContainText('Codex can use existing credits')
  const plan = dialog.getByRole('link', { name: 'Check plan rules' })
  await expect(plan).toHaveAttribute('href', /^https:\/\/help\.openai\.com\/en\/articles\/12642688-/)
  await expect(plan).toHaveAttribute('rel', /noreferrer/)
  await expect(btn('Device code')).toHaveCount(0)
  await expect(btn('Open sign-in')).toHaveCount(0)
  await expect(btn('Show command')).toHaveCount(0)
  await expect(dialog).not.toContainText('Terminal')
  await expect(dialog.getByRole('textbox')).toHaveCount(0)
  await expect(btn('Connect ChatGPT')).toBeDisabled()
  await dialog.getByRole('checkbox').check()
  await portrait()
  await screenshot('subscription')
  await btn('Connect ChatGPT').click()
  await expect(dialog.getByRole('status')).toContainText('Finish signing in on your Mac')
  await btn('Cancel sign-in').click()
  await expect(btn('Connect ChatGPT')).toBeDisabled()
  await dialog.getByRole('checkbox').check()
  await btn('Connect ChatGPT').click()
  await expect(btn('Cancel sign-in')).toBeVisible()
  await btn('Connect apps').click()
  await btn('Connect ChatGPT').click()
  await expect(btn('Cancel sign-in')).toBeVisible()
  await screenshot('browser')
  signIn.phase = 'connected'
  enabled = true
  await expect(dialog.getByText('Signed in with Codex')).toBeVisible()
  await expect(model.locator('b')).toHaveText('Official client default')
  await expect(plan).toHaveAttribute('href', /^https:\/\/help\.openai\.com\/en\/articles\/12642688-/)
  await expect(dialog.getByText('Last ChatGPT attempt across all bots')).toBeVisible()
  await expect(dialog.getByText('Limit reached')).toBeVisible()
  await expect(dialog.locator('time')).toHaveAttribute('datetime', new Date(ended).toISOString())
  await expect(dialog.getByText(/Check usage and billing with ChatGPT/)).toBeVisible()
  await page.setViewportSize({ width: 320, height: 640 })
  await screenshot('signed-in')
  await portrait()
  await btn('Check sign-in').tap()
  await expect(dialog.getByText('Check your sign-in')).toBeVisible()
  await expect(model.locator('b')).toHaveText('Official client default')
  await expect(dialog.getByText('Limit reached')).toBeVisible()
  await btn('Check again').tap()
  await expect(dialog.getByText('Signed in with Codex')).toBeVisible()
  await expect(dialog.getByRole('status')).toContainText('Sign-in checked. No task was sent.')
  await expect(dialog.getByText('Limit reached')).toBeVisible()
  await btn('Connect apps').click()
  await btn('Connected').click()
  await expect(btn('Manage ChatGPT')).toContainText('Last attempt · Limit reached')
  await expect(btn('Manage ChatGPT')).toHaveAccessibleDescription(/Signed in with Codex.+Limit reached/)
  await portrait()
  await page.setViewportSize({ width: 390, height: 844 })
  await btn('Manage ChatGPT').click()
  await btn('Disconnect ChatGPT').click()
  await expect(model).toHaveCount(0)
  await expect(btn('Connect ChatGPT')).toBeDisabled()
  await expect(btn('Disconnect ChatGPT')).toHaveCount(0)
  await btn('Connect apps').click()
  await expect(dialog.getByText('No connections yet', { exact: false })).toBeVisible()

  await btn('Computers').click()
  await btn('Connect Orgo').click()
  await expect(btn('Enter ID')).toHaveAttribute('aria-pressed', 'true')
  await expect(btn('Find computers')).toHaveCount(0)
  await expect(dialog.getByText(/also grants file access/)).toBeVisible()
  const secret = dialog.getByLabel('Orgo API key')
  await expect(secret).toHaveAttribute('type', 'password')
  await expect(secret).toHaveAttribute('autocomplete', 'off')
  await expect(secret).toHaveAccessibleDescription(/memory until you disconnect or restart/)
  await expect(dialog).toContainText('This session only')
  await expect(dialog).toContainText('RGOS → Connect Orgo…')
  await expect(dialog).toContainText('Keychain')
  await expect(dialog).not.toContainText('saved in plain text')
  await expect(btn('Connect computer')).toBeDisabled()
  await screenshot('computer')
  await secret.fill(key)
  await expect(btn('Connect computer')).toBeDisabled()
  await dialog.getByLabel('Computer ID', { exact: true }).fill(machine)
  await btn('Connect computer').click()
  await expect(dialog.getByText('Computer online')).toBeVisible()
  await expect(dialog.getByText(/128 GB disk/)).toBeVisible()
  await expect(secret).toHaveCount(0)
  await expect(dialog).toContainText('Closing this tab keeps the connection active.')
  assert.equal(
    await page.evaluate(
      (value) => [localStorage, sessionStorage].some((store) => JSON.stringify(store).includes(value)),
      key,
    ),
    false,
  )
  assert.deepEqual(captures, [])
  await btn('Screen 100').click()
  await btn('Show preview').click()
  const image = dialog.getByRole('img', { name: 'Shared computer screen' })
  await expect(image).toBeVisible()
  await expect(dialog.getByText(/1280 × 720/)).toBeVisible()
  assert.deepEqual(captures, ['screen-100'])
  await btn('Main screen').click()
  await expect(image).toHaveCount(0)
  await btn('Watch every 5s').click()
  await expect(image).toBeVisible()
  await expect.poll(() => captures.length, { timeout: 8000 }).toBe(3)
  await btn('Pause updates').click()
  assert.deepEqual(captures, ['screen-100', 'default', 'default'])
  await btn('Hide').click()
  await expect(image).toHaveCount(0)
  await portrait()
  await btn('Disconnect').click()
  await expect(btn('Confirm disconnect')).toBeVisible()
  assert.equal(connected, true)
  await btn('Confirm disconnect').click()
  await expect(secret).toHaveValue('')
  await expect(dialog).toContainText('This session only')
  await btn('Close dialog').click()
  await expect(dialog).toHaveCount(0)

  await page.goto(url + '/?connect=apps')
  await expect(search).toBeVisible()
  await btn('Connect Claude').click()
  await expect(btn('Connect Claude Code')).toBeDisabled()
  await expect(dialog).not.toContainText('Terminal')
  await expect(btn('Show command')).toHaveCount(0)
  await screenshot('claude')
  await expect(dialog).toContainText('Claude may charge usage credits')
  await expect(plan).toHaveAttribute('href', /^https:\/\/support\.claude\.com\//)
  await expect(btn('Device code')).toHaveCount(0)
  await expect(dialog.getByRole('textbox')).toHaveCount(0)
  await btn('Connect apps').click()
  await btn('Connect Gemini').click()
  await expect(dialog).toContainText('Standard Workspace alone')
  await expect(plan).toHaveAttribute('href', 'https://antigravity.google/docs/plans/')
  await dialog.getByRole('checkbox').check()
  await expect(btn('Verify and connect')).toBeDisabled()
  await dialog.getByRole('textbox').fill('gemini-test-model')
  await expect(dialog.getByRole('checkbox')).not.toBeChecked()
  await btn('Connect apps').click()
  await btn('Connect Grok').click()
  await expect(dialog.getByRole('link', { name: 'Get Grok Build' })).toHaveAttribute('href', '/unused')
  await expect(btn('Open sign-in')).toHaveCount(0)
  await btn('Check again').click()
  await expect(dialog.getByRole('alert')).toContainText('Client not found yet')
  await btn('Close dialog').click()

  await page.goto(url + '/?connect=computer')
  await expect(btn('Enter ID')).toHaveAttribute('aria-pressed', 'true')
  await btn('Choose from list').tap()
  await expect(dialog.getByText(/default workspace/)).toBeVisible()
  await expect(btn('Find computers')).toBeDisabled()
  await secret.fill(key)
  await btn('Find computers').click()
  const choice = dialog.getByRole('button', { name: /Shared workspace/ })
  await expect(choice).toHaveAttribute('aria-pressed', 'false')
  await expect(btn('Connect computer')).toBeDisabled()
  assert.equal(connected, false)
  await choice.click()
  await expect(choice).toHaveAttribute('aria-pressed', 'true')
  await btn('Connect computer').click()
  await expect(dialog.getByText('Computer online')).toBeVisible()
  await btn('Disconnect').click()
  await btn('Confirm disconnect').click()
  await expect(secret).toHaveValue('')
  await btn('Close dialog').click()

  // An old host credential is never loaded or removed on open. Explicit
  // removal must be independent of the current connection, including on Mac.
  const orgo = url + '/?connect=computer'
  legacy = true
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(orgo)
  await expect(secret).toHaveValue('')
  await expect(dialog).toContainText('RGOS ignores that entry.')
  await expect(btn('Show preview')).toHaveCount(0)
  const before = actions.length
  await btn('Remove saved key').tap()
  await expect(btn('Confirm removal')).toBeVisible()
  await expect(dialog).toContainText('revoke it in Orgo')
  await expect(dialog.getByText('Old saved key', { exact: true })).toBeInViewport()
  await expect(btn('Confirm removal')).toBeInViewport()
  await portrait()
  await screenshot('orgo-removal-phone')
  await btn('Cancel').tap()
  assert(legacy)
  assert.equal(actions.length, before)
  await secret.fill(key)
  await dialog.getByLabel('Computer ID', { exact: true }).fill(machine)
  await btn('Connect computer').tap()
  await expect(btn('Disconnect')).toBeVisible()
  await page.goto(orgo)
  await expect(btn('Disconnect')).toBeVisible()
  await expect(btn('Remove saved key')).toBeVisible()
  await expect(dialog).toContainText('This session only')
  await portrait()
  await btn('Disconnect').tap()
  await btn('Confirm disconnect').tap()
  await expect(secret).toHaveValue('')
  await expect(btn('Remove saved key')).toBeVisible()
  assert(legacy && !connected)
  await page.setViewportSize({ width: 1280, height: 820 })
  connected = true
  managed = true
  await page.goto(orgo)
  await expect(btn('Show preview')).toBeVisible()
  await expect(dialog).toContainText('Managed by the host')
  await expect(dialog).toContainText('Remove Orgo settings…')
  await expect(btn('Disconnect')).toHaveCount(0)
  await expect(secret).toHaveCount(0)
  await portrait()
  await screenshot('orgo-managed')
  await btn('Remove saved key').click()
  await btn('Confirm removal').click()
  await expect(dialog.getByRole('status')).toContainText('Old saved key removed')
  await expect(btn('Remove saved key')).toHaveCount(0)
  await expect(btn('Show preview')).toBeVisible()
  assert(connected && !legacy)
  recoveryLocked = true
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(orgo)
  await expect(btn('Allow shared previews')).toBeDisabled()
  await expect(btn('Show preview')).toHaveCount(0)
  await portrait()
  await dialog.getByLabel('Shared computer ID').fill(machine)
  await btn('Allow shared previews').click()
  await expect(btn('Show preview')).toBeVisible()
  await page.goto(orgo)
  await expect(btn('Show preview')).toBeVisible()
  await expect(btn('Remove saved key')).toHaveCount(0)
  connected = false
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto(orgo)
  await expect(dialog).toContainText('Set up Orgo on the host')
  await expect(secret).toHaveCount(0)
  await expect(btn('Remove saved key')).toHaveCount(0)
  managed = false
  legacyUnavailable = true
  await page.goto(orgo)
  await expect(dialog.getByRole('alert')).toContainText('couldn’t check')
  await expect(secret).toHaveValue('')
  await expect(btn('Remove saved key')).toHaveCount(0)
  await portrait()
  legacyUnavailable = false
  assert.equal(captures.length, 3)

  // Exercise saved selections separately from sign-in and historical usage.
  // Use the maximum permitted ID length to catch narrow-screen overflow.
  const gemini = 'gemini-' + 'a'.repeat(93)
  const grok = 'grok-1234.56-example'
  Object.assign(configured, {
    chatgpt: { enabled: true },
    claude: { enabled: true, managed: true },
    gemini: { enabled: true, model: gemini },
    grok: { installed: true, enabled: true, managed: true, model: grok },
  })
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: width === 320 ? 640 : 820 })
    await page.goto(url + '/?connect=apps')
    for (const [name, value, link] of [
      ['ChatGPT', 'Official client default', /^https:\/\/help\.openai\.com\//],
      ['Claude', 'Official client default', /^https:\/\/support\.claude\.com\//],
      ['Gemini', gemini, 'https://antigravity.google/docs/plans/'],
      ['Grok', grok, 'https://docs.grok.com/build/agents-window/models-and-pricing'],
    ]) {
      await btn('Manage ' + name).click()
      await expect(model.locator('b')).toHaveText(value)
      await expect(model).not.toContainText(/attempt|Limit reached/)
      await expect(dialog.getByText('Last ' + name + ' attempt across all bots')).toBeVisible()
      await expect(plan).toHaveAttribute('href', link)
      await expect(plan).toHaveAttribute('rel', /noreferrer/)
      await expect(plan).toBeInViewport()
      if (name === 'Grok' || name === 'Claude') {
        await expect(dialog.getByText('Managed by the host')).toBeVisible()
        await expect(btn('Disconnect ' + name)).toHaveCount(0)
      }
      await portrait()
      await screenshot('configured-' + name + '-' + width)
      await btn('Connect apps').click()
    }
    configured.grok = { installed: true, enabled: false, managed: true, model: '' }
    await page.goto(url + '/?connect=apps')
    await btn('Connect Grok').click()
    await expect(model.locator('b')).toHaveText('No model selected')
    await expect(dialog.getByText('Managed by the host')).toBeVisible()
    await expect(plan).toHaveAttribute('href', 'https://docs.grok.com/build/agents-window/models-and-pricing')
    await expect(dialog.getByRole('textbox')).toHaveCount(0)
    await portrait()
    await screenshot('unselected-' + width)
    configured.grok = { installed: true, enabled: true, managed: true, model: grok }
  }
  assert.deepEqual(actions, [
    'connect',
    'cancelSignIn',
    'connect',
    'check',
    'check',
    'disable',
    'connect',
    'disconnect',
    'list',
    'connect',
    'disconnect',
    'connect',
    'disconnect',
    'removeLegacy',
    'allowSharedPreview',
  ])
  assert.equal(connected || enabled, false)
  assert.deepEqual(errors, [])
  console.log(
    'PASS • Connection search, sign-in, activation, removal, model selections, plan links, deep links, missing client, session-only Orgo setup, host management and legacy key removal.',
  )
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
  runtime.close()
}
