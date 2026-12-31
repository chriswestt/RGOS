import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { createVault } from './vault.mjs'
import { createRuntime } from './runtime.mjs'

function setup(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-vault-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return { directory, key: randomBytes(32) }
}
const valid = () => true
const token = 'a'.repeat(64)
const entry = { action: 'save', label: 'Example Cloud', server: '42', value: token }
test('shared vault keeps only encrypted data, survives restart and rejects a wrong key or duplicate', async (t) => {
  const options = setup(t)
  const vault = createVault(options)
  const data = { ...entry, server: '', value: 'a test password' }
  const items = await vault.action(data, valid)
  const file = join(options.directory, 'vault.enc')
  assert.equal(statSync(file).mode & 0o777, 0o600)
  for (const value of [data.value, data.label]) assert.equal(readFileSync(file).includes(value), false)
  assert.ok(!JSON.stringify(items).includes(data.value))
  await assert.rejects(vault.action(data, valid))
  await assert.rejects(createVault({ ...options, key: randomBytes(32) }).action({ action: 'list' }, valid))
  const other = createVault(options)
  assert.deepEqual(await other.action({ action: 'list' }, valid), items)
  assert.deepEqual(await other.action({ action: 'remove', id: items[0].id }, valid), [])
  assert.equal(createVault({ ...options, key: null }), undefined)
})
test('Hetzner verifies the fixed endpoint, checks the session and shares no response text or credentials', async (t) => {
  const options = setup(t)
  let called = 0
  const vault = createVault({
    ...options,
    fetcher: async (url, opts) => {
      called++
      assert.equal(url, 'https://api.hetzner.cloud/v1/servers/42')
      assert.equal(opts.redirect, 'error')
      assert.equal(opts.headers.Authorization, 'Bearer ' + token)
      assert.equal(opts.method, 'GET')
      return { ok: true, json: async () => ({ server: { id: 42, status: 'running', name: token } }) }
    },
  })
  await assert.rejects(vault.action({ ...entry, server: '42/other' }, valid))
  assert.equal(called, 0)
  await assert.rejects(vault.action(entry, () => false))
  assert.deepEqual(await vault.action({ action: 'list' }, valid), [])
  await vault.action(entry, valid)
  const chat = { task: 'How is Example Cloud?' }
  for (const kind of ['webhook', 'reference', 'visual', 'boardTask', 'specialists', 'pageEdit'])
    assert.equal(await vault.context({ ...chat, [kind]: true }), undefined)
  assert.equal(called, 1)
  assert.match(await vault.context(chat), /running/)
  const bad = createVault({
    ...options,
    fetcher: async () => {
      throw Error(token)
    },
  })
  assert.match(await bad.context(chat), /unavailable/)
  assert.ok(!(await bad.context(chat)).includes(token))
  const prompts = []
  const app = createRuntime({
    path: ':memory:',
    vaultContext: vault.context,
    availability: async () => ({}),
    runWithFallback: async (_order, prompt) => {
      prompts.push(prompt)
      return { provider: 'claude', text: 'OK', attempts: [] }
    },
  })
  t.after(() => app.close())
  for (const [i, text] of ['Check Hetzner', 'What is in the vault?', chat.task, 'Hello'].entries()) {
    const { threadId } = await app.action({ type: 'createBot', name: 'Bot' + i, order: ['claude'] })
    const { runId } = await app.action({ type: 'send', threadId, text, requestId: 'req-' + i })
    for (let j = 0; j < 100; j++) {
      if ((await app.snapshot()).runs.some((r) => r.id === runId && r.status === 'done')) break
      await wait(5)
    }
    assert.equal(prompts.length, i + 1)
    assert.equal(prompts[i].includes('Shared vault for all agents'), i < 3)
    assert.equal(prompts[i].includes('"status":"running"'), i === 0 || i === 2)
  }
  assert.ok(!JSON.stringify(prompts).includes(token))
  assert.ok(!JSON.stringify(await app.snapshot()).includes(token))
})

test('categories persist, names are shared without private details, and changes check revisions', async (t) => {
  const options = setup(t)
  const vault = createVault(options)
  const add = (kind, label, fields, extra = {}) =>
    vault.action({ action: 'save', kind, label, fields, ...extra }, valid)
  const login = (
    await add(
      'login',
      'portal.example.org',
      { username: 'owner@example.org' },
      { value: 'hidden passphrase' },
    )
  )[0]
  await add('contact', 'Delivery (office)', {
    name: 'Example Customer',
    phone: '555-0101',
    address: 'Example address',
  })
  const card = (await add('payment', 'Travel', { method: 'Visa', last4: '3210' })).at(-1)
  const other = (await add('payment', 'Wallet', { method: 'Online', email: 'pay@example.org' })).at(-1)
  await vault.action({ action: 'default', id: card.id, revision: 1 }, valid)
  await vault.action({ action: 'default', id: other.id, revision: 1 }, valid)
  await assert.rejects(vault.action({ action: 'default', id: login.id }, valid))
  await assert.rejects(add('payment', 'Invalid', { method: 'Test', last4: '12345678' }))
  await assert.rejects(add('payment', 'Invalid', { method: 'Test', last4: '4321', cvv: '000' }))
  await assert.rejects(add('env', 'Invalid', { variable: 'BAD-NAME' }, { value: 'demo' }))
  await assert.rejects(
    add('login', 'Invalid', { site: 'user:pass@example.org', username: 'test' }, { value: 'test-data' }),
  )
  await add('env', 'Cloud access', { variable: 'SERVICE_DEMO_KEY' }, { value: 'local-only' })
  const rows = await createVault(options).action({ action: 'list' }, valid)
  assert.deepEqual(
    rows.filter((r) => r.preferred).map((r) => r.id),
    [other.id],
  )
  assert.ok(!JSON.stringify(rows).includes('hidden passphrase'))
  const prompt = await vault.context({ task: 'List the vault' })
  for (const sensitive of [
    'hidden passphrase',
    'owner@example.org',
    'Example Customer',
    '555-0101',
    'Example address',
    '3210',
    'pay@example.org',
    'local-only',
  ]) {
    assert.ok(!prompt.includes(sensitive))
    assert.ok(!readFileSync(join(options.directory, 'vault.enc')).includes(sensitive))
  }
  assert.match(prompt, /SERVICE_DEMO_KEY/)
  assert.match(await vault.context({ task: 'Find Delivery (office)' }), /contact/)
  const edit = {
    action: 'save',
    id: login.id,
    revision: login.revision,
    kind: 'login',
    label: 'Portal',
    fields: login.fields,
  }
  const changed = await vault.action(edit, valid)
  assert.equal(changed[0].revision, 2)
  await assert.rejects(vault.action(edit, valid))
  await assert.rejects(vault.action({ action: 'remove', id: login.id, revision: 1 }, valid))
  await vault.action({ action: 'remove', id: other.id, revision: 2 }, valid)
  assert.ok(!(await vault.action({ action: 'list' }, valid)).some((r) => r.preferred))
})

test('legacy secret remains available after an upgrade, rename and restart', async (t) => {
  const options = setup(t)
  const { createCipheriv } = await import('node:crypto')
  const { writeFileSync } = await import('node:fs')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', options.key, iv)
  const encrypted = Buffer.concat([
    cipher.update(JSON.stringify([{ id: 'legacy', label: 'Demo service', server: '42', value: token }])),
    cipher.final(),
  ])
  writeFileSync(join(options.directory, 'vault.enc'), Buffer.concat([iv, cipher.getAuthTag(), encrypted]))
  let used = false
  options.fetcher = async (_url, opts) => {
    used = opts.headers.Authorization === 'Bearer ' + token
    return { ok: true, json: async () => ({ server: { id: 42, status: 'running' } }) }
  }
  const vault = createVault(options)
  const [old] = await vault.action({ action: 'list' }, valid)
  assert.equal(old.kind, 'env')
  assert.equal(old.value, undefined)
  await vault.action(
    { ...old, action: 'save', label: 'Renamed', fields: { variable: 'EXAMPLE_TOKEN' } },
    valid,
  )
  assert.match(await createVault(options).context({ task: 'Check EXAMPLE_TOKEN' }), /running/)
  assert.equal(used, true)
})
