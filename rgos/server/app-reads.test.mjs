import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { request } from 'node:http'
import { createApp } from './http.mjs'
import { createIntegrations } from './integrations.mjs'
import { readApp } from './app-reads.mjs'
import { accountPage, accountsUrl } from './composio.fixture.mjs'

function fixture(options = {}) {
  const requests = []
  const env = { COMPOSIO_API_KEY: 'secret-fixture', RGOS_COMPOSIO_USER_ID: 'owner' }
  const service = createIntegrations({
    env,
    fetch: async (url, init) => {
      assert.equal(new URL(url).origin, 'https://backend.composio.dev')
      assert.equal(init.redirect, 'error')
      assert.equal(init.headers['x-api-key'], env.COMPOSIO_API_KEY)
      const data = init.body && JSON.parse(init.body)
      requests.push({ url, data })
      if (url.startsWith(accountsUrl))
        return Response.json(accountPage(url, init, 'owner', 'gmail', 'ca_mail'))
      if (url.endsWith('/session')) {
        if (!data.proxy_execute.enable) return Response.json({ session_id: 'trs_list' })
        assert.equal(data.instant, false)
        assert.deepEqual(data.manage_connections, { enable: false, enable_connection_removal: false })
        assert.equal(data.workbench.enable, false)
        assert.deepEqual(data.toolkits, { enable: ['gmail'] })
        assert.deepEqual(data.connected_accounts, { gmail: ['ca_mail'] })
        return Response.json({
          session_id: 'trs_1',
          config: { user_id: 'owner', connected_accounts: data.connected_accounts, ...options.config },
        })
      }
      if (url.includes('/trs_list/toolkits?toolkits=gmail'))
        return Response.json({
          items: [
            {
              slug: 'gmail',
              name: 'Gmail',
              connected_account: { user_id: 'owner', status: 'ACTIVE', id: 'ca_mail', ...options.account },
            },
          ],
        })
      assert.ok(url.endsWith('/trs_1/proxy_execute'))
      assert.equal(data.method, 'GET')
      assert.equal(data.toolkit_slug, 'gmail')
      const endpoint = new URL(data.endpoint)
      const path = '/gmail/v1/users/me/messages'
      assert.equal(endpoint.origin, 'https://gmail.googleapis.com')
      assert.ok([path, path + '/ab'].includes(endpoint.pathname))
      if (endpoint.pathname === path) await options.beforeList?.(init.signal)
      const payload =
        endpoint.pathname === path
          ? { messages: [{ id: 'ab' }] }
          : {
              payload: {
                headers: [
                  { name: 'subject', value: 'Website draft' },
                  { name: 'FROM', value: 'Writer' },
                ],
              },
              snippet: 'Check the copy',
              private: 'never echo',
              access_token: 'secret',
            }
      return Response.json({ result_type: 'completed', data: payload, status: 200, ...options.result })
    },
  })
  return {
    service,
    requests,
    read: (input = {}) => service.action({ action: 'read', slug: 'gmail', ...input }),
  }
}

for (const reason of ['logout', 'disconnect']) {
  test('HTTP reader stops before message metadata on ' + reason, { timeout: 5000 }, async (t) => {
    const started = Promise.withResolvers()
    const release = Promise.withResolvers()
    const { requests, service } = fixture({
      // Even if an upstream implementation ignores cancellation and returns
      // a successful inbox list, no follow-up message read is authorized.
      beforeList(signal) {
        started.resolve(signal)
        return release.promise
      },
    })
    const origin = 'https://fixture.invalid'
    const secret = 'synthetic-only-'.repeat(3)
    const server = createApp({ origin, secret, integrations: service })
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    t.after(() => {
      release.resolve()
      server.close()
      server.closeAllConnections()
    })
    let cookie, csrf
    function call(path, body, signal) {
      const headers = { host: 'fixture.invalid', origin, 'content-type': 'application/json' }
      if (cookie) headers.cookie = cookie
      if (csrf) headers['x-csrf-token'] = csrf
      return new Promise((resolve, reject) => {
        const req = request(
          {
            host: '127.0.0.1',
            port: server.address().port,
            path,
            headers,
            signal,
            method: body ? 'POST' : 'GET',
          },
          async (res) => {
            let raw = ''
            for await (const part of res) raw += part
            resolve({
              status: res.statusCode,
              body: JSON.parse(raw),
              cookie: res.headers['set-cookie']?.[0].split(';')[0],
            })
          },
        )
        req.once('error', reject)
        req.end(body && JSON.stringify(body))
      })
    }
    const read = { action: 'read', slug: 'gmail' }
    assert.equal((await call('/api/integrations', read)).status, 401)
    cookie = (await call('/api/login', { key: secret })).cookie
    assert.equal((await call('/api/integrations', read)).status, 403)
    assert.equal(requests.length, 0)
    csrf = (await call('/api/v1/auth/csrf')).body.csrf_token
    const client = new AbortController()
    const response = call('/api/integrations', read, client.signal)
    const signal = await started.promise
    if (reason === 'logout') {
      assert.equal((await call('/api/logout', {})).status, 200)
    } else {
      const aborted = once(signal, 'abort')
      client.abort()
      await assert.rejects(response, { name: 'AbortError' })
      await aborted
    }
    assert.ok(signal.aborted)
    release.resolve()
    if (reason === 'logout') assert.equal((await response).status, 403)
    await new Promise((resolve) => setImmediate(resolve))
    assert.equal(requests.filter((r) => r.url.endsWith('/proxy_execute')).length, 1)
    // The cancelled request must not poison the shared directory session.
    assert.equal((await service.action(read)).items.length, 1)
  })
}
test('owner-pinned Composio read uses fixed Gmail GETs, returns only selected text', async () => {
  const { requests, read } = fixture()
  const query = 'from:writer &drafts=1'
  assert.deepEqual(await read({ query }), {
    items: [{ title: 'Website draft', detail: 'Writer', text: 'Website draft\nWriter\nCheck the copy' }],
  })
  assert.equal(requests.length, 6)
  const url = new URL(requests.at(-2).data.endpoint)
  assert.equal(url.searchParams.get('q'), query)
  assert.equal(url.searchParams.has('drafts'), false)
})
test('invalid read, cross-account, unpinned session and incomplete reads fail closed', async () => {
  const { requests, read } = fixture()
  for (const input of [
    { slug: 'other' },
    { user_id: 'other' },
    { endpoint: 'https://invalid.example' },
    { method: 'POST' },
    { query: 1 },
    { query: 'x'.repeat(513) },
  ])
    await assert.rejects(read(input), /valid/)
  assert.equal(requests.length, 0)
  for (const options of [
    { account: { user_id: 'other' } },
    { account: { status: 'EXPIRED' } },
    { account: { id: 'bad' } },
    { config: { user_id: 'other' } },
    { config: { connected_accounts: {} } },
    { config: { connected_accounts: { gmail: ['ca_other'] } } },
  ]) {
    const app = fixture(options)
    await assert.rejects(app.read(), /verify|Connect/)
    assert.equal(
      app.requests.some((r) => r.url.endsWith('/proxy_execute')),
      false,
    )
  }
  for (const result of [{ status: 403 }, { result_type: 'failed' }, { error: 'secret' }])
    await assert.rejects(fixture({ result }).read(), /Could not verify/)
})
test('document URLs are parsed as identifiers. Invalid input never becomes an endpoint', async () => {
  for (const value of [
    'https://docs.google.com.evil.example/document/d/x',
    'https://docs.google.com/spreadsheets/d/x',
    '../page',
    'https://docs.google.com/document/d/x%2Fz',
    'javascript:foo',
  ])
    await assert.rejects(
      readApp('googledocs', value, () => assert.fail()),
      /Paste/,
    )
  await assert.rejects(readApp('gmail', '', async () => ({ messages: [{ id: '../page' }] })))
  const doc = await readApp(
    'googledocs',
    'https://docs.google.com/document/d/ab-12/edit?x=2',
    async (url) => {
      assert.equal(new URL(url).pathname, '/v1/documents/ab-12')
      return {
        title: 'Brief',
        body: { content: [{ paragraph: { elements: [{ textRun: { content: 'First draft' } }] } }] },
      }
    },
  )
  assert.equal(doc[0].text, 'Brief\nFirst draft')
  const slides = await readApp('googleslides', 'slide_id', async () => ({
    title: 'Deck',
    slides: [
      { pageElements: [{ shape: { text: { textElements: [{ textRun: { content: 'Overview' } }] } } }] },
    ],
  }))
  assert.equal(slides[0].text, 'Deck\nSlide 1\nOverview')
  const sheet = await readApp('googlesheets', 'sheet_id', async (url) => {
    assert.ok(url.endsWith('/sheet_id/values/A1:Z50'))
    return {
      values: [
        [0, 2, false],
        ['hello', 'world'],
      ],
    }
  })
  assert.equal(sheet[0].text, 'Sheet\n0\t2\tfalse\nhello\tworld')
})
test('Drive handles quoted names and Calendar excludes descriptions and invitees', async () => {
  const drive = await readApp('googledrive', "Sam's", async (url) => {
    assert.equal(new URL(url).searchParams.get('q'), "trashed = false and name contains 'Sam\\'s'")
    return { files: [{ name: 'Budget', id: 'A1', owner: 'private' }] }
  })
  assert.equal(drive[0].text, 'Budget\nhttps://drive.google.com/open?id=A1')
  const appointments = await readApp('googlecalendar', '', async () => ({
    items: [
      { summary: 'Planning', start: { date: '2026-12-31' }, description: 'secret', location: 'Office' },
    ],
  }))
  assert.equal(appointments[0].text, 'Planning\n2026-12-31\nOffice')
})
