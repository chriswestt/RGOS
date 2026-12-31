import test from 'node:test'
import assert from 'node:assert/strict'
import { createPlanUsage, publicUsage } from './plan-usage.mjs'

const weekly = { label: 'Weekly', usedPercent: 39, windowMinutes: 10080 }
const empty = { windows: [] }
function setup(read, verified = '1') {
  let time = Date.UTC(2026, 0, 2)
  const now = () => time
  const settings = { RGOS_CLAUDE_SUBSCRIPTION_VERIFIED: verified, RGOS_AUTH_DIR: '/first' }
  const service = createPlanUsage({
    now,
    settingsFor: () => settings,
    profileFor: async (id, config) => ({ id, home: config.RGOS_AUTH_DIR }),
    readersById: { claude: read, gemini: read },
  })
  return {
    ...service,
    settings,
    now,
    advance: (millis) => {
      time += millis
    },
  }
}

test('only allowlisted percentages and unexpired reset times can leave the worker', () => {
  const now = Date.now(),
    reset = now + 250000
  const usage = publicUsage(
    {
      checkedAt: now,
      private: 'private',
      windows: [
        { ...weekly, email: 'private', error: 'private' },
        { label: '5 hours', usedPercent: 0, resetsAt: reset },
        { label: 'Weekly · Sonnet', usedPercent: 100 },
        { ...weekly, label: 'private' },
        { ...weekly, usedPercent: -1 },
        { ...weekly, usedPercent: '3' },
        { ...weekly, usedPercent: Infinity },
        { ...weekly, usedPercent: 100.01 },
        { ...weekly, resetsAt: now },
        { ...weekly, resetsAt: 1e19 },
        { ...weekly, windowMinutes: -1 },
        null,
      ],
    },
    now,
  )
  assert.deepEqual(usage, {
    checkedAt: now,
    windows: [
      weekly,
      { label: '5 hours', usedPercent: 0, resetsAt: reset },
      { label: 'Weekly · Sonnet', usedPercent: 100 },
    ],
  })
  for (const bad of [null, {}, { windows: [weekly] }, { checkedAt: now + 6000, windows: [weekly] }])
    assert.deepEqual(publicUsage(bad, now), empty)
})

test('no probe for disconnected, unknown or unverified plans, invalid models, or wrong profiles', async () => {
  let calls = 0
  const service = setup(() => {
    calls++
    return [weekly]
  }, '0')
  service.settings.RGOS_GEMINI_SUBSCRIPTION_VERIFIED = '1'
  service.settings.RGOS_GEMINI_MODEL = 'auto'
  for (const id of ['claude', 'gemini', 'unrelated', 'constructor'])
    assert.deepEqual(await service.usage(id), empty)
  const wrong = createPlanUsage({
    settingsFor: () => ({ RGOS_CLAUDE_SUBSCRIPTION_VERIFIED: '1' }),
    profileFor: async () => ({ id: 'chatgpt' }),
    readersById: {
      claude: () => {
        calls++
        return [weekly]
      },
    },
  })
  assert.deepEqual(await wrong.usage('claude'), empty)
  assert.equal(calls, 0)
})

test('coalesce tabs, refresh explicitly, limit repeated refreshes, and expire at the closest reset', async () => {
  let calls = 0
  const service = setup(() => [{ ...weekly, usedPercent: ++calls, resetsAt: service.now() + 5000 }])
  const get = async (refresh) => (await service.usage('claude', refresh)).windows[0].usedPercent
  assert.deepEqual(await Promise.all([get(), get(true), get()]), [1, 1, 1])
  assert.equal(await get(), 1)
  assert.equal(await get(true), 2)
  assert.equal(await get(true), 2)
  service.advance(5000)
  assert.equal(await get(), 3)
  assert.equal(calls, 3)
})

test('automatic reads expire, failed reads retry and settings changes discard previous data', async () => {
  let calls = 0
  const service = setup(({ home }) => {
    calls++
    if (calls === 2) throw Error('private diagnostics')
    return [{ ...weekly, usedPercent: home === '/first' ? 23 : 87 }]
  })
  const get = () => service.usage('claude')
  assert.equal((await get()).windows[0].usedPercent, 23)
  service.advance(179999)
  assert.equal((await get()).windows[0].usedPercent, 23)
  service.advance(1)
  assert.deepEqual(await get(), empty)
  assert.deepEqual(await get(), empty)
  assert.equal(calls, 2)
  service.advance(30000)
  assert.equal((await get()).windows[0].usedPercent, 23)
  service.settings.RGOS_AUTH_DIR = '/other'
  assert.equal((await get()).windows[0].usedPercent, 87)
  service.settings.RGOS_CLAUDE_SUBSCRIPTION_VERIFIED = '0'
  assert.deepEqual(await get(), empty)
  service.settings.RGOS_CLAUDE_SUBSCRIPTION_VERIFIED = '1'
  await get()
  assert.equal(calls, 5)
})

test('switching, closing or disconnecting cancels a pending read even if the client ignores abort', async () => {
  for (const action of ['clear', 'close', 'switch']) {
    const started = Promise.withResolvers(),
      late = Promise.withResolvers()
    const service = setup(({ home }, signal) => {
      if (home === '/other') return [weekly]
      started.resolve(signal)
      return late.promise
    })
    const old = service.usage('claude')
    const signal = await started.promise
    if (action === 'switch') {
      service.settings.RGOS_AUTH_DIR = '/other'
      assert.deepEqual((await service.usage('claude')).windows, [weekly])
    } else service[action]('claude')
    assert.equal(signal.aborted, true)
    assert.deepEqual(await old, empty)
    late.resolve([{ ...weekly, usedPercent: 11 }])
    if (action === 'switch') assert.deepEqual((await service.usage('claude')).windows, [weekly])
    if (action === 'close') assert.deepEqual(await service.usage('claude'), empty)
  }
})
