import test from 'node:test'
import assert from 'node:assert/strict'
import { createIntegrations } from './integrations.mjs'
import { accountPage, accountsUrl } from './composio.fixture.mjs'
import { supported } from './app-reads.mjs'
import { meetingReaders } from './app-meeting-reads.mjs'
import snapshot from './composio-catalog.json' with { type: 'json' }

const env = { COMPOSIO_API_KEY: 'fixture-only-project-key', RGOS_COMPOSIO_USER_ID: 'owner-fixture' }
const item = {
  name: 'Calendar',
  slug: 'googlecalendar',
  enabled: true,
  composio_managed_auth_schemes: ['OAUTH2'],
  meta: { description: 'Manage events', logo: 'https://invalid.example/a.png' },
}
function fixture() {
  const calls = []
  const data = {
    page: { items: [{ ...item }], next_cursor: 'page+/2=' },
    link: { redirect_url: 'https://connect.composio.dev/link/lt_abc', link_token: 'private' },
  }
  const service = createIntegrations({
    env,
    fetch: async (url, init) => {
      assert.equal(init.headers['x-api-key'], env.COMPOSIO_API_KEY)
      assert.equal(init.redirect, 'error')
      const body = init.body && JSON.parse(init.body)
      calls.push({ url, body, method: init.method })
      if (url.startsWith(accountsUrl)) {
        const list = accountPage(url, init, env.RGOS_COMPOSIO_USER_ID, item.slug, 'ca_first')
        data.alter?.(list, list.items[0])
        return Response.json(list)
      }
      if (url.endsWith('/session') && body.proxy_execute.enable) {
        assert.deepEqual(body.connected_accounts, { googlecalendar: ['ca_first'] })
        return Response.json({
          session_id: 'trs_calendar',
          config: { user_id: env.RGOS_COMPOSIO_USER_ID, connected_accounts: body.connected_accounts },
        })
      }
      if (url.endsWith('/trs_calendar/proxy_execute'))
        return Response.json({ status: 200, result_type: 'completed', data: { items: [] } })
      if (url.endsWith('/session')) return Response.json({ session_id: 'trs_123', mcp: { url: 'private' } })
      assert.ok(url.startsWith('https://backend.composio.dev/api/v3.1/tool_router/session/trs_123/'))
      return Response.json(url.endsWith('/link') ? data.link : data.page)
    },
  })
  return { service, calls, data }
}
test('no implicit project or owner and no calls before explicit use', async () => {
  for (const value of [{}, { COMPOSIO_API_KEY: 'test' }, { RGOS_COMPOSIO_USER_ID: 'test' }]) {
    const app = createIntegrations({ env: value, fetch: () => assert.fail('unexpected call') })
    assert.equal(app.configured, false)
    await assert.rejects(app.action({ action: 'list' }), /Configure/)
  }
  const { service, calls } = fixture()
  for (const input of [
    { action: 'list', user_id: 'other' },
    { action: 'connect', slug: '../bad' },
    { action: 'execute' },
    { action: 'connect', slug: item.slug, callback: 'https://invalid.example' },
  ]) {
    await assert.rejects(service.action(input), /valid/)
  }
  assert.equal(calls.length, 0)
})
test('the complete public Composio catalog pages offline, without auth state or a project key', async () => {
  let requests = 0
  const service = createIntegrations({ env: {}, fetch: () => requests++ })
  assert.equal(service.configured, false)
  assert.equal(snapshot.source, 'https://docs.composio.dev/toolkits')
  assert.deepEqual(service.catalog, { total: 2623, updated: '2026-12-30' })
  const source = new Map(snapshot.toolkits)
  assert.equal(source.size, service.catalog.total)
  const seen = new Set()
  let cursor
  do {
    const page = await service.action({ action: 'catalog', search: '', connected: false, cursor })
    assert.equal(page.source, 'catalog')
    assert.equal(page.updated, service.catalog.updated)
    assert.equal(page.total, source.size)
    assert.equal(page.items.length, Math.min(40, page.total - seen.size))
    if (!cursor) {
      for (const slug of [...supported, ...meetingReaders])
        assert.ok(page.items.some((app) => app.slug === slug))
    }
    for (const row of page.items) {
      assert.match(row.slug, /^(?:[a-z0-9]|_[0-9])[a-z0-9_-]*$/)
      assert.ok(row.name.trim() && row.name.length <= 96 && row.slug.length <= 128)
      assert.doesNotMatch(row.name, /[<>\p{Cc}\p{Bidi_Control}]/u)
      assert.deepEqual(row, {
        slug: row.slug,
        name: source.get(row.slug),
        status: 'catalog',
        description: '',
      })
      assert.ok(!seen.has(row.slug))
      seen.add(row.slug)
    }
    cursor = page.nextCursor
  } while (cursor)
  assert.equal(cursor, null)
  assert.deepEqual(seen, new Set(source.keys()))
  for (const action of ['read', 'connect', 'status']) {
    await assert.rejects(service.action({ action, slug: 'gmail' }), /Configure/)
  }
  await assert.rejects(service.mailbox(), /Connect Gmail/)
  assert.equal(requests, 0)
})
test('catalog search ranks exact names, supports spacing and numeric aliases, and keeps paging local', async () => {
  const { service, calls } = fixture()
  const browse = (search, cursor) => service.action({ action: 'catalog', search, cursor, connected: false })
  for (const [term, slug] of [
    [' YouTube ', 'youtube'],
    ['youTube anaLYTics', 'youtube_analytics'],
    ['higgsfield', 'higgsfield'],
    ['Google Sheets', 'googlesheets'],
    ['google-sheets', 'googlesheets'],
    ['1Password', '_1password'],
    ['x', 'twitter'],
    ['Open AI', 'openai'],
    ['gmail', 'gmail'],
    ['LinkedIn', 'linkedin'],
  ])
    assert.equal((await browse(term)).items[0].slug, slug)
  assert.deepEqual((await browse('does-not-exist-928173')).items, [])
  const first = await browse('google')
  assert.ok(first.nextCursor)
  const second = await browse('google', first.nextCursor)
  assert.equal(second.nextCursor, null)
  assert.equal(new Set([...first.items, ...second.items].map((x) => x.slug)).size, first.total)
  for (const invalid of [
    { cursor: first.nextCursor, search: 'gmail' },
    { cursor: 'live-token' },
    { connected: true },
    { search: 'a'.repeat(129) },
    { search: {} },
    { slug: 'gmail' },
    { endpoint: 'https://invalid.example' },
    { user_id: 'other' },
    { status: 'connected' },
    { cursor: 'catalog:0:invalid' },
  ])
    await assert.rejects(service.action({ action: 'catalog', ...invalid }))
  await assert.rejects(service.action({ action: 'list', cursor: first.nextCursor }), /valid/)
  await assert.rejects(service.action({ action: 'connect', slug: 'gmail', status: 'catalog' }), /valid/)
  await assert.rejects(service.action({ action: 'read', slug: 'higgsfield' }), /valid/)
  assert.equal(calls.length, 0)
  // The public directory can never provide missing live account proof.
  await assert.rejects(service.action({ action: 'connect', slug: 'gmail' }), /cannot start/)
  assert.equal(calls.length, 2)
  await assert.rejects(
    service.action({ action: 'status', slug: 'gmail' }),
    /unavailable in your Composio project/,
  )
  assert.ok(!calls.some(({ url }) => url.endsWith('/link')))
})
test('an underscored numeric toolkit still requires a live, matching Composio lookup', async () => {
  const { service, calls, data } = fixture()
  for (const slug of ['__proto__', '_invalid', '_1/invalid', '_2?toolkits=other']) {
    await assert.rejects(service.action({ action: 'connect', slug }), /valid/)
  }
  assert.equal(calls.length, 0)
  data.page.items = [{ ...item, name: '1password', slug: '_1password' }]
  const live = await service.action({ action: 'status', slug: '_1password' })
  assert.equal(live.status, 'disconnected')
  assert.ok(calls.at(-1).url.endsWith('/toolkits?toolkits=_1password'))
})
test('Composio scopes sessions to the host owner, keeps credentials private and verifies status', async () => {
  const { service, calls, data } = fixture()
  const [page] = await Promise.all([
    service.action({ action: 'list', search: 'Cal & ?', cursor: 'p+=', connected: true }),
    service.action({ action: 'list' }),
  ])
  assert.equal(calls.filter((c) => c.url.endsWith('/session')).length, 1)
  assert.equal(calls[0].body.user_id, env.RGOS_COMPOSIO_USER_ID)
  assert.equal(calls[0].body.instant, false)
  assert.deepEqual(calls[0].body.manage_connections, { enable: true, enable_connection_removal: false })
  const query = new URL(calls.find((c) => c.url.includes('cursor')).url).searchParams
  assert.equal(query.get('cursor'), 'p+=')
  assert.equal(query.get('search'), 'Cal & ?')
  assert.equal(query.get('is_connected'), 'true')
  assert.deepEqual(page, {
    items: [{ name: item.name, slug: item.slug, status: 'disconnected', description: item.meta.description }],
    nextCursor: 'page+/2=',
  })
  assert.deepEqual(await service.action({ action: 'connect', slug: item.slug }), {
    url: data.link.redirect_url,
  })
  assert.deepEqual(calls.at(-1).body, { toolkit: item.slug })
  const account = {
    user_id: env.RGOS_COMPOSIO_USER_ID,
    id: 'ca_first',
    status: 'INITIATED',
    token: 'private',
  }
  data.page.items[0].connected_account = account
  const status = () => service.action({ action: 'status', slug: item.slug })
  assert.equal((await status()).status, 'pending')
  account.status = 'ACTIVE'
  assert.deepEqual(await status(), { ...page.items[0], status: 'connected', account: 'verified' })
  await assert.rejects(service.action({ action: 'connect', slug: item.slug }), /Refresh/)
  account.user_id = 'other'
  await assert.rejects(status(), /Could not verify/)
})
test('concurrent expired directory requests share a fresh session and keep the original lookup', async () => {
  let opened = 0
  const paths = []
  const service = createIntegrations({
    env,
    fetch: async (url, init) => {
      if (url.endsWith('/session')) {
        assert.equal(JSON.parse(init.body).user_id, env.RGOS_COMPOSIO_USER_ID)
        return Response.json({ session_id: 'trs_' + ++opened })
      }
      const { pathname, search } = new URL(url)
      assert.equal(init.method, 'GET')
      paths.push(pathname.split('/').at(-2) + search)
      if (pathname.includes('/trs_1/'))
        return new Response('private', { status: search.includes('limit') ? 410 : 404 })
      return Response.json({ items: [item] })
    },
  })
  const [page, status] = await Promise.all([
    service.action({ action: 'list', search: 'Calendar', connected: true }),
    service.action({ action: 'status', slug: item.slug }),
  ])
  assert.equal(status.slug, item.slug)
  assert.deepEqual(page.items, [status])
  assert.equal(opened, 2)
  assert.deepEqual(
    paths.sort(),
    ['trs_1', 'trs_2'].flatMap((id) => [
      id + '?limit=40&search=Calendar&is_connected=true',
      id + '?toolkits=googlecalendar',
    ]),
  )
})

test('directory recovery stops after one renewal and never replays a sign-in request', async () => {
  let expired = true
  let sessions = 0
  let links = 0
  const service = createIntegrations({
    env,
    fetch: async (url) => {
      if (url.endsWith('/session')) return Response.json({ session_id: 'trs_' + ++sessions })
      if (url.endsWith('/link')) links++
      else if (!expired) return Response.json({ items: [item] })
      return new Response('private-upstream', { status: 410 })
    },
  })
  await assert.rejects(service.action({ action: 'list' }), /Could not verify/)
  assert.equal(sessions, 2)
  expired = false
  await assert.rejects(service.action({ action: 'connect', slug: item.slug }), /Could not verify/)
  assert.equal(links, 1)
  assert.equal(sessions, 3)
})

test('Composio rejects untrusted authorization targets and keeps upstream errors private', async () => {
  const { service, data } = fixture()
  for (const url of [
    'http://app.composio.dev/link/no',
    'https://connect.composio.dev.invalid.example/link/a',
    'https://token@app.composio.dev/link/a',
    'https://app.composio.dev/other',
  ]) {
    data.link.redirect_url = url
    await assert.rejects(service.action({ action: 'connect', slug: item.slug }), /Could not verify/)
  }
  const bad = createIntegrations({
    env,
    fetch: async () => {
      throw Error('private secret')
    },
  })
  await assert.rejects(bad.action({ action: 'list' }), (e) => e.expose && !e.message.includes('private'))
})

test('a read never guesses between multiple active accounts or follows an upstream redirect', async () => {
  const { service, calls, data } = fixture()
  data.page.items = ['ca_first', 'ca_second'].map((id) => ({
    ...item,
    connected_account: { id, status: 'ACTIVE', user_id: env.RGOS_COMPOSIO_USER_ID },
  }))
  await assert.rejects(service.action({ action: 'read', slug: item.slug }), /which account/)
  assert.equal(calls.length, 2)
  const redirected = createIntegrations({
    env,
    fetch: async () => ({
      ok: true,
      status: 200,
      redirected: true,
      json: async () => ({ session_id: 'trs_wrong', items: [] }),
    }),
  })
  await assert.rejects(redirected.action({ action: 'list' }), /Could not verify/)
})
test('a single default toolkit account does not establish unique active private access', async () => {
  const { service, calls, data } = fixture()
  data.page.items[0].connected_account = {
    id: 'ca_first',
    user_id: env.RGOS_COMPOSIO_USER_ID,
    status: 'ACTIVE',
    auth_config: { id: 'ac_fixture' },
  }
  const read = () => service.action({ action: 'read', slug: item.slug })
  for (const alter of [
    (page, row) => page.items.push({ ...row, id: 'ca_second' }),
    (page) => (page.next_cursor = 'private-cursor'),
    (page) => (page.total_items = 2),
    (page) => (page.total_pages = 2),
    (page) => (page.current_page = 2),
    (page) => (page.items = []),
    (page) => (page.items = null),
    (_, row) => (row.id = 'ca_replaced'),
    (_, row) => (row.user_id = 'wrong-owner'),
    (_, row) => (row.toolkit.slug = 'gmail'),
    (_, row) => (row.status = 'EXPIRED'),
    (_, row) => (row.experimental.account_type = 'SHARED'),
    (_, row) => (row.is_disabled = true),
    (_, row) => delete row.is_disabled,
    (_, row) => (row.auth_config.is_disabled = true),
    (_, row) => (row.auth_config.id = 'ac_changed'),
    (_, row) => delete row.auth_config,
  ]) {
    data.alter = alter
    await assert.rejects(read(), (e) => e.expose && !/private-|ca_|ac_|wrong-owner/.test(e.message))
    assert.ok(calls.at(-1).url.startsWith(accountsUrl))
  }
  assert.ok(!calls.some((c) => c.body?.proxy_execute?.enable || c.url.endsWith('/proxy_execute')))
  // The filtered list may omit its deprecated user_id. The required owner
  // and account ID were already established in the session's toolkit row.
  data.alter = (_, row) => delete row.user_id
  assert.deepEqual(await read(), { items: [] })
  assert.equal(calls.filter((c) => c.url.endsWith('/proxy_execute')).length, 1)
})

test('only an explicit reader check verifies a private account, never content or a grant', async () => {
  const { service, calls, data } = fixture()
  const selected = { id: 'ca_first', status: 'ACTIVE', user_id: env.RGOS_COMPOSIO_USER_ID }
  const entry = data.page.items[0]
  entry.connected_account = selected
  data.page.items.push({ ...item, slug: 'unsupported', connected_account: selected })
  const status = (slug = item.slug) => service.action({ action: 'status', slug })
  const [summary] = (await service.action({ action: 'list' })).items
  assert.equal(summary.status, 'connected')
  assert.equal(summary.account, undefined)
  assert.equal((await status('unsupported')).account, undefined)
  assert.equal(calls.filter((c) => c.url.startsWith(accountsUrl)).length, 0)
  for (const [expected, alter] of [
    ['verified', undefined],
    ['multiple', (page, row) => page.items.push({ ...row, id: 'ca_another' })],
    ['mismatch', (page) => (page.next_cursor = 'private-more')],
    ['missing', (page) => (page.items = [])],
    ['disabled', (_, row) => (row.auth_config.is_disabled = true)],
    ['disabled', (_, row) => (row.is_disabled = true)],
    ['mismatch', (_, row) => (row.id = 'ca_other')],
    ['mismatch', (_, row) => (row.user_id = 'private-user')],
    ['mismatch', (_, row) => (row.experimental.account_type = 'SHARED')],
    ['mismatch', (_, row) => delete row.auth_config],
  ]) {
    data.alter = alter
    assert.deepEqual(await status(), { ...summary, account: expected })
    assert.ok(calls.at(-1).url.startsWith(accountsUrl))
  }
  data.alter = undefined
  entry.enabled = false
  assert.equal((await status()).account, 'disabled')
  entry.enabled = true
  selected.id = 'private-invalid'
  assert.equal((await status()).account, 'mismatch')
  selected.id = 'ca_first'
  data.page.items.push({ ...entry })
  await assert.rejects(status(), /one active private connection/)
  await assert.rejects(
    service.action({ action: 'connect', slug: item.slug }),
    /one active private connection/,
  )
  data.page.items.pop()
  assert.equal((await status()).account, 'verified')
  data.alter = (page, row) => page.items.push({ ...row, id: 'ca_second' })
  await assert.rejects(service.action({ action: 'read', slug: item.slug }), /one active private connection/)
  assert.ok(calls.every((c) => c.method === 'GET' || c.body?.proxy_execute?.enable === false))
  assert.equal(calls.filter((c) => c.method === 'POST').length, 1)
})

const schema = {
  type: 'object',
  properties: {
    to: { type: 'string', description: 'Long text the bot does not need', examples: ['x'] },
    guests: { type: 'array', items: { type: 'object', properties: { email: { type: 'string' } } } },
  },
  required: ['to'],
}
const send = {
  slug: 'GOOGLECALENDAR_CREATE_EVENT',
  description: 'Create an event.\n\nMore detail.',
  toolkit: { slug: 'googlecalendar' },
  input_parameters: schema,
}
function acting(answer = () => Response.json({ successful: true, data: { id: 'ev1' }, error: null })) {
  const calls = []
  const service = createIntegrations({
    env,
    verifyAccount: async () => 'ca_first',
    fetch: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body && JSON.parse(init.body) })
      assert.equal(init.headers['x-api-key'], env.COMPOSIO_API_KEY)
      assert.equal(init.redirect, 'error')
      if (url.includes('/tools/execute/')) return answer()
      if (url.includes('/tools?')) return Response.json({ items: [send], next_cursor: null })
      if (url.endsWith('/tools/GMAIL_SEND_EMAIL'))
        return Response.json({ slug: 'GMAIL_SEND_EMAIL', toolkit: { slug: 'gmail' } })
      return Response.json(send)
    },
  })
  return { service, calls, posts: () => calls.filter((c) => c.method === 'POST') }
}
const act = {
  action: 'execute',
  slug: 'googlecalendar',
  tool: 'GOOGLECALENDAR_CREATE_EVENT',
  arguments: { to: 'a@example.com' },
}

test('lists an app’s actions with only names, types and what is required', async () => {
  const { service, calls } = acting()
  const reply = await service.action({ action: 'tools', slug: 'googlecalendar', search: 'event' })
  assert.equal(
    calls[0].url,
    'https://backend.composio.dev/api/v3.1/tools?toolkit_slug=googlecalendar&limit=25&query=event',
  )
  assert.deepEqual(reply.items, [
    {
      action: 'GOOGLECALENDAR_CREATE_EVENT',
      description: 'Create an event. More detail.',
      input: {
        type: 'object',
        properties: {
          to: { type: 'string' },
          guests: { type: 'array', items: { type: 'object', properties: { email: { type: 'string' } } } },
        },
        required: ['to'],
      },
    },
  ])
})

test('an action runs once with the verified account and owner', async () => {
  const { service, posts } = acting()
  let sending = 0
  const reply = await service.action(act, undefined, () => sending++)
  assert.deepEqual(reply, { successful: true, data: { id: 'ev1' } })
  assert.equal(sending, 1)
  assert.deepEqual(posts(), [
    {
      url: 'https://backend.composio.dev/api/v3.1/tools/execute/GOOGLECALENDAR_CREATE_EVENT',
      method: 'POST',
      body: { connected_account_id: 'ca_first', user_id: env.RGOS_COMPOSIO_USER_ID, arguments: act.arguments },
    },
  ])
})

test('an action from another app is refused before anything leaves', async () => {
  const { service, posts } = acting()
  await assert.rejects(
    service.action({ ...act, tool: 'GMAIL_SEND_EMAIL' }, undefined, () => assert.fail('sent')),
    /does not belong to this app/,
  )
  assert.equal(posts().length, 0)
})

test('a timeout or server error after sending is unknown, and never retried', async () => {
  for (const answer of [
    () => {
      throw new DOMException('Timed out', 'TimeoutError')
    },
    () => new Response('gateway', { status: 502 }),
    () => Response.json({ successful: false, data: { status_code: 503 }, error: 'Upstream' }),
  ]) {
    const { service, posts } = acting(answer)
    const reply = await service.action(act)
    assert.deepEqual(reply, {
      successful: false,
      unknown: true,
      error: 'It may have gone through. Check before trying again.',
    })
    assert.equal(posts().length, 1)
  }
})

test('the bot reads the provider’s error, and never a key or token', async () => {
  const bad = acting(() => Response.json({ error: { message: 'Missing field start_time' } }, { status: 400 }))
  assert.deepEqual(await bad.service.action(act), { successful: false, error: 'Missing field start_time' })
  const failed = acting(() => Response.json({ successful: false, data: {}, error: 'Calendar not found' }))
  assert.deepEqual(await failed.service.action(act), { successful: false, error: 'Calendar not found' })
  const echo = acting(() =>
    Response.json({
      successful: true,
      data: { access_token: 'private-value', nextPageToken: 'page2', note: env.COMPOSIO_API_KEY },
    }),
  )
  assert.deepEqual((await echo.service.action(act)).data, {
    access_token: '(hidden)',
    nextPageToken: 'page2',
    note: '(hidden)',
  })
})
