import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, readFileSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { createVault } from './vault.mjs'
import { veiler } from './veil.mjs'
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

test('a pasted key goes to Vault at once, and no history, memory or model ever sees it', async (t) => {
  const vault = createVault(setup(t))
  const prompts = []
  const app = createRuntime({
    containsSecret: vault.containsSecret,
    absorb: vault.absorb,
    vaultContext: vault.context,
    path: ':memory:',
    memoryOptions: { env: {} },
    availability: async () => ({}),
    runWithFallback: async ([provider], prompt) => (prompts.push(prompt), { provider, text: 'Saved.' }),
  })
  t.after(() => app.close())
  const { threadId } = await app.action({ type: 'createBot', name: 'Harbor', order: ['claude'] })
  const send = async (text) => {
    const { runId } = await app.action({ type: 'send', threadId, text, requestId: randomUUID() })
    for (;;) {
      const state = await app.snapshot()
      if (state.runs.find((r) => r.id === runId).status !== 'working')
        return state.messages.find((m) => m.runId === runId && !m.botId).text
      await wait(5)
    }
  }
  const key = 'ab12cd34'.repeat(8)
  const said = await send(
    `Also connect to Postiz. Here's my API key: ${key}\n\nnpm install -g postiz && export POSTIZ_API_KEY="${key}"`,
  )
  assert.equal(
    said,
    'Also connect to Postiz. Here\'s my API key: [POSTIZ_API_KEY saved in Vault]\n\nnpm install -g postiz && export POSTIZ_API_KEY="[POSTIZ_API_KEY saved in Vault]"',
  )
  assert.equal(vault.secret('POSTIZ_API_KEY').value, key)
  assert.match(prompts.at(-1), /Never tell them not to paste keys/)
  assert.match(prompts.at(-1), /live Postiz channels, queue and posting"/)
  assert.match(prompts.at(-1), /work out the service from the conversation and say which you assumed/)

  // A new key for the same name replaces it. The same key again changes nothing.
  const newer = 'zz98yy76'.repeat(8)
  await send('POSTIZ_API_KEY=' + newer)
  await send('My postiz key is still ' + newer)
  assert.equal(vault.secret('POSTIZ_API_KEY').value, newer)
  // Several at once, an unknown service and a password.
  await send('OPENAI_API_KEY=sk-proj-abcdefghijk1234567\nSTRIPE_SECRET=sk_live_abcdefghijk1234567')
  await send('ef56ab78'.repeat(8))
  await send('password: hunter22')
  await send('Is hunter22 ok?')
  assert.equal(await send('My password is hello'), 'My password is [PASSWORD_2 saved in Vault]')
  const rows = await vault.action({ action: 'list' }, valid)
  assert.deepEqual(rows.map((r) => r.fields.variable).sort(), [
    'API_KEY', 'OPENAI_API_KEY', 'PASSWORD', 'PASSWORD_2', 'POSTIZ_API_KEY', 'STRIPE_SECRET',
  ])
  await send('What is in the vault?')
  assert.match(prompts.at(-1), /"use":"saved for all bots: use it by name in computer_run"/)
  const everything = JSON.stringify([await app.snapshot(), prompts])
  for (const value of [key, newer, 'sk-proj-abc', 'sk_live_abc', 'ef56ab78', 'hunter22'])
    assert.ok(!everything.includes(value), value)
  await assert.rejects(send('-----BEGIN PRIVATE KEY-----\nabc'), /Private key files/)

  // Ordinary talk about keys is left alone.
  for (const text of [
    'What is an API key?',
    'My token is expired, why?',
    'the secret is to work hard',
    'I think the password is wrong.',
    'Remember my password rotation date',
    'password manager',
    'export POSTIZ_API_KEY=your_api_key',
    'Commit 8118e8d0417c567649cb6b56b9cc909b64347061 is live',
  ])
    assert.equal(await send(text), text)
})

test('approval is saved, listed, validated and kept when a new key is pasted', async (t) => {
  const options = setup(t)
  const vault = createVault(options)
  const add = (variable, fields = {}, extra = {}) =>
    vault.action(
      { action: 'save', label: variable, fields: { variable, ...fields }, value: 'value-for-' + variable, ...extra },
      valid,
    )
  await add('POSTIZ_API_KEY', { approval: 'ask' })
  const find = async (variable) =>
    (await createVault(options).action({ action: 'list' }, valid)).find((r) => r.fields.variable === variable)
  let row = await find('POSTIZ_API_KEY')
  assert.equal(row.fields.approval, 'ask')
  await assert.rejects(add('OTHER_KEY', { approval: 'never' }), /ask or auto/)
  await assert.rejects(add('OTHER_KEY', { approval: true }))
  await assert.rejects(
    vault.action(
      { action: 'save', kind: 'login', label: 'Site', fields: { username: 'me', approval: 'ask' }, value: 'pass' },
      valid,
    ),
  )
  // A pasted replacement and a save without the field both keep the choice.
  await vault.absorb('POSTIZ_API_KEY=' + 'zz98yy76'.repeat(8))
  assert.equal(vault.secret('POSTIZ_API_KEY').value, 'zz98yy76'.repeat(8))
  assert.equal(vault.gated('POSTIZ_API_KEY'), true)
  row = await find('POSTIZ_API_KEY')
  await vault.action({ ...row, action: 'save', fields: { variable: 'POSTIZ_API_KEY' } }, valid)
  assert.equal(vault.gated('POSTIZ_API_KEY'), true)
  row = await find('POSTIZ_API_KEY')
  await vault.action({ ...row, action: 'save', fields: { ...row.fields, approval: '' } }, valid)
  assert.deepEqual((await find('POSTIZ_API_KEY')).fields, { variable: 'POSTIZ_API_KEY' })
  assert.equal(vault.gated('POSTIZ_API_KEY'), false)
  await vault.absorb('STRIPE_SECRET_KEY=sk_live_abcdefghijk1234567')
  assert.equal(vault.gated('STRIPE_SECRET_KEY'), true)
})

test('bare Stripe keys get names and the value still protects renamed keys unless set to auto', async (t) => {
  const vault = createVault(setup(t))
  for (const mode of ['live', 'test']) {
    for (const [prefix, variable] of [['sk', 'STRIPE_SECRET_KEY'], ['rk', 'STRIPE_RESTRICTED_KEY']]) {
      const value = prefix + '_' + mode + '_abcdefghijk1234567'
      const result = await vault.absorb(value)
      assert.equal(result.text, '[' + variable + ' saved in Vault]')
      assert.equal(vault.secret(variable).value, value)
      assert.equal(vault.gated(variable), true)
      const alias = 'OTHER_' + prefix.toUpperCase() + '_' + mode.toUpperCase()
      const rows = await vault.action({ action: 'save', label: alias, value: value + '2' }, valid)
      const row = rows.find((r) => r.fields.variable === alias)
      assert.equal(row.gated, true)
      assert.ok(!JSON.stringify(rows).includes(value))
      assert.equal(vault.gated(alias), true)
      assert.equal(vault.names().find((r) => r.variable === alias).gated, true)
      await vault.action({ ...row, action: 'save', fields: { variable: alias, approval: 'auto' } }, valid)
      assert.equal(vault.gated(alias), false)
    }
  }
})

test('spending keys are gated by default and names carry no values', async (t) => {
  const vault = createVault(setup(t))
  assert.deepEqual(vault.names(), [])
  const expected = {
    STRIPE_API_KEY: true,
    WHOP_API_KEY: true,
    whop_secret: true,
    MERCURY_TOKEN: true,
    WHOP_ADS_TOKEN: false,
    META_ADS_TOKEN: false,
    POSTIZ_API_KEY: false,
    STRIPE_READ_KEY: false,
    POSTIZ_ADMIN_KEY: true,
  }
  const chosen = { STRIPE_READ_KEY: 'auto', POSTIZ_ADMIN_KEY: 'ask' }
  for (const variable of Object.keys(expected))
    await vault.action(
      {
        action: 'save',
        label: variable,
        fields: { variable, approval: chosen[variable] ?? '' },
        value: 'value-for-' + variable,
      },
      valid,
    )
  await vault.action(
    { action: 'save', kind: 'payment', label: 'Travel', fields: { method: 'Visa', last4: '3210' } },
    valid,
  )
  for (const [name, gated] of Object.entries(expected)) assert.equal(vault.gated(name), gated, name)
  assert.equal(vault.gated('STRIPE_MISSING'), false)
  assert.deepEqual(
    vault.names(),
    Object.entries(expected).map(([variable, gated]) => ({ variable, label: variable, gated })),
  )
  assert.ok(!JSON.stringify(vault.names()).includes('value-for-'))
})

test('without a vault a key is refused before anything is stored', async (t) => {
  const app = createRuntime({
    path: ':memory:',
    memoryOptions: { env: {} },
    availability: async () => ({}),
    runWithFallback: async () => assert.fail('No model call'),
  })
  t.after(() => app.close())
  const { threadId } = await app.action({ type: 'createBot', name: 'Harbor', order: ['claude'] })
  for (const text of ['ak_exampleSecretOnly123', 'password: sunflower', 'Bearer abcdefgh12345678'])
    await assert.rejects(app.action({ type: 'send', threadId, text, requestId: randomUUID() }), /Vault is off/)
  assert.equal((await app.snapshot()).messages.length, 0)
})

test('a meeting picked from one of several accounts opens on the next read', async (t) => {
  const { workspaceApps } = await import('./composio-project.mjs')
  const vault = createVault(setup(t))
  await vault.action({ action: 'save', kind: 'env', label: 'COMPOSIO_API_KEY', value: 'ak_' + 'mockCredentialForTests' }, valid)
  const [row] = await vault.action({ action: 'list' }, valid)
  let pinned
  const fetcher = async (url, init) => {
    const { pathname } = new URL(url)
    if (pathname.endsWith('/tool_router/session')) {
      const input = JSON.parse(init.body)
      pinned = input.connected_accounts.fathom[0]
      return Response.json({ session_id: 'trs_pinned', config: input })
    }
    if (pathname.endsWith('/proxy_execute')) {
      const { endpoint } = JSON.parse(init.body)
      const data = endpoint.includes('/summary')
        ? { summary: { markdown_formatted: 'Notes of ' + pinned } }
        : { items: [{ title: 'Budget', recording_start_time: '2026-12-08T08:00:00Z', recording_id: 32 }] }
      return Response.json({ result_type: 'completed', status: 200, data })
    }
    const items = ['ca_one', 'ca_two'].map((id) => ({
      id, user_id: 'user-A', toolkit: { slug: 'fathom' }, status: 'ACTIVE', is_disabled: false, auth_config: { is_disabled: false },
    }))
    return Response.json({ items })
  }
  const apps = workspaceApps({ vault, env: {}, fetcher })
  await vault.action({ ...row, action: 'save', project: true }, valid)
  const read = { action: 'read', slug: 'fathom' }
  const [first, second] = (await apps.action(read)).choices.map((c) => c.handle)
  const [{ selection }] = (await apps.action({ ...read, connection: second })).meetings
  const { items } = await apps.action({ ...read, connection: second, selection })
  assert.match(JSON.stringify(items), /Notes of ca_two/)
  // The pick belongs to the account it came from.
  await assert.rejects(apps.action({ ...read, connection: first, selection }), /changed/)
})

test('project mode is opt-in, paginated, masked and revocable across profiles', async (t) => {
  const { workspaceApps } = await import('./composio-project.mjs')
  const vault = createVault(setup(t))
  const key = 'ak_' + 'mockCredentialForTests'
  await vault.action({ action: 'save', kind: 'env', label: 'COMPOSIO_API_KEY', value: key }, valid)
  const [row] = await vault.action({ action: 'list' }, valid)
  assert.ok(!JSON.stringify(row).includes(key))
  const fetcher = async (url, init) => {
    const parsed = new URL(url)
    assert.equal(parsed.origin, 'https://backend.composio.dev')
    if (parsed.pathname.endsWith('/tool_router/session')) {
      const input = JSON.parse(init.body)
      assert.equal(input.user_id, 'user-B')
      assert.deepEqual(input.connected_accounts, { gmail: ['ca_three'] })
      return Response.json({ session_id: 'trs_pinned', config: input })
    }
    if (parsed.pathname.endsWith('/trs_pinned/proxy_execute')) {
      assert.equal(JSON.parse(init.body).method, 'GET')
      return Response.json({
        result_type: 'completed',
        status: 200,
        data: { messages: [], emailAddress: 'example@example.net' },
      })
    }
    assert.equal(parsed.pathname, '/api/v3.1/connected_accounts')
    assert.equal(init.headers['x-api-key'], key)
    assert.equal(init.redirect, 'error')
    const next = parsed.searchParams.get('cursor')
    const data = (id, user_id, slug, status = 'ACTIVE') => ({
      id,
      user_id,
      toolkit: { slug },
      status,
      is_disabled: false,
      auth_config: { value: key, is_disabled: false },
    })
    return Response.json(
      next
        ? { items: [data('ca_three', 'user-B', 'gmail', expired ? 'EXPIRED' : 'ACTIVE')] }
        : {
            items: [data('ca_one', 'user-A', 'gmail'), data('ca_two', 'user-A', 'github', 'EXPIRED')],
            next_cursor: 'p2',
          },
    )
  }
  let expired = false
  const apps = workspaceApps({ vault, env: {}, fetcher })
  assert.equal(apps.configured, false)
  const [saved] = await vault.action({ ...row, action: 'save', project: true }, valid)
  assert.ok(apps.configured)
  const listed = await apps.action({ action: 'list', connected: true })
  assert.deepEqual(
    listed.items.map((i) => i.slug),
    ['gmail'],
  )
  assert.equal(listed.connections.length, 3)
  assert.equal(listed.connections[1].state, 'expired')
  const context = await apps.context({ task: 'List my Composio connections' })
  assert.match(context, /"profiles":2/)
  assert.match(context, /"active":2/)
  assert.doesNotMatch(JSON.stringify([listed, context]), /mockCredential|user-A|user-B|ca_three|auth_config/)
  const read = { action: 'read', slug: 'gmail' }
  const { choices } = await apps.action(read)
  assert.equal(choices.length, 2)
  assert.doesNotMatch(JSON.stringify(choices), /ca_three|user-B|mockCredential/)
  assert.equal((await apps.action({ action: 'status', slug: 'gmail' })).account, 'choose')
  await assert.rejects(apps.action({ ...read, connection: 'wrong' }), /changed/)
  const connection = choices[1].handle
  assert.deepEqual(await apps.action({ ...read, connection }), { items: [] })
  const mailbox = await apps.mailbox(connection)
  assert.equal(mailbox.address, 'example@example.net')
  expired = true
  await assert.rejects(
    mailbox.save('sample', () => assert.fail('must not submit')),
    /changed/,
  )
  await assert.rejects(apps.action({ ...read, connection }), /changed/)
  await vault.action({ action: 'remove', id: saved.id, revision: saved.revision }, valid)
  assert.ok(!apps.configured)
})

test('Vault usage notes survive rotation, show alongside names and never accept stored secrets', async (t) => {
  const options = setup(t)
  const vault = createVault(options)
  const save = (fields, extra = {}) =>
    vault.action({ action: 'save', kind: 'env', label: 'DEMO_ACCESS', value: token, fields, ...extra }, valid)
  await assert.rejects(save({ note: 'Use ' + token + ' here' }))
  await assert.rejects(save({ note: 'password: not-my-password123' }))
  await assert.rejects(save({ note: 'x'.repeat(161) }))
  const note = 'Read calendar data only'
  const [first] = await save({ note })
  const rotated = (await save({}, { id: first.id, revision: first.revision, value: 'replacement-token' }))[0]
  assert.equal(rotated.fields.note, note)
  const prompt = await createVault(options).context({ task: 'List the vault' })
  assert.match(prompt, /Read calendar data only/)
  assert.doesNotMatch(prompt, /replacement-token/)
  await assert.rejects(save({ note: 'Use replacement-token here' }, { label: 'OTHER_KEY' }))
  const [cleared] = await save({ note: '' }, { id: rotated.id, revision: rotated.revision })
  assert.equal(cleared.fields.note, undefined)
})

test('a bare pasted key is saved, under the name the bot asked for', async (t) => {
  const jwt = ['eyJ' + 'a1B2'.repeat(20), 'eyJ' + 'c3D4'.repeat(60), 'e5F6'.repeat(11)].join('.')
  const said = jwt + '\n\n\nHere it is!'
  const vault = createVault(setup(t))
  const result = await vault.absorb(said, ['TWENTY_API_KEY'])
  assert.equal(result.text, '[TWENTY_API_KEY saved in Vault]\n\n\nHere it is!')
  assert.equal(vault.secret('TWENTY_API_KEY').value, jwt)
  const unasked = createVault(setup(t))
  assert.equal((await unasked.absorb(said)).text, '[API_KEY saved in Vault]\n\n\nHere it is!')
  assert.equal(unasked.secret('API_KEY').value, jwt)
  // The owner endpoint passes the asked names on too.
  const token = 'q7R8'.repeat(10)
  const viaAction = await vault.action({ action: 'absorb', text: token, asked: ['OTHER_API_KEY'] }, valid)
  assert.equal(viaAction.text, '[OTHER_API_KEY saved in Vault]')
  assert.equal(vault.secret('OTHER_API_KEY').value, token)
  // A name that is taken is never replaced by a bare key. That key gets a name of its own.
  const next = 'm4N5'.repeat(10)
  assert.equal((await vault.absorb(next, ['OTHER_API_KEY'])).text, '[PASTED_KEY saved in Vault]')
  assert.deepEqual([vault.secret('OTHER_API_KEY').value, vault.secret('PASTED_KEY').value], [token, next])
  // A bot adds under a new name only, whatever the value looks like.
  const odd = '$' + 'sk_' + 'live_' + 'k9L8'.repeat(8)
  await vault.absorb('STRIPE_SECRET_KEY=' + odd.slice(1))
  assert.equal(await vault.add('NEW_THING_KEY', odd), 'NEW_THING_KEY')
  assert.deepEqual([vault.secret('NEW_THING_KEY').value, vault.secret('STRIPE_SECRET_KEY').value], [odd, odd.slice(1)])
  for (const name of ['NEW_THING_KEY', 'new_thing_key', 'OTHER_API_KEY', 'not a name']) await assert.rejects(vault.add(name, 'another-value-123456'), name)
  assert.equal(vault.secret('OTHER_API_KEY').value, token)
  // Written out with its name, it replaces the old one, as before.
  await vault.absorb('OTHER_API_KEY=' + next + 'x')
  assert.equal(vault.secret('OTHER_API_KEY').value, next + 'x')
})

const password = 'Tr0ub4dor "and" \\ 3 horses'
async function signIns(t) {
  const vault = createVault(setup(t))
  const save = (kind, label, fields, value) => vault.action({ action: 'save', kind, label, fields, value }, valid)
  await save('login', 'Amazon login', { site: 'https://www.amazon.com/signin', username: 'me@example.org' }, password)
  await save('login', 'Google work', { site: 'google.com', username: 'work@example.org' }, 'work-pass-phrase-1')
  await save('login', 'Google home', { site: 'Google.com', username: 'home@example.org' }, 'work-pass-phrase-1-longer')
  await save('login', 'Nowhere', { username: 'me' }, 'short7!')
  await save('env', 'Forms', { variable: 'FORM_TOKEN' }, 'value-for-forms')
  await save('env', 'Money', { variable: 'STRIPE_API_KEY' }, 'value-for-money')
  return { vault, save }
}

test('saved logins are listed by label, site and username, never a value', async (t) => {
  const { vault } = await signIns(t)
  assert.deepEqual(vault.logins(), [
    { label: 'Amazon login', site: 'amazon.com', username: 'me@example.org' },
    { label: 'Google work', site: 'google.com', username: 'work@example.org' },
    { label: 'Google home', site: 'google.com', username: 'home@example.org' },
    { label: 'Nowhere', site: '', username: 'me' },
  ])
})

test('a login is typed only on its own site over https', async (t) => {
  const { vault } = await signIns(t)
  const work = { value: 'work-pass-phrase-1', kind: 'login', gated: false }
  for (const url of ['https://google.com', 'https://accounts.google.com/x', 'https://GOOGLE.com:443/', 'https://google.com./'])
    assert.deepEqual(vault.forPage('Google work', url), work, url)
  assert.equal(vault.forPage('  google   WORK ', 'https://google.com').value, work.value)
  assert.equal(vault.forPage('googlework', 'https://google.com').value, work.value)
  assert.equal(vault.forPage('Google home', 'https://google.com').value, work.value + '-longer')
  assert.equal(vault.forPage('[Amazon login saved in Vault]', 'https://www.amazon.com').value, password)
  for (const url of [
    'https://google.com.evil.io/',
    'https://evilgoogle.com/',
    'https://google.com@evil.io/',
    'https://evil.io\\@google.com/',
    'https://gооgle.com/',
    'http://google.com/',
    'https://google.com:8443/',
    'https://142.250.0.1/',
    'https://[::1]/',
    'data:text/html,google.com',
    'google.com',
    '',
    undefined,
  ])
    for (const field of [undefined, 'username'])
      assert.throws(
        () => vault.forPage('Google work', url, { field }),
        { message: 'The Google work login is only for google.com, so open https://google.com and sign in there.' },
        String(url),
      )
  assert.throws(() => vault.forPage('Nowhere', 'https://example.org'), /no website saved/)
})

test('a sign-in form gets the username, and a key goes on any https page', async (t) => {
  const { vault } = await signIns(t)
  assert.deepEqual(vault.forPage('google home', 'https://google.com', { field: 'username' }), {
    value: 'home@example.org',
    kind: 'login',
    gated: false,
  })
  assert.deepEqual(vault.forPage('form_token', 'https://anything.example'), { value: 'value-for-forms', kind: 'env', gated: false })
  assert.deepEqual(vault.forPage('STRIPE_API_KEY', 'https://anything.example'), { value: 'value-for-money', kind: 'env', gated: true })
  assert.throws(() => vault.forPage('FORM_TOKEN', 'http://anything.example'), /https/)
  assert.throws(() => vault.forPage('FORM_TOKEN', 'https://a.example', { field: 'username' }), /no username/)
  let refused
  try {
    vault.forPage('the fuckin amazn one', 'https://amazon.com')
  } catch (error) {
    refused = error.message
  }
  assert.equal(refused, 'Nothing in the Vault has that name, so use the name exactly as the Vault lists it.')
})

test('an entry with no password set says so', async (t) => {
  const options = setup(t)
  const { createCipheriv } = await import('node:crypto')
  const { writeFileSync } = await import('node:fs')
  const iv = randomBytes(12)
  const cipher = createCipheriv('aes-256-gcm', options.key, iv)
  const row = { id: 'x', kind: 'login', label: 'Bare', revision: 1, fields: { site: 'example.org', username: 'me' } }
  const encrypted = Buffer.concat([cipher.update(JSON.stringify([row])), cipher.final()])
  writeFileSync(join(options.directory, 'vault.enc'), Buffer.concat([iv, cipher.getAuthTag(), encrypted]))
  const vault = createVault(options)
  assert.throws(() => vault.forPage('Bare', 'https://example.org'), /no password saved/)
  assert.deepEqual(vault.values(), [])
  assert.equal(await vault.context({ task: 'hey' }), undefined)
})

test('a login password is veiled under its label everywhere a bot reads', async (t) => {
  const { vault } = await signIns(t)
  const veil = veiler(vault)
  const name = '[Amazon login saved in Vault]'
  assert.equal(veil('page says ' + password + ' ok'), 'page says ' + name + ' ok')
  assert.equal(veil(JSON.stringify({ value: password })), JSON.stringify({ value: name }))
  const history = [{ text: 'use ' + password }].map((m) => ({ ...m, text: veil(m.text) }))
  assert.equal(history[0].text, 'use ' + name)
  assert.equal(vault.containsSecret('use ' + password), true)
  assert.equal(vault.containsSecret(JSON.stringify({ value: password })), true)
  // The longer password is never half shown, and usernames stay readable.
  assert.equal(
    veil('work-pass-phrase-1-longer work-pass-phrase-1 work@example.org'),
    '[Google home saved in Vault] [Google work saved in Vault] work@example.org',
  )
  // Short ones only as whole words.
  assert.equal(veil('short7! xshort7!x'), '[Nowhere saved in Vault] xshort7!x')
  // A pasted one is swapped for the label too.
  assert.equal((await vault.absorb('its ' + password + ' dumbass')).text, 'its ' + name + ' dumbass')
})

test('a password that is a word of a label never breaks into a saved name', async (t) => {
  const vault = createVault(setup(t))
  const save = (label, value) =>
    vault.action({ action: 'save', kind: 'login', label, fields: { site: 'example.org', username: 'me' }, value }, valid)
  await save('Netflix main', 'zebra-stripes-99')
  await save('Other', 'Netflix')
  const veil = veiler(vault)
  const once = veil('zebra-stripes-99 and Netflix')
  assert.equal(once, '[Netflix main saved in Vault] and [Other saved in Vault]')
  assert.equal(veil(once), once)
})

test('every turn names the saved logins and their sites, and nothing else of them', async (t) => {
  const { vault } = await signIns(t)
  const plain = await vault.context({ task: 'order more of that shit' })
  assert.match(plain, /Amazon login \(amazon\.com\), Google work \(google\.com\), Google home \(google\.com\)\./)
  assert.ok(plain.length < 320)
  const named = await vault.context({ task: 'check google work' })
  assert.match(named, /"site":"google\.com"/)
  const all = await vault.context({ task: 'whats in the vault' })
  for (const text of [plain, named, all]) {
    for (const hidden of [password, 'work-pass-phrase-1', 'short7!', 'me@example.org', 'work@example.org', 'value-for-'])
      assert.ok(!text.includes(hidden), hidden)
  }
  assert.equal(await vault.context({ task: 'hi', webhook: {} }), undefined)
})

test('a saved site covers its sign-in addresses and no one else’s page under it', async (t) => {
  const { vault } = await signIns(t)
  const save = (label, site) =>
    vault.action({ action: 'save', kind: 'login', label, fields: { site, username: 'me' }, value: 'pass-' + label }, () => true)
  await save('Deep', 'accounts.google.com')
  await save('British', 'amazon.co.uk')
  const ok = (label, host) => assert.equal(vault.forPage(label, `https://${host}/`).kind, 'login', host)
  const no = (label, host) => assert.throws(() => vault.forPage(label, `https://${host}/`), /login is only for/, host)
  for (const host of ['google.com', 'www.google.com', 'accounts.google.com', 'signin.google.com', 'sign-in.google.com']) ok('Google work', host)
  for (const host of ['sites.google.com', 'evil.accounts.google.com', 'accounts.sites.google.com', 'script.google.com']) no('Google work', host)
  ok('Deep', 'accounts.google.com')
  for (const host of ['google.com', 'www.accounts.google.com', 'login.accounts.google.com']) no('Deep', host)
  ok('British', 'www.amazon.co.uk')
  ok('British', 'signin.amazon.co.uk')
  no('British', 'shop.amazon.co.uk')
})
