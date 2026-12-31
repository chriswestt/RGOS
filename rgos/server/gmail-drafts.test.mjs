import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { DatabaseSync } from 'node:sqlite'
import { createRuntime } from './runtime.mjs'
import { createIntegrations } from './integrations.mjs'
import { createDraftActions } from './gmail-drafts.mjs'
import { accountPage, accountsUrl } from './composio.fixture.mjs'

const testMessage = {
  to: 'review+draft@example.org',
  subject: 'Team update ☀️ ' + 'Planning '.repeat(10),
  body: 'Hello team!\nA draft.\n\nBcc: test-only@example.org\n<b>Plain text</b>',
}
function provider(opts = {}) {
  const req = [],
    written = []
  const service = createIntegrations({
    env: { COMPOSIO_API_KEY: 'fixture-key', RGOS_COMPOSIO_USER_ID: 'fixture-owner' },
    fetch: async (url, init) => {
      assert.equal(new URL(url).origin, 'https://backend.composio.dev')
      assert.equal(init.redirect, 'error')
      assert.equal(init.headers['x-api-key'], 'fixture-key')
      const data = init.body && JSON.parse(init.body)
      req.push({ url, data })
      if (url.startsWith(accountsUrl))
        return Response.json(
          accountPage(url, init, 'fixture-owner', 'gmail', opts.id || 'ca_one', opts.multiple),
        )
      if (url.endsWith('/session')) {
        if (!data.proxy_execute.enable) return Response.json({ session_id: 'trs_list' })
        assert.deepEqual(data.connected_accounts, { gmail: [opts.id || 'ca_one'] })
        assert.deepEqual(data.toolkits, { enable: ['gmail'] })
        assert.equal(data.manage_connections.enable, false)
        return Response.json({
          session_id: 'trs_profile',
          config: { user_id: opts.user || 'fixture-owner', connected_accounts: data.connected_accounts },
        })
      }
      if (url.endsWith('/toolkits?toolkits=gmail'))
        return Response.json({
          items: [
            {
              slug: 'gmail',
              name: 'Gmail',
              connected_account: { status: 'ACTIVE', id: opts.id || 'ca_one', user_id: 'fixture-owner' },
            },
          ],
        })
      assert.ok(url.endsWith('/trs_profile/proxy_execute'))
      assert.equal(data.toolkit_slug, 'gmail')
      if (data.method === 'GET') {
        assert.equal(
          data.endpoint,
          'https://gmail.googleapis.com/gmail/v1/users/me/profile?fields=emailAddress',
        )
        await opts.wait?.promise
        return Response.json({
          status: 200,
          result_type: 'completed',
          data: { emailAddress: opts.email || 'ava@example.org', historyId: 'private', threadsTotal: 15 },
        })
      }
      written.push(data)
      if (opts.drop) throw Error('private diagnostic')
      await opts.after?.promise
      return Response.json({
        status: 200,
        result_type: 'completed',
        data: { id: opts.noId ? '' : 'upstream-id', message: { id: 'private' } },
      })
    },
  })
  return { req, written, service }
}
async function fixture(t, opts = {}) {
  const folder = mkdtempSync(join(tmpdir(), 'rgos-drafts-')),
    path = join(folder, 'chat.sqlite')
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  let app
  function start() {
    app?.close()
    app = createRuntime({
      path,
      availability: async () => ({}),
      memoryOptions: { env: {} },
      runWithFallback: async ([provider]) => ({ text: 'Assistant reply', provider }),
    })
    return app
  }
  start()
  t.after(() => app.close())
  const a = await app.action({ type: 'createBot', name: 'Avery', order: ['claude'] })
  const { runId } = await app.action({
    type: 'send',
    text: 'Write a draft',
    threadId: a.threadId,
    requestId: randomUUID(),
  })
  await setImmediate()
  const {
    messages: [owner, answer],
  } = await app.snapshot()
  const messageId = answer.id
  const { service, ...info } = provider(opts)
  const session = { key: 'local', valid: () => true }
  const call = (data, s = session) => app.gmailDraft({ messageId, ...data }, s, service)
  const prepare = (changes = {}, s) => call({ action: 'prepare', ...testMessage, ...changes }, s)
  const approve = (token, extra = {}, s) => call({ action: 'approve', approved: true, token, ...extra }, s)
  const status = () => call({ action: 'status' })
  return {
    app,
    a,
    runId,
    owner,
    answer,
    path,
    start,
    session,
    prepare,
    approve,
    status,
    call,
    service,
    ...info,
  }
}

test('only the reviewed plain text reaches Gmail drafts.create once, never send or any generic write', async (t) => {
  const f = await fixture(t)
  assert.equal((await f.status()).status, 'ready')
  assert.equal(f.req.length, 0)
  const review = await f.prepare()
  assert.equal(f.written.length, 0)
  assert.equal(review.mailbox, 'ava@example.org')
  assert.doesNotMatch(JSON.stringify(review), /fixture-|ca_one|trs_|private/)
  const initial = await f.app.snapshot()
  assert.deepEqual(await f.approve(review.token), { status: 'saved', accepted: true })
  assert.equal(f.written.length, 1)
  const [write] = f.written
  assert.equal(write.endpoint, 'https://gmail.googleapis.com/gmail/v1/users/me/drafts')
  assert.deepEqual(Object.keys(write.body), ['message'])
  assert.deepEqual(Object.keys(write.body.message), ['raw'])
  const [headers, encoded] = Buffer.from(write.body.message.raw, 'base64url').toString().split('\r\n\r\n')
  assert.match(headers, /^To: review\+draft@example.org\r\nSubject: /)
  assert.doesNotMatch(headers, /Bcc|Cc:|HTML/i)
  assert.ok(headers.split('\r\n').every((l) => l.length <= 78))
  const subject = [...headers.matchAll(/=\?UTF-8\?B\?([A-Za-z0-9+/=]+)\?=/g)]
    .map((m) => Buffer.from(m[1], 'base64').toString())
    .join('')
  assert.equal(subject, testMessage.subject)
  assert.equal(Buffer.from(encoded, 'base64').toString().replaceAll('\r\n', '\n'), testMessage.body)
  const delta = await f.app.snapshot(initial.cursor)
  assert.equal(delta.messages.at(-1).draftState, 'saved')
  assert.doesNotMatch(JSON.stringify(delta), /ava@|review\+draft|upstream-id|Planning/)
  const calls = f.req.length
  assert.equal((await f.approve(review.token)).status, 'saved')
  f.start()
  assert.equal((await f.prepare()).status, 'saved')
  assert.equal(f.req.length, calls)
  await assert.rejects(f.service.action({ action: 'draft', slug: 'gmail', body: testMessage.body }))
})
test('invalid fields, control characters, unsupported actions or non-answer references cannot reach Composio', async (t) => {
  const f = await fixture(t)
  for (const bad of [
    { subject: '' },
    { body: ' ' },
    { subject: 'One\nCc: two' },
    { subject: '\u202eAddress' },
    { to: 'a@b.org\r\nBcc: two' },
    { to: 'first@example.org,second@example.org' },
    { to: 'two@@example.com' },
    { additional: 'anything' },
    { body: '\u0000' },
    { body: 'x'.repeat(12001) },
    { messageId: f.owner.id },
    { messageId: randomUUID() },
  ]) {
    await assert.rejects(f.prepare(bad))
  }
  await assert.rejects(f.call({ action: 'send' }))
  assert.equal(f.req.length, 0)
  const b = await f.app.action({ type: 'createBot', name: 'Noel', order: ['claude'] })
  const g = await f.app.action({ type: 'createGroup', title: 'Private', botIds: [b.botId, f.a.botId] })
  await f.app.action({ type: 'send', text: 'Group', threadId: g.threadId, requestId: randomUUID() })
  await setImmediate()
  const group = (await f.app.snapshot()).messages.at(-1)
  await assert.rejects(f.prepare({ messageId: group.id }), /completed direct/)
  assert.equal(f.req.length, 0)
})
test('new review invalidates its predecessor, a second login cannot spend the first token, and cancel is final', async (t) => {
  const f = await fixture(t)
  const one = await f.prepare()
  const two = await f.prepare({ body: 'Next text' })
  await assert.rejects(f.approve(one.token), /expired/)
  await assert.rejects(f.approve(two.token, { body: 'Changed' }))
  await assert.rejects(f.approve(two.token, { approved: false }))
  await assert.rejects(f.approve(two.token, {}, { ...f.session, key: 'another' }))
  await f.call({ action: 'discard', token: two.token })
  await assert.rejects(f.approve(two.token))
  assert.equal(f.written.length, 0)
})
test('expiry is checked on the host even when the connection recheck spans the deadline', async (t) => {
  const opts = {}
  const f = await fixture(t, opts)
  f.app.close()
  const db = new DatabaseSync(f.path)
  t.after(() => db.close())
  db.exec('CREATE TEMP VIEW effective_exclusions AS SELECT runId FROM recall_exclusions')
  let n = 0
  const actions = createDraftActions(db, () => {}, { now: () => n })
  t.after(() => actions.close())
  const call = (p) => actions.action({ messageId: f.answer.id, ...p }, f.session, f.service)
  const r = await call({ action: 'prepare', ...testMessage })
  opts.wait = Promise.withResolvers()
  const pending = call({ action: 'approve', token: r.token, approved: true })
  await setImmediate()
  n = 181000
  opts.wait.resolve()
  await assert.rejects(pending)
  assert.equal(f.written.length, 0)
})
for (const reason of ['profile', 'account', 'owner', 'logout', 'exclusion']) {
  test('rechecks before write prevent ' + reason + ' changes from using prior approval', async (t) => {
    const opts = {}
    const f = await fixture(t, opts),
      review = await f.prepare()
    if (reason === 'profile') opts.email = 'other@example.org'
    if (reason === 'account') opts.id = 'ca_new'
    if (reason === 'owner') opts.user = 'other'
    opts.wait = Promise.withResolvers()
    const request = assert.rejects(f.approve(review.token))
    await setImmediate()
    if (reason === 'logout') f.session.valid = () => false
    if (reason === 'exclusion') await f.app.action({ type: 'setRecall', runId: f.runId, excluded: true })
    opts.wait.resolve()
    await request
    assert.equal(f.written.length, 0)
  })
}
test('a second active Gmail account stops both review and approval before a proxy call', async (t) => {
  const opts = { multiple: true }
  const f = await fixture(t, opts)
  await assert.rejects(f.prepare(), /one active private connection/)
  assert.equal(
    f.req.some((r) => r.url.endsWith('/proxy_execute')),
    false,
  )
  opts.multiple = false
  const { token } = await f.prepare()
  const count = f.req.length
  opts.multiple = true
  await assert.rejects(f.approve(token), /one active private connection/)
  assert.equal(
    f.req.slice(count).some((r) => r.url.endsWith('/proxy_execute')),
    false,
  )
  assert.equal(f.written.length, 0)
  assert.equal((await f.status()).status, 'ready')
  opts.multiple = false
  await assert.rejects(f.approve(token), /expired/)
})
test('only one device can commit the reviewed answer and later devices get the durable receipt', async (t) => {
  const opts = {}
  const f = await fixture(t, opts),
    phone = { ...f.session, key: 'phone' }
  const first = await f.prepare(),
    second = await f.prepare({ to: '' }, phone)
  opts.after = Promise.withResolvers()
  const a = f.approve(first.token)
  await assert.rejects(f.approve(second.token, {}, phone), /progress/)
  await setImmediate()
  assert.equal((await f.status()).status, 'saving')
  assert.equal((await f.approve(first.token)).status, 'saving')
  opts.after.resolve()
  assert.equal((await a).accepted, true)
  const other = await f.approve(second.token, {}, phone)
  assert.equal(other.status, 'saved')
  assert.equal(other.accepted, undefined)
  assert.equal(f.written.length, 1)
})
for (const mode of ['drop', 'noId', 'restart']) {
  test('an ambiguous ' + mode + ' never repeats a draft creation', async (t) => {
    const opts = {}
    const f = await fixture(t, opts),
      review = await f.prepare({ to: '' })
    if (mode === 'restart') opts.after = Promise.withResolvers()
    else opts[mode] = true
    const a = f.approve(review.token)
    if (opts.after) {
      await setImmediate()
      f.start()
      opts.after.resolve()
    }
    await a
    f.start()
    assert.equal((await f.status()).status, 'unknown')
    assert.equal((await f.approve(review.token)).status, 'unknown')
    assert.equal((await f.prepare()).status, 'unknown')
    assert.equal(f.written.length, 1)
    assert.doesNotMatch(Buffer.from(f.written[0].body.message.raw, 'base64url').toString(), /^To:/)
  })
}
for (const derived of [false, true]) {
  test(
    'exclude then restore revokes pending approval ' + (derived ? 'on a revision' : 'on the original'),
    async (t) => {
      const opts = {}
      const f = await fixture(t, opts)
      if (derived) {
        await f.app.action({
          type: 'send',
          threadId: f.a.threadId,
          botId: f.a.botId,
          text: 'Revise',
          requestId: randomUUID(),
          reviseRun: f.runId,
        })
        await setImmediate()
      }
      const messageId = (await f.app.snapshot()).messages.at(-1).id
      const call = (data) => f.call({ messageId, ...data })
      const { token } = await call({ action: 'prepare', ...testMessage })
      opts.wait = Promise.withResolvers()
      const pending = assert.rejects(call({ action: 'approve', token, approved: true }))
      await setImmediate()
      await f.app.action({ type: 'setRecall', runId: f.runId, excluded: true })
      if (!derived) assert.deepEqual(await call({ action: 'discard', token }), { status: 'discarded' })
      await f.app.action({ type: 'setRecall', runId: f.runId, excluded: false })
      opts.wait.resolve()
      await pending
      await assert.rejects(call({ action: 'approve', token, approved: true }))
      assert.equal(f.written.length, 0)
      assert.equal((await call({ action: 'status' })).status, 'ready')
    },
  )
}
