import test from 'node:test'
import assert from 'node:assert/strict'
import { createIntegrations } from './integrations.mjs'
import { accountPage, accountsUrl } from './composio.fixture.mjs'

const names = ['youtube', 'instagram', 'tiktok', 'canva', 'pinterest', 'threads']
const user = 'owner'
function reader(slug, responses = [], fault = '') {
  const calls = []
  const requests = []
  const service = createIntegrations({
    env: { COMPOSIO_API_KEY: 'fixture', RGOS_COMPOSIO_USER_ID: user },
    async fetch(url, init) {
      const root = 'https://backend.composio.dev/api/v3.1/tool_router/session'
      const body = init.body && JSON.parse(init.body)
      calls.push(url)
      assert.equal(init.redirect, 'error')
      if (url === root && !body.proxy_execute.enable) return Response.json({ session_id: 'trs_directory' })
      if (url === root + '/trs_directory/toolkits?toolkits=' + slug)
        return Response.json({
          items: [
            { slug, name: slug, connected_account: { id: 'ca_only', status: 'ACTIVE', user_id: user } },
          ],
        })
      if (url.startsWith(accountsUrl)) {
        const page = accountPage(url, init, user, slug, 'ca_only', fault === 'multiple')
        if (fault === 'other') page.items[0].user_id = 'other'
        if (fault === 'shared') page.items[0].experimental.account_type = 'SHARED'
        if (fault === 'disabled') page.items[0].is_disabled = true
        return Response.json(page)
      }
      if (url === root) {
        assert.deepEqual(body.toolkits, { enable: [slug] })
        assert.equal(body.instant, false)
        assert.equal(body.workbench.enable, false)
        assert.equal(body.manage_connections.enable, false)
        assert.equal(body.user_id, user)
        assert.deepEqual(body.connected_accounts, { [slug]: ['ca_only'] })
        return Response.json({
          session_id: 'trs_private',
          config: {
            user_id: user,
            connected_accounts: { [slug]: [fault === 'swap' ? 'ca_other' : 'ca_only'] },
          },
        })
      }
      assert.equal(url, root + '/trs_private/proxy_execute')
      assert.equal(body.toolkit_slug, slug)
      const data = responses[requests.length]
      requests.push(body)
      return Response.json({ result_type: 'completed', status: fault === 'redirect' ? 302 : 200, data })
    },
  })
  return { calls, requests, read: (extra = {}) => service.action({ action: 'read', slug, ...extra }) }
}
const channelId = 'UC0123456789abcdefghijKL'
const playlistId = 'UU0123456789abcdefghijKL'
const channel = {
  id: channelId,
  snippet: { title: 'Dawn Film', description: 'private-bio' },
  contentDetails: { relatedPlaylists: { uploads: playlistId } },
  statistics: { videoCount: '25', viewCount: '43916', subscriberCount: '8110', hiddenSubscriberCount: false },
}
const entry = (id, privacyStatus = 'public') => ({
  status: { privacyStatus },
  contentDetails: { videoId: id },
  snippet: { playlistId, channelId, videoOwnerChannelId: channelId },
})
const video = (id, title) => ({
  id,
  status: { privacyStatus: 'public' },
  snippet: {
    channelId,
    title,
    publishedAt: '2026-12-23T00:00:00Z',
    description: 'Behind the scenes',
    thumbnails: 'private-url',
  },
  statistics: { viewCount: '456', commentCount: '0', likeCount: '89', dislikeCount: 'private-number' },
})
const newest = 'abcde_12345',
  older = 'pqrst-67890'
const pages = [
  { items: [channel] },
  {
    items: [entry(newest), entry('sealed12345', 'private'), entry('hidden12345', 'unlisted'), entry(older)],
    nextPageToken: 'private-cursor',
  },
  { items: [video(older, 'Setting up'), video(newest, 'First light')] },
]
test('YouTube verifies a single channel and lists public uploads in playlist order with comparable counts', async () => {
  const f = reader('youtube', pages)
  const { items } = await f.read()
  assert.equal(f.calls.length, 7)
  assert.ok(f.requests.every((x) => x.method === 'GET' && !x.body && !x.parameters))
  const paths = f.requests.map((row) => new URL(row.endpoint))
  assert.deepEqual(
    paths.map((url) => url.origin + url.pathname),
    ['channels', 'playlistItems', 'videos'].map((name) => 'https://www.googleapis.com/youtube/v3/' + name),
  )
  const [profile, list, details] = paths.map((url) => url.searchParams)
  assert.equal(profile.get('mine'), 'true')
  assert.equal(profile.get('maxResults'), '2')
  assert.equal(list.get('playlistId'), playlistId)
  assert.equal(list.get('maxResults'), '10')
  assert.doesNotMatch(list.get('fields'), /title|description/)
  assert.equal(details.get('id'), newest + ',' + older)
  assert.deepEqual(
    items.map((x) => x.title),
    ['Dawn Film', 'First light', 'Setting up'],
  )
  assert.match(items[0].text, /25 public videos · 43,916 views · 8,110 subscribers \(rounded\)/)
  assert.match(items[0].text, /First light · 2026-12-23 · 456 views · 89 likes · 0 comments\nSetting up/)
  assert.doesNotMatch(items[0].text, /Behind the scenes/)
  assert.match(items[1].text, /watch\?v=abcde_12345\nBehind the scenes/)
  assert.doesNotMatch(
    JSON.stringify([f.requests, items]),
    /private-|hidden12345|sealed12345|ca_only|trs_private/,
  )
})
test('YouTube omits unpublished items, hidden counts and videos made private between reads', async () => {
  const a = structuredClone(pages)
  a[0].items[0].statistics.hiddenSubscriberCount = true
  a[2].items[1].status.privacyStatus = 'private'
  const result = await reader('youtube', a).read()
  assert.deepEqual(
    result.items.map((x) => x.title),
    ['Dawn Film', 'Setting up'],
  )
  assert.doesNotMatch(JSON.stringify(result), /8110|8,110|subscribers|First light|abcde_12345/)
  const empty = reader('youtube', [pages[0], { items: [entry(newest, 'unlisted')] }])
  assert.equal((await empty.read()).items.length, 1)
  assert.equal(empty.requests.length, 2)
})
test('YouTube rejects ambiguous channels, injected IDs, swapped playlists and wrong video ownership', async () => {
  for (const mutate of [
    ([page]) => (page.nextPageToken = 'changed'),
    ([page]) => page.items.push(channel),
    ([page]) => (page.items[0].contentDetails.relatedPlaylists.uploads = 'a&channelId=other'),
    ([, list]) => (list.items[0].snippet.playlistId = 'other'),
    ([, list]) => (list.items[0].snippet.videoOwnerChannelId = 'foreign'),
    ([, list]) => (list.items[0].contentDetails.videoId = '123,foreign'),
    ([, , videos]) => (videos.items[0].id = 'another'),
    ([, , videos]) => (videos.items[0].snippet.channelId = 'other'),
  ]) {
    const a = structuredClone(pages)
    mutate(a)
    const f = reader('youtube', a)
    await assert.rejects(f.read(), /YouTube/)
    assert.doesNotMatch(JSON.stringify(f.requests), /foreign|other/)
  }
})
test('all creator paths refuse client parameters, wrong accounts, changed pins, multiple accounts and redirected reads', async () => {
  for (const slug of names) {
    const f = reader(slug)
    for (const extra of [
      { query: 'other' },
      { method: 'POST' },
      { body: {} },
      { user_id: 'other' },
      { endpoint: 'https://example.invalid/' },
      { account: 'other' },
      { cursor: 'next' },
    ])
      await assert.rejects(f.read(extra))
    assert.equal(f.calls.length, 0)
    for (const fault of ['other', 'shared', 'disabled', 'multiple', 'swap', 'redirect']) {
      const broken = reader(slug, [{ error: 'private-error' }], fault)
      await assert.rejects(broken.read(), (err) => err.expose && !err.message.includes('private-error'))
      assert.equal(broken.requests.length, fault === 'redirect' ? 1 : 0)
    }
  }
})
test('TikTok has one fixed JSON list operation and no embedded media or provider diagnostics', async () => {
  const response = {
    data: {
      videos: [
        {
          id: '10000000000000000001',
          title: 'Morning shoot',
          video_description: 'Lights on',
          create_time: 1767225600,
          view_count: 1800,
          share_count: 30,
          cover_image_url: 'private-url',
        },
      ],
    },
    error: { code: 'ok', log_id: 'private-log' },
  }
  const f = reader('tiktok', [response])
  const { items } = await f.read()
  assert.deepEqual(f.requests, [
    {
      toolkit_slug: 'tiktok',
      method: 'POST',
      endpoint:
        'https://open.tiktokapis.com/v2/video/list/?fields=id,title,video_description,create_time,view_count,like_count,comment_count,share_count',
      body: { max_count: 10 },
      parameters: [{ type: 'header', name: 'Content-Type', value: 'application/json' }],
    },
  ])
  assert.equal(items[0].text, 'Morning shoot\n2026-01-01 · 1,800 views · 30 shares\nLights on')
  assert.doesNotMatch(JSON.stringify(items), /private-|10000000000000000001/)
  await assert.rejects(reader('tiktok', [{ ...response, error: { code: 'denied' } }]).read(), /video list/)
})
test('Instagram and Threads match the account, omit foreign authors, reposts, media and cursors', async () => {
  for (const slug of ['instagram', 'threads']) {
    const me = { id: '123', user_id: '123', username: 'studio' }
    const post = {
      id: '456',
      username: 'studio',
      owner: { id: '123' },
      timestamp: '2026-12-05T10:00:00+0000',
      caption: 'Daylight\nStudio tips',
      text: 'Set tips',
      media_url: 'private-image',
      comments_count: 9,
    }
    const page = {
      data: [
        post,
        { ...post, username: 'else', caption: 'private-body', text: 'private-body' },
        { ...post, media_type: 'REPOST_FACADE' },
      ],
      paging: { next: 'private-next' },
    }
    if (slug === 'threads') page.data.push({ ...post, owner: { id: 'other' }, text: 'private-post' })
    const f = reader(slug, [me, page])
    const { items } = await f.read()
    assert.equal(f.requests.length, 2)
    assert.ok(f.requests.every((row) => row.method === 'GET'))
    assert.deepEqual(
      f.requests.map((x) => new URL(x.endpoint).pathname),
      slug === 'threads' ? ['/v1.0/me', '/v1.0/me/threads'] : ['/v27.0/me', '/v27.0/123/media'],
    )
    assert.equal(items.length, 1)
    assert.equal(
      items[0].text,
      slug === 'threads'
        ? '@studio · 2026-12-05\nSet tips'
        : '@studio · 2026-12-05 · 9 comments\nDaylight\nStudio tips',
    )
    assert.doesNotMatch(JSON.stringify(items), /private-/)
    const bad = reader(slug, [{ id: '123/other', user_id: '123/other', username: 'studio' }])
    await assert.rejects(bad.read())
    assert.equal(bad.requests.length, 1)
  }
})
test('Canva verifies team and owner and keeps sharing links and private thumbnails out of the preview', async () => {
  const owner = { team_id: 'private-team', user_id: 'private-owner' }
  const design = {
    title: 'Autumn lookbook',
    updated_at: 1767225600,
    page_count: 4,
    owner,
    urls: { edit_url: 'private-edit' },
    thumbnail: 'private',
  }
  const f = reader('canva', [{ team_user: owner }, { items: [design] }])
  const { items } = await f.read()
  assert.deepEqual(
    f.requests.map((x) => x.endpoint),
    [
      'https://api.canva.com/rest/v1/users/me',
      'https://api.canva.com/rest/v1/designs?ownership=owned&sort_by=modified_descending&limit=10',
    ],
  )
  assert.equal(items[0].text, 'Autumn lookbook\nUpdated 2026-01-01 · 4 pages')
  assert.doesNotMatch(JSON.stringify(items), /private/)
  for (const change of [{ team_id: 'other' }, { user_id: 'other' }])
    await assert.rejects(
      reader('canva', [
        { team_user: owner },
        { items: [{ ...design, owner: { ...owner, ...change } }] },
      ]).read(),
      /Canva design/,
    )
})
test('Pinterest requires owned Pins, caps the result and discards private notes and links', async () => {
  const pin = {
    id: '123',
    title: 'Vision board',
    description: 'Muted blues',
    is_owner: true,
    note: 'private-note',
    link: 'private-link',
  }
  const f = reader('pinterest', [
    { items: [{ ...pin, is_owner: false }, { ...pin, is_owner: undefined }, ...Array(20).fill(pin)] },
  ])
  const { items } = await f.read()
  assert.equal(f.requests[0].endpoint, 'https://api.pinterest.com/v5/pins?page_size=10')
  assert.equal(items.length, 8)
  assert.equal(items[0].text, 'Vision board\nMuted blues')
  assert.doesNotMatch(JSON.stringify(items), /private/)
})
