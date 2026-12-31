import test from 'node:test'
import assert from 'node:assert/strict'
import { createIntegrations } from './integrations.mjs'
import { readApp } from './app-reads.mjs'
import { accountPage, accountsUrl } from './composio.fixture.mjs'

// Fixed provider response fixtures, independent of the URL builders and UI.
const slackLink = 'https://studio.slack.com/archives/C01ABC3456/p1722345600123456'
const notionId = '5d878279-d138-45ef-9f44-8898d428361a'
const notionLink = 'https://www.notion.so/Studio/Launch-5d878279d13845ef9f448898d428361a'
const githubLink = 'https://github.com/Owner/site/pull/37'
const message = {
  type: 'message',
  ts: '1722345600.123456',
  text: 'Review &lt;Monday&gt; &amp; Tuesday',
  user: 'private-user',
  attachments: [{ text: 'private-attachment' }],
  blocks: [{ text: 'private-block' }],
}
const ticket = {
  number: 37,
  state: 'open',
  title: 'Update checkout',
  body: 'Ship on Thursday.',
  repository_url: 'https://api.github.com/repos/owner/site',
  pull_request: { diff_url: 'private-diff' },
  assignees: [{ login: 'private-login' }],
  comments_url: 'private-comments',
}
const page = {
  object: 'list',
  has_more: true,
  next_cursor: 'private-cursor',
  results: [
    {
      object: 'block',
      type: 'heading_2',
      heading_2: { rich_text: [{ type: 'text', plain_text: 'Launch' }] },
    },
    {
      object: 'block',
      type: 'paragraph',
      has_children: true,
      paragraph: {
        rich_text: [
          { type: 'text', plain_text: 'Meet ', href: 'private-link' },
          { type: 'text', plain_text: 'Friday', text: { content: 'private-field' } },
          { type: 'mention', plain_text: 'private-name' },
        ],
      },
    },
    {
      object: 'block',
      type: 'to_do',
      to_do: { checked: true, rich_text: [{ type: 'text', plain_text: 'Check venue' }] },
    },
    {
      object: 'block',
      type: 'paragraph',
      in_trash: true,
      paragraph: { rich_text: [{ type: 'text', plain_text: 'private-trash' }] },
    },
    { object: 'block', type: 'child_page', child_page: { title: 'private-child' } },
    { object: 'block', type: 'image', image: { file: { url: 'private-media' } } },
  ],
}

function adapter(slug, response, changes = {}) {
  const calls = []
  const service = createIntegrations({
    env: { COMPOSIO_API_KEY: 'fixture', RGOS_COMPOSIO_USER_ID: 'owner' },
    async fetch(url, init) {
      const base = 'https://backend.composio.dev/api/v3.1/tool_router/session'
      const input = init.body && JSON.parse(init.body)
      calls.push({ url, input })
      assert.equal(init.redirect, 'error')
      if (url.startsWith(accountsUrl)) return Response.json(accountPage(url, init, 'owner', slug, 'ca_only'))
      if (url === base && !input.proxy_execute.enable)
        return Response.json({ session_id: 'trs_apps', config: { user_id: 'owner' } })
      if (url === base + '/trs_apps/toolkits?toolkits=' + slug) {
        assert.equal(init.method, 'GET')
        return Response.json({
          items: [
            {
              slug,
              name: slug,
              connected_account: {
                id: 'ca_only',
                user_id: 'owner',
                status: 'ACTIVE',
                ...changes.account,
              },
            },
          ],
        })
      }
      assert.equal(init.method, 'POST')
      if (url === base) {
        assert.equal(input.user_id, 'owner')
        assert.equal(input.instant, false)
        assert.equal(input.workbench.enable, false)
        assert.equal(input.manage_connections.enable, false)
        assert.deepEqual(input.toolkits, { enable: [slug] })
        assert.deepEqual(input.connected_accounts, { [slug]: ['ca_only'] })
        return Response.json({
          session_id: 'trs_pinned',
          config: {
            user_id: 'owner',
            connected_accounts: { [slug]: ['ca_only'] },
            ...changes.config,
          },
        })
      }
      assert.equal(url, base + '/trs_pinned/proxy_execute')
      if (changes.redirect) return Response.redirect('https://private.invalid/', 302)
      return Response.json({ result_type: 'completed', status: 200, data: response, ...changes.result })
    },
  })
  return { calls, read: (query, extra) => service.action({ action: 'read', slug, query, ...extra }) }
}

test('each approved link becomes one account-pinned GET with fixed headers and no tracking parameters', async () => {
  for (const [slug, query, data, endpoint, parameters, text] of [
    [
      'slack',
      slackLink,
      { ok: true, messages: [message] },
      'https://slack.com/api/conversations.history?channel=C01ABC3456&latest=1722345600.123456&inclusive=true&limit=1',
      undefined,
      'Slack message\nReview <Monday> & Tuesday',
    ],
    [
      'notion',
      notionLink,
      page,
      'https://api.notion.com/v1/blocks/5d878279-d138-45ef-9f44-8898d428361a/children?page_size=50',
      [{ type: 'header', name: 'Notion-Version', value: '2026-12-01' }],
      'Notion page\nLaunch\nMeet Friday\n[x] Check venue',
    ],
    [
      'github',
      githubLink,
      ticket,
      'https://api.github.com/repos/Owner/site/issues/37',
      [
        { type: 'header', name: 'Accept', value: 'application/vnd.github+json' },
        { type: 'header', name: 'X-GitHub-Api-Version', value: '2026-03-10' },
      ],
      'Owner/site#37 · Update checkout\nPull request · open\nShip on Thursday.',
    ],
  ]) {
    const f = adapter(slug, data)
    const result = await f.read(query + '?tracking=private-info#private-fragment')
    assert.equal(f.calls.length, 5)
    assert.deepEqual(f.calls.at(-1).input, {
      toolkit_slug: slug,
      method: 'GET',
      endpoint,
      ...(parameters && { parameters }),
    })
    assert.equal(result.items.length, 1)
    assert.equal(result.items[0].text, text)
    assert.doesNotMatch(JSON.stringify(result), /private-|ca_only|trs_pinned/)
  }
})

test('reject untrusted URLs, thread replies, ambiguous links and arbitrary parameters before contacting Composio', async () => {
  for (const [slug, query, bad] of [
    [
      'slack',
      slackLink,
      [
        slackLink.replace('slack.com', 'slack.com.invalid'),
        slackLink.replace('studio', 'user@studio'),
        slackLink + '?thread_ts=1722345600.000001',
        slackLink + '?cid=C99999999',
        slackLink.slice(0, -1),
        slackLink.replace('/archives/', '/api/'),
      ],
    ],
    [
      'github',
      githubLink,
      [
        'Owner/..#4',
        'Owner/..%2frepo#37',
        'https://github.com@invalid.test/a/b/issues/4',
        'https://github.com/unrelated/../owner/site/issues/4',
        githubLink + '/files',
        githubLink.replace('pull', 'actions'),
      ],
    ],
    [
      'notion',
      notionLink,
      [
        notionLink.replace('notion.so', 'notion.so.invalid'),
        notionLink + '?p=' + notionId,
        'note-' + notionId,
        'https://www.notion.so?query=-' + notionId,
        notionId + '/children',
        notionLink.replace('https:', 'http:'),
      ],
    ],
  ]) {
    const f = adapter(slug, {})
    for (const invalid of ['', ...bad]) await assert.rejects(f.read(invalid), /Paste|Choose|conflicting/)
    for (const extra of [
      { parameters: [] },
      { method: 'POST' },
      { endpoint: 'https://invalid.test' },
      { user_id: 'another' },
    ])
      await assert.rejects(f.read(query, extra), /valid/)
    assert.equal(f.calls.length, 0)
  }
})

test('never return a nearby Slack message, a deleted record, thread reply or Slack error payload', async () => {
  for (const patch of [
    { ts: '1722345600.123455' },
    { hidden: true },
    { subtype: 'message_deleted' },
    { thread_ts: '1722345600.000001' },
  ])
    await assert.rejects(
      readApp('slack', slackLink, async () => ({ ok: true, messages: [{ ...message, ...patch }] })),
      /No matching/,
    )
  await assert.rejects(
    readApp('slack', slackLink, async () => ({ ok: false, error: 'private-value' })),
    (error) => error.expose && !error.message.includes('private-value'),
  )
  const empty = await readApp('slack', slackLink, async () => ({
    ok: true,
    messages: [{ ...message, text: '' }],
  }))
  assert.deepEqual(empty, [])
})

test('Notion returns supported top-level text in order and never follows children or pagination', async () => {
  const selected = {
    object: 'block',
    type: 'paragraph',
    paragraph: { rich_text: [{ type: 'text', plain_text: 'Visible' }] },
  }
  const results = [...Array(50).fill(selected), page.results[0]]
  for (const query of [notionId, notionId.replaceAll('-', ''), 'https://studio.notion.site/' + notionId]) {
    let calls = 0
    const [item] = await readApp('notion', query, async (endpoint) => {
      assert.match(endpoint, /\/5d878279-d138-45ef-9f44-8898d428361a\/children/)
      calls++
      return { ...page, results }
    })
    assert.equal(calls, 1)
    assert.equal(item.text, 'Notion page' + '\nVisible'.repeat(50))
  }
})

test('GitHub verifies issue and repository identity and flags truncation without splitting emoji', async () => {
  for (const patch of [{ number: 36 }, { repository_url: 'https://api.github.com/repos/other/site' }])
    await assert.rejects(
      readApp('github', githubLink, async () => ({ ...ticket, ...patch })),
      /different issue/,
    )
  const [item] = await readApp('github', 'owner/site#37', async () => ({
    ...ticket,
    pull_request: undefined,
    state: 'closed',
    body: '\\'.repeat(9999 - 'Issue · closed\n'.length) + '📬private-tail',
  }))
  assert.equal(item.truncated, true)
  assert.ok(item.text.isWellFormed())
  assert.match(item.text, /Issue · closed/)
  assert.doesNotMatch(item.text, /private-tail/)
})

test('incorrect account bindings and unavailable upstream reads fail safely with no follow-up requests', async () => {
  for (const changes of [
    { account: { user_id: 'other' } },
    { config: { user_id: 'other' } },
    { config: { connected_accounts: { github: ['ca_only', 'ca_other'] } } },
  ]) {
    const f = adapter('github', ticket, changes)
    await assert.rejects(f.read(githubLink), /Could not verify/)
    assert.equal(
      f.calls.some((c) => c.url.endsWith('proxy_execute')),
      false,
    )
  }
  for (const [slug, query, status, reason] of [
    ['notion', notionLink, 404, /share the page/],
    ['github', githubLink, 403, /access to this repository/],
    ['slack', slackLink, 429, /rate limiting/],
  ]) {
    const f = adapter(slug, { secret: 'private-value' }, { result: { status } })
    await assert.rejects(f.read(query), reason)
    assert.equal(f.calls.length, 5)
  }
})

const linearLink = 'https://linear.app/blue-sky/issue/ENG-42/update-copy'
const asanaLink = 'https://app.asana.com/1/321/project/456/task/12058909747493732'
const trelloLink = 'https://trello.com/c/nqPiDKmw/223-check-proof'
const workIssue = {
  identifier: 'ENG-42',
  title: 'Revise the checkout',
  url: 'https://linear.app/blue-sky/issue/ENG-42/new-title',
  state: { name: 'In review', id: 'private-state' },
  dueDate: '2027-02-02',
  description: 'Add a line about taxes.',
  comments: { nodes: [{ body: 'private-comment' }] },
}
const task = {
  gid: '12058909747493732',
  workspace: { gid: '321', name: 'private-workspace' },
  name: 'Invite reviewers',
  completed: false,
  due_on: '2027-02-04',
  due_at: '2027-02-04T08:00:00.000Z',
  notes: 'Send by midday.',
  assignee: { name: 'private-assignee' },
  html_notes: '<a>private-url</a>',
}
const card = {
  id: 'private-id',
  shortLink: 'nqPiDKmw',
  name: 'Check proof',
  desc: '@everyone\nRead the proof.',
  closed: false,
  due: null,
  dueComplete: false,
  attachments: [{ name: 'private-file' }],
  members: [{ name: 'private-person' }],
}
const tasks = [
  [
    'linear',
    linearLink,
    { data: { issue: workIssue } },
    {
      toolkit_slug: 'linear',
      method: 'POST',
      endpoint: 'https://api.linear.app/graphql',
      body: {
        query:
          'query RgosIssue($id: String!) { issue(id: $id) { identifier url title state { name } dueDate description } }',
        variables: { id: 'ENG-42' },
      },
      parameters: [{ type: 'header', name: 'Content-Type', value: 'application/json' }],
    },
    'ENG-42 · Revise the checkout\nIn review · Due 2027-02-02\nAdd a line about taxes.',
  ],
  [
    'asana',
    asanaLink,
    { data: task },
    {
      toolkit_slug: 'asana',
      method: 'GET',
      endpoint:
        'https://app.asana.com/api/1.0/tasks/12058909747493732?opt_fields=gid%2Cname%2Ccompleted%2Cdue_on%2Cdue_at%2Cnotes%2Cworkspace.gid',
    },
    'Invite reviewers\nIncomplete · Due 2027-02-04T08:00:00.000Z\nSend by midday.',
  ],
  [
    'trello',
    trelloLink,
    card,
    {
      toolkit_slug: 'trello',
      method: 'GET',
      endpoint:
        'https://api.trello.com/1/cards/nqPiDKmw?fields=shortLink%2Cname%2Cdesc%2Cclosed%2Cdue%2CdueComplete',
    },
    'Check proof\nOpen\n@everyone\nRead the proof.',
  ],
]

test('project links make one pinned read, with a fixed operation and only the item identifier forwarded', async () => {
  for (const [slug, url, data, proxy, text] of tasks) {
    const f = adapter(slug, data)
    const result = await f.read(
      url + '?focus=true&key=private-query&redirect=https://else.invalid#private-fragment',
    )
    assert.equal(f.calls.length, 5)
    assert.deepEqual(f.calls.at(-1).input, proxy)
    assert.equal(result.items.length, 1)
    assert.equal(result.items[0].text, text)
    assert.doesNotMatch(JSON.stringify(result), /private-|ca_only|trs_pinned/)
  }
})

test('task links accept alternate canonical forms and keep original status and dates', async () => {
  const completed = { data: { ...task, completed: true, due_at: null, notes: null } }
  for (const path of ['1/321/task/', '1/321/home/task/', '0/0/', '0/456/']) {
    const f = adapter('asana', completed)
    const { items } = await f.read('https://app.asana.com/' + path + task.gid)
    assert.equal(items[0].text, 'Invite reviewers\nCompleted · Due 2027-02-04')
  }
  const linear = adapter('linear', { data: { issue: { ...workIssue, dueDate: null, description: null } } })
  assert.equal(
    (await linear.read('https://linear.app/blue-sky/issue/eng-42')).items[0].text,
    'ENG-42 · Revise the checkout\nIn review',
  )
  assert.equal(linear.calls.at(-1).input.body.variables.id, 'ENG-42')
  const trello = adapter('trello', { ...card, closed: true, dueComplete: true, due: '2027-03-11T10:00:00Z' })
  assert.equal(
    (await trello.read('https://trello.com/c/nqPiDKmw')).items[0].detail,
    'Archived · Due 2027-03-11T10:00:00Z',
  )
})

test('malicious task identifiers, GraphQL, arbitrary parameters and non-item links never contact Composio', async () => {
  const invalid = {
    linear: [
      'ENG-42',
      'https://linear.app/blue-sky/issues/ENG-42,ENG-43',
      'https://linear.app/blue-sky/issue/ENG-42%22)%7Bviewer%7Bid%7D%7D',
      'https://linear.app/blue-sky/issue/ENG-42/slug/other',
      'https://linear.app/blue-sky/issue/ENG-42%2F..%2FENG-44',
      'https://linear.app/blue-sky/issue/xyz',
      'mutation { issueDelete(id:"x") }',
    ],
    asana: [
      'https://app.asana.com/1/321/project/456',
      'https://app.asana.com/1/321/task/456/comment/999',
      'https://app.asana.com/0/456/abc',
      'https://app.asana.com/1/321/task/0',
      'https://app.asana.com/1/321/task/99%2Fstories',
      'https://app.asana.com/1/321/task/90071992547409933210402309',
    ],
    trello: [
      'https://trello.com/b/nqPiDKmw',
      'https://trello.com/c/nqPiDKm',
      'https://trello.com/c/nqPiDKmw%2Factions',
      'https://trello.com/c/nqPiDKmw/123-name/attachments',
      'https://api.trello.com/1/cards/nqPiDKmw',
    ],
  }
  for (const [slug, url] of tasks) {
    const f = adapter(slug, {})
    for (const query of [
      ...invalid[slug],
      '',
      url.replace('https:', 'http:'),
      url.replace('://', '://x@'),
      url.replace('://', ':///'),
      url.replace(new URL(url).hostname, new URL(url).hostname + '.invalid'),
      url.replace(new URL(url).pathname, '/extra/../' + new URL(url).pathname.slice(1)),
      url.replace(new URL(url).pathname, '/extra/%2e%2e/' + new URL(url).pathname.slice(1)),
      url.replace(new URL(url).hostname, new URL(url).hostname + ':443'),
    ])
      await assert.rejects(f.read(query), /Paste/)
    for (const extra of [
      { method: 'POST' },
      { body: { query: 'mutation' } },
      { headers: {} },
      { endpoint: url },
      { account: 'ca_other' },
      { user_id: 'not-owner' },
      { variables: { id: 'ENG-88' } },
    ])
      await assert.rejects(f.read(url, extra), /valid/)
    assert.equal(f.calls.length, 0)
  }
})

test('project reads fail closed on partial GraphQL responses, different workspaces, tasks or cards', async () => {
  for (const data of [
    { errors: [{ message: 'private-detail' }], data: { issue: workIssue } },
    { data: { issue: null } },
    { data: { issue: { ...workIssue, identifier: 'ENG-43' } } },
    { data: { issue: { ...workIssue, url: 'https://linear.app/other/issue/ENG-42' } } },
    { data: { issue: { ...workIssue, url: 'https://linear.app/blue-sky/issue/ENG-43' } } },
    { data: { issue: { ...workIssue, url: 'https://linear.app.invalid/blue-sky/issue/ENG-42' } } },
  ])
    await assert.rejects(
      adapter('linear', data).read(linearLink),
      (e) => e.expose && /Linear/.test(e.message) && !e.message.includes('private-'),
    )
  for (const patch of [
    { gid: '12058909747493733' },
    { gid: Number(task.gid) },
    { workspace: null },
    { workspace: { gid: 'other' } },
  ])
    await assert.rejects(
      adapter('asana', { data: { ...task, ...patch } }).read(asanaLink),
      /verify this Asana/,
    )
  for (const patch of [{ shortLink: 'nqpidkmw' }, { shortLink: null }, { closed: 'false' }])
    await assert.rejects(adapter('trello', { ...card, ...patch }).read(trelloLink), /verify this Trello/)
})

test('task reads reject foreign owners, account changes, redirects, denials and partial proxy results', async () => {
  for (const [slug, url, data] of tasks) {
    for (const changes of [
      { account: { user_id: 'other' } },
      { account: { status: 'EXPIRED' } },
      { config: { user_id: 'other' } },
      { config: { connected_accounts: { [slug]: ['ca_changed'] } } },
      { config: { connected_accounts: { [slug]: ['ca_only', 'ca_other'] } } },
    ]) {
      const f = adapter(slug, data, changes)
      await assert.rejects(f.read(url), /Could not verify|Connect/)
      assert.equal(
        f.calls.some((c) => c.url.endsWith('proxy_execute')),
        false,
      )
    }
    for (const changes of [
      { redirect: true },
      { result: { status: 302, headers: { Location: 'https://private.invalid/' } } },
      { result: { status: 403 } },
      { result: { status: 404 } },
      { result: { status: 429 } },
      { result: { result_type: 'pending' } },
      { result: { error: 'private-detail' } },
    ]) {
      const f = adapter(slug, data, changes)
      await assert.rejects(f.read(url), (e) => e.expose && !e.message.includes('private'))
      assert.equal(f.calls.length, 5)
    }
  }
})
