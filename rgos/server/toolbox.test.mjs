import assert from 'node:assert/strict'
import test from 'node:test'
import { createPostiz } from './postiz.mjs'
import { createToolbox } from './toolbox.mjs'
import { label as stepLabel } from './agent-bridge.mjs'

const secret = 'sk-TOPSECRET1234567890'
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/

const heard = {
  ok: true,
  duration: 12.5,
  language: 'en',
  text: 'send that fucking invoice, key is ' + secret,
  text_path: '/workspace/a.m4a.transcript.txt',
  timed_path: '/workspace/a.m4a.timestamps.txt',
  next_seconds: 5400,
}

const admin = {
  status: 'Checked on the team',
  routines: 'Read 1 routine',
  routineSwitch: 'Switched on the routine Brief of Rachel',
  routineSave: 'Set up the routine Brief of Rachel',
  botCreate: 'Created the bot Nia',
  botUpdate: 'Changed the bot Rachel',
  botDelete: 'Deleted the bot Rachel',
}

function fakes(over = {}) {
  const calls = []
  const rec = (name, reply) => (...args) => {
    calls.push([name, ...args])
    return typeof reply === 'function' ? reply(...args) : reply
  }
  const deps = {
    computer: {
      run: rec('run', async (input) => ({
        code: 0,
        signal: null,
        stdout: input.command.includes('rgos-transcribe') ? JSON.stringify(heard) : secret,
        stderr: '',
        ms: 5,
      })),
      read: rec('read', async () => ({ path: 'a.md', text: secret, lines: 1, truncated: false })),
      write: rec('write', async () => ({ path: 'a.md', bytes: 3 })),
      list: rec('list', async () => ({ entries: [], truncated: false })),
      search: rec('search', async () => ({ matches: [], truncated: false })),
    },
    library: { find: rec('find', [{ source: 'guide', body: secret }]) },
    memory: {
      older: rec('older', [{ id: 'm1', text: 'earlier' }]),
      canRecall: rec('canRecall', () => () => true),
    },
    team: {
      roster: rec('roster', [
        { id: 'b1', name: 'Eva', roleTitle: 'Assistant' },
        { id: 'b2', name: 'Rachel', roleTitle: 'Sales' },
      ]),
      ask: rec('ask', async () => 'Done: ' + secret),
    },
    work: {
      status: () => ({ scope: 's1' }),
      action: rec('work', async (data) =>
        data.action === 'list'
          ? { member: {}, tasks: [{ id: 't1' }], truncated: false }
          : { member: {}, task: { id: 't1', title: 'Ship it' } },
      ),
    },
    integrations: {
      configured: true,
      action: rec('app', async (input) => ({
        items: [{ slug: 'gmail', text: input.action }],
        ...(input.action === 'execute' && { successful: true, data: {} }),
      })),
      mailbox: rec('mailbox', async () => ({
        address: 'me@example.com',
        save: rec('save', async (raw, authorize) => authorize()),
      })),
    },
    postiz: {
      connected: () => true,
      overview: rec('overview', async () => ({ channels: [], posts: [{ id: 'p1' }] })),
      plan: rec('plan', (items) => items.map((item) => ({ ...item, account: 'acme', service: 'x' }))),
      run: rec('postrun', async () => ({ state: 'done' })),
    },
    vault: { names: rec('names', [{ variable: 'STRIPE_KEY', label: 'Stripe', gated: true }]) },
    routines: {
      list: rec('routines', [{ id: 'r1' }]),
      create: rec('create', async () => ({ id: 'r2' })),
      pause: rec('pause', async () => undefined),
    },
    browse: rec('browse', async () => JSON.stringify({ url: 'https://example.com/', excerpt: 'hi' })),
    approvals: { request: rec('approval', async () => ({ id: 'a1' })) },
    admin: Object.fromEntries(
      Object.entries(admin).map(([name, summary]) => [name, rec('admin.' + name, async () => ({ ok: true, content: {}, summary }))]),
    ),
    attachments: { open: rec('open', { path: '/x', name: 'x.png', type: 'image/png' }) },
    ...over,
  }
  return { deps, calls, of: (name) => calls.filter((c) => c[0] === name).map((c) => c.slice(1)) }
}

const context = (over = {}) => ({
  job: { id: 'j', runId: 'r', threadId: 't', botId: 'b1', task: 'go', scope: { order: ['claude'] } },
  bot: { id: 'b1', name: 'Eva' },
  thread: { id: 't', group: false },
  signal: new AbortController().signal,
  reader: { valid: () => true },
  files: [],
  autonomy: { approvals: false },
  approved: new Set(),
  web: false,
  ...over,
})

function setup(over, ctxOver) {
  const fake = fakes(over)
  const box = createToolbox(fake.deps)
  const ctx = context(ctxOver)
  return { ...fake, box, ctx, call: (name, args) => box.call(ctx, name, args) }
}

const post = { action: 'schedule', channel: 'c1', at: '2027-01-01T10:00:00Z', text: 'Hello ' + secret }

const happy = [
  ['computer_run', { command: 'echo ' + secret, cwd: '/workspace/agents/eva' }, 'Ran a script in agents/eva', 'act'],
  ['file_read', { path: 'a.md' }, 'Read a.md', 'read'],
  ['file_write', { path: 'a.md', content: secret }, 'Wrote a.md', 'act'],
  ['file_list', {}, 'Listed the workspace', 'read'],
  ['file_search', { query: 'voice' }, 'Searched files for “voice”', 'read'],
  ['transcribe', { path: 'calls/a.m4a' }, 'Listened to a.m4a', 'read'],
  ['knowledge_search', { query: 'voice guide' }, 'Searched the knowledge base for “voice guide”', 'read'],
  ['chat_search', { query: 'budget' }, 'Searched earlier chat for “budget”', 'read'],
  ['team_list', {}, 'Looked up 2 teammates', 'read'],
  ['team_status', {}, admin.status, 'read'],
  ['team_routines', {}, admin.routines, 'read'],
  ['routine_switch', { id: 'r1', on: true }, admin.routineSwitch, 'act'],
  ['routine_save', { teammate: 'Rachel', title: 'Brief', prompt: secret, cron: '0 8 * * 1' }, admin.routineSave, 'act'],
  ['bot_create', { name: 'Nia' }, admin.botCreate, 'act'],
  ['bot_update', { teammate: 'Rachel', instructions: secret }, admin.botUpdate, 'act'],
  ['bot_delete', { teammate: 'Rachel' }, admin.botDelete, 'act'],
  ['ask_teammate', { teammate: 'rachel', request: secret }, 'Asked Rachel', 'act'],
  ['tasks_list', {}, 'Read 1 team task', 'read'],
  ['task_create', { project: 'P', title: 'Ship it' }, 'Claimed the task “Ship it”', 'act'],
  ['task_update', { task_id: 't1', revision: 1, stage: 'review' }, 'Moved the task “Ship it” to review', 'act'],
  ['apps_list', {}, 'Checked connected apps: 1 found', 'read'],
  ['app_read', { app: 'gmail', query: 'invoice' }, 'Read gmail for “invoice”', 'read'],
  ['app_actions', { app: 'gmail', search: 'send' }, 'Looked up actions in gmail', 'read'],
  ['app_act', { app: 'gmail', action: 'GMAIL_SEND_EMAIL', input: { body: secret } }, 'Ran GMAIL_SEND_EMAIL in gmail', 'act'],
  ['postiz_overview', {}, 'Checked Postiz: 1 post', 'read'],
  ['postiz_post', { items: [post, post, post] }, 'Scheduled 3 posts in Postiz', 'act'],
  ['gmail_draft', { subject: 'Hi', body: secret }, 'Saved a Gmail draft “Hi”', 'act'],
  ['secrets_list', {}, 'Checked Vault key names: 1', 'read'],
  ['routines_list', {}, 'Read 1 routine', 'read'],
  ['routine_create', { title: 'Brief', prompt: secret, cron: '0 8 * * 1' }, 'Created the routine “Brief”', 'act'],
  ['routine_pause', { id: 'r1', paused: true }, 'Paused a routine', 'act'],
  ['web_read', { url: 'https://example.com/a' }, 'Read a page on example.com', 'read'],
  ['request_approval', { summary: 'Buy a domain', details: secret }, 'Asked the owner to approve: Buy a domain', 'act'],
]

test('app_actions looks in the app’s other connection, then at all its actions, before it comes back empty', async () => {
  const seen = []
  const tools = { discordbot: [{ action: 'DISCORDBOT_CREATE_MESSAGE' }], notion: [{ action: 'NOTION_ADD_ROW' }] }
  const { call } = setup({
    integrations: {
      configured: true,
      async action(input) {
        seen.push(input)
        if (input.action === 'list') return { items: [{ slug: 'discord' }, { slug: 'discordbot' }, { slug: 'notion' }] }
        if (input.slug === 'notion') return { items: input.search ? [] : tools.notion }
        return { items: tools[input.slug] ?? [] }
      },
    },
  })
  const twin = await call('app_actions', { app: 'discord', search: 'message' })
  assert.match(twin.content, /DISCORDBOT_CREATE_MESSAGE/)
  assert.match(twin.content, /use app \\?"discordbot\\?" in app_act/)
  assert.equal(twin.summary, 'Looked up actions in discordbot')
  const all = await call('app_actions', { app: 'notion', search: 'send fax' })
  assert.match(all.content, /NOTION_ADD_ROW/)
  assert.match(all.content, /Nothing in notion matches/)
  // Found at once: no second look.
  seen.length = 0
  await call('app_actions', { app: 'discordbot', search: 'message' })
  assert.equal(seen.length, 1)
})

test('lists every tool with a closed schema', () => {
  const { box, ctx } = setup()
  const listed = box.list(ctx)
  assert.deepEqual(listed.map((t) => t.name).sort(), happy.map((row) => row[0]).sort())
  for (const tool of listed) {
    assert.equal(tool.inputSchema.type, 'object')
    assert.equal(tool.inputSchema.additionalProperties, false)
    assert.ok(tool.description.length > 20)
  }
})

test('every tool works and gives a short summary without secrets', async () => {
  for (const [name, args, summary, kind] of happy) {
    const { call } = setup()
    const result = await call(name, args)
    assert.equal(result.ok, true, name + ': ' + result.content)
    assert.equal(result.summary, summary)
    assert.equal(result.kind, kind)
    assert.equal(typeof result.content, 'string')
    assert.ok(!result.summary.includes(secret))
  }
})

test('passes the right inputs to each dependency', async () => {
  const { call, of, ctx } = setup()
  await call('computer_run', { command: 'ls', timeout_seconds: 7, keys: ['A'] })
  const [input, options] = of('run')[0]
  assert.equal(input.timeoutMs, 7000)
  assert.deepEqual(input.keys, ['A'])
  assert.equal(options.signal, ctx.signal)
  assert.equal(options.approved, ctx.approved)
  await call('computer_run', { command: 'ls' })
  assert.equal(of('run')[1][0].timeoutMs, 600000)

  await call('chat_search', { query: 'q' })
  assert.equal(of('older')[0][0].task, 'q')
  await call('knowledge_search', { query: 'q' })
  assert.deepEqual(of('find')[0], ['b1', ['claude'], 'q'])

  await call('task_create', { project: 'P', title: 'T' })
  assert.equal(of('work')[0][0].scope, 's1')
  assert.equal(of('work')[0][0].action, 'claim')
  assert.match(of('work')[0][0].requestId, uuid)
  await call('task_update', { task_id: 't1', revision: 2, stage: 'done', evidence: 'link' })
  assert.equal(of('work')[1][0].taskId, 't1')
  assert.match(of('work')[1][0].requestId, uuid)

  await call('apps_list', { search: 'g' })
  assert.deepEqual(of('app')[0], [{ action: 'list', connected: true, search: 'g' }, ctx.reader])
  await call('app_read', { app: 'slack' })
  assert.deepEqual(of('app')[1][0], { action: 'read', slug: 'slack', query: undefined })

  await call('web_read', { url: 'https://example.com', follow: 'Docs' })
  assert.deepEqual(of('browse')[0], ['/browse https://example.com\nfollow: Docs', ctx.signal])
})

test('lets the bot open one meeting from a list itself', async () => {
  const seen = []
  const { call } = setup({
    integrations: {
      async action(input) {
        seen.push(input)
        return input.selection ? { text: 'Notes' } : { meetings: [{ title: 'Standup', selection: 's1' }] }
      },
    },
  })
  const list = await call('app_read', { app: 'fathom' })
  assert.match(list.content, /"selection":"s1".*Call app_read again/)
  assert.equal(seen[0].selection, undefined)
  const notes = await call('app_read', { app: 'fathom', selection: 's1' })
  assert.match(notes.content, /Notes/)
  assert.equal(seen[1].selection, 's1')
})

test('rejects bad arguments before calling anything', async () => {
  const { call, calls } = setup()
  const bad = [
    ['file_read', {}, /missing field path/],
    ['file_read', { path: 5 }, /path must be a string/],
    ['file_read', { path: 'a', extra: 1 }, /unknown field extra/],
    ['file_read', { path: 'a'.repeat(1001) }, /too long/],
    ['file_read', { path: '' }, /must not be empty/],
    ['file_read', [], /must be an object/],
    ['file_read', { path: 'a', limit: 2001 }, /from 1 to 2000/],
    ['file_write', { path: 'a', content: 'x'.repeat(1000001) }, /too long/],
    ['computer_run', { command: 'x'.repeat(20001) }, /too long/],
    ['computer_run', { command: 'ls', timeout_seconds: 2401 }, /from 1 to 2400/],
    ['computer_run', { command: 'ls', keys: [1] }, /keys\[0\] must be a string/],
    ['knowledge_search', { query: 'q'.repeat(501) }, /too long/],
    ['ask_teammate', { teammate: 'Rachel', request: 'r'.repeat(8001) }, /too long/],
    ['request_approval', { summary: 's'.repeat(301), details: 'd' }, /too long/],
    ['request_approval', { summary: 's', details: 'd'.repeat(4001) }, /too long/],
    ['task_update', { task_id: 't', revision: 1, stage: 'nope' }, /one of/],
    ['postiz_post', { items: [] }, /must not be empty/],
    ['postiz_post', { items: [{ action: 'now', nope: 1 }] }, /unknown field items\[0\]\.nope/],
    ['gmail_draft', { subject: 's'.repeat(181), body: 'b' }, /too long/],
    ['gmail_draft', { subject: 's', body: 'b'.repeat(12001) }, /too long/],
    ['gmail_draft', { to: 'a@b.com, c@d.com', subject: 's', body: 'b' }, /one email address/],
    ['gmail_draft', { subject: 'a\nBcc: x@y.com', body: 'b' }, /one line/],
    ['routine_create', { title: 't', prompt: 'p' }, /exactly one/],
    ['routine_create', { title: 't', prompt: 'p', cron: '* * * * *', every_minutes: 20 }, /exactly one/],
    ['routine_create', { title: 't', prompt: 'p', date: '2027-01-01' }, /both date and time/],
    ['routine_create', { title: 't', prompt: 'p', cron: '* * *' }, /5 fields/],
    ['routine_create', { title: 't', prompt: 'p', every_minutes: 5 }, /from 15 to 1440/],
  ]
  for (const [name, args, message] of bad) {
    const result = await call(name, args)
    assert.equal(result.ok, false, name)
    assert.match(result.content, message)
    assert.ok(result.summary.length <= 140)
  }
  assert.deepEqual(calls, [])
})

test('normalizes each kind of routine', async () => {
  const { call, of } = setup()
  await call('routine_create', { title: ' t ', prompt: 'p', cron: ' 0  8 * * 1 ' })
  await call('routine_create', { title: 't', prompt: 'p', every_minutes: 30, paused: true })
  await call('routine_create', { title: 't', prompt: 'p', date: '2027-01-02', time: '09:00', timezone: 'UTC' })
  const [cron, interval, once] = of('create').map((c) => c[1])
  assert.deepEqual(cron, { title: 't', prompt: 'p', frequency: 'cron', cron: '0 8 * * 1', paused: false })
  assert.deepEqual(interval, { title: 't', prompt: 'p', frequency: 'interval', everyMinutes: 30, paused: true })
  assert.deepEqual(once, {
    title: 't',
    prompt: 'p',
    frequency: 'once',
    date: '2027-01-02',
    time: '09:00',
    timezone: 'UTC',
    paused: false,
  })
})

test('hides tools whose dependency is missing and refuses them', async () => {
  const box = createToolbox({})
  assert.deepEqual(box.list(context()), [])
  for (const [name, args] of happy) {
    const result = await box.call(context(), name, args)
    assert.equal(result.ok, false, name)
    assert.match(result.content, /not available/)
  }
})

test('hides and refuses private tools for helpers and group chats', async () => {
  const { box, calls } = setup()
  const names = (over) => box.list(context(over)).map((t) => t.name)
  const group = { thread: { group: true } }
  const helper = { job: { parent: 'p' } }
  for (const [over, hidden] of [
    [group, ['knowledge_search', 'routine_pause']],
    [helper, ['routines_list', 'routine_create', 'routine_pause', 'ask_teammate', 'request_approval']],
  ]) {
    for (const name of hidden) {
      assert.ok(!names(over).includes(name), name)
      const [, args] = happy.find(([tool]) => tool === name)
      assert.match((await box.call(context(over), name, args)).content, /not available/)
    }
  }
  assert.match((await box.review(context(helper), 'routine_create', {})).problem, /not available/)
  assert.ok(names(group).includes('chat_search'))
  for (const name of ['routines_list', 'routine_create']) assert.ok(names(group).includes(name), name)
  for (const name of ['knowledge_search', 'chat_search']) assert.ok(names(helper).includes(name), name)
  assert.ok(!names({ web: true }).includes('web_read'))
  assert.deepEqual(calls, [])
})

test('chat search adds each returned message once to both source lists when present', async () => {
  const { call, ctx, deps } = setup()
  ctx.job.evidence = ['m1']
  ctx.job.sources = { earlier: ['m0'] }
  deps.memory.older = async () => [{ id: 'm1' }, { id: 'm2' }, { id: 'm2' }]
  for (let i = 0; i < 2; i++) assert.ok((await call('chat_search', { query: 'cost' })).ok)
  assert.deepEqual(ctx.job.evidence, ['m1', 'm2'])
  assert.deepEqual(ctx.job.sources.earlier, ['m0', 'm1', 'm2'])
  delete ctx.job.evidence
  deps.memory.older = async () => [{ id: 'm3' }]
  assert.ok((await call('chat_search', { query: 'cost' })).ok)
  assert.deepEqual(ctx.job.sources.earlier, ['m0', 'm1', 'm2', 'm3'])
})

test('reports an unknown tool', async () => {
  const result = await setup().call('rm_everything', {})
  assert.equal(result.ok, false)
  assert.equal(result.kind, 'read')
})

test('reports a non-zero exit as a result to read', async () => {
  const { call } = setup({
    computer: {
      run: async () => ({ code: 2, stdout: 'o'.repeat(80000), stderr: 'boom', truncated: true, timedOut: true }),
    },
  })
  const result = await call('computer_run', { command: 'x' })
  assert.equal(result.ok, true)
  assert.match(result.content, /^exit code: 2\n.*stopped after 600.*\n.*too long/)
  assert.ok(result.content.endsWith('stderr:\nboom'))
  assert.ok(result.content.length <= 60000)
})

test('sends gated keys to request_approval', async () => {
  const { call } = setup({
    computer: {
      run: async () => {
        throw Object.assign(Error('These keys need approval.'), { needsApproval: ['STRIPE_KEY'] })
      },
    },
  })
  const result = await call('computer_run', { command: 'pay ' + secret, keys: ['STRIPE_KEY'] })
  assert.equal(result.ok, false)
  assert.match(result.content, /request_approval with keys \["STRIPE_KEY"\].*money.*stop/)
  assert.equal(result.summary, 'Needs approval to use STRIPE_KEY')
})

test('runs posts in order, reports failures and never retries', async () => {
  const states = [{ state: 'done' }, { state: 'failed', note: 'No.' }, { state: 'unknown' }]
  const sent = []
  const { call, of } = setup({
    postiz: {
      overview: async () => ({ channels: [], posts: [] }),
      plan: (items) => items,
      run: async (item, open) => {
        sent.push(item.text)
        open('f1')
        return states[sent.length - 1]
      },
    },
  })
  const result = await call('postiz_post', { items: ['a', 'b', 'c'].map((text) => ({ ...post, text })) })
  assert.deepEqual(sent, ['a', 'b', 'c'])
  assert.equal(result.ok, false)
  assert.equal(result.summary, 'Postiz: 1 done, 1 failed, 1 unconfirmed')
  assert.deepEqual(JSON.parse(result.content).results.map((r) => r.state), ['done', 'failed', 'unknown'])
  assert.match(result.content, /Do not send/)
  assert.equal(of('open').length, 3)
})

test('stops posting once the owner presses Stop', async () => {
  const stop = new AbortController()
  let sent = 0
  const { call } = setup(
    {
      postiz: {
        overview: async () => ({}),
        plan: (items) => items,
        run: async () => {
          sent++
          stop.abort()
          return { state: 'done' }
        },
      },
    },
    { signal: stop.signal },
  )
  const result = await call('postiz_post', { items: [post, post] })
  assert.equal(sent, 1)
  assert.equal(result.summary, 'Postiz: 1 done, 1 not sent')
})

test('the caller decides when to hold a Postiz action', async () => {
  const { box, ctx, call, of } = setup({ approvals: undefined }, { autonomy: { approvals: true } })
  assert.ok(box.list(ctx).some((t) => t.name === 'postiz_post'))
  const request = await box.review(ctx, 'postiz_post', { items: [post] })
  assert.equal(request.summary, 'Approve 1 Postiz change')
  assert.match(request.details, /schedule on acme/)
  assert.ok(request.details.includes(post.text))
  assert.deepEqual(request.keys, [])
  assert.equal(of('postrun').length, 0)
  const result = await call('postiz_post', { items: [post] })
  assert.equal(result.ok, true)
  assert.equal(of('postrun').length, 1)
  assert.equal(of('postrun')[0][2], ctx.signal)
  assert.ok(!result.summary.includes(secret))
})

test('review checks arguments and shows complete commands and routines without running them', async () => {
  const { box, ctx, calls, call } = setup()
  const review = (name, args) => box.review(ctx, name, args)
  for (const [name, args] of [
    ['computer_run', { command: 'ls', timeout_seconds: 0 }],
    ['postiz_post', { items: [post, { action: 'bogus' }] }],
    ['routine_create', { title: 'Hi', prompt: 'Go', cron: '0 8 * * *', every_minutes: 30 }],
  ]) assert.deepEqual(await review(name, args), { problem: (await call(name, args)).content })
  assert.deepEqual(await review('file_read', {}), { problem: 'This tool does not need approval.' })
  const command = 'echo hello\n' + 'a'.repeat(500) + '\necho done'
  const keys = ['FIRST_KEY', 'SECOND_KEY']
  const run = await review('computer_run', { command, keys, cwd: 'agents/eva', timeout_seconds: 33 })
  assert.deepEqual(run.keys, keys)
  for (const part of [command, '/workspace/agents/eva', '33 seconds', ...keys]) assert.ok(run.details.includes(part))
  const plain = await review('computer_run', { command })
  assert.deepEqual(plain.keys, [])
  assert.match(plain.details, /\/workspace\n.*600 seconds/)
  const base = { title: 'Brief', prompt: 'Read the notes.\n' + 'p'.repeat(500) }
  for (const [args, parts] of [
    [{ cron: '0 8 * * 1', timezone: 'UTC' }, ['Mondays at 8:00 AM', '0 8 * * 1', 'UTC']],
    [{ cron: '0 9 29 2 *' }, ['Every Feb 29 at 09:00', '0 9 29 2 *']],
    [{ every_minutes: 30, paused: true }, ['Every 30 minutes', 'paused: yes']],
    [{ date: '2028-01-01', time: '09:00' }, ['Once on 2028-01-01 at 09:00', 'America/Los_Angeles']],
  ]) {
    const result = await review('routine_create', { ...base, ...args })
    assert.deepEqual(result.keys, [])
    for (const part of [base.title, base.prompt, ...parts]) assert.ok(result.details.includes(part), part)
    assert.ok(result.summary.length <= 300 && !result.summary.includes('\n'))
  }
  assert.deepEqual(calls, [])
})

test('review refuses to cut any action short', async () => {
  const { box, ctx, of } = setup()
  const long = 'x'.repeat(4000)
  const single = await box.review(ctx, 'computer_run', { command: 'x' })
  const fits = long.slice(single.details.length - 1)
  const exact = await box.review(ctx, 'computer_run', { command: fits })
  assert.equal(exact.details.length, 4000)
  assert.ok(exact.details.endsWith(fits))
  for (const [name, args] of [
    ['computer_run', { command: fits + 'x' }],
    ['routine_create', { title: 'Brief', prompt: long, every_minutes: 60 }],
    ['postiz_post', { items: [{ ...post, text: long }] }],
  ])
    assert.deepEqual(await box.review(ctx, name, args), {
      problem: 'This is too long to show the owner in full for approval. Split it into smaller steps.',
    })
  assert.equal(of('postrun').length, 0)
  assert.equal(of('approval').length, 0)
})

test('Postiz review shows all planned items and refuses a rejected plan', async () => {
  const postiz = {
    overview: async () => ({
      channels: [{ id: 'c1', service: 'instagram' }],
      posts: [{ id: 'p2', channel: 'c1', at: post.at, text: 'Old caption' }],
    }),
    plan: createPostiz({ now: () => Date.parse(post.at) }).plan,
  }
  const { box, ctx, calls } = setup({ postiz }, { files: [{ id: 'f', name: 'clip.mp4' }] })
  const review = (items) => box.review(ctx, 'postiz_post', { items })
  assert.match((await review([post])).problem, /Instagram/)
  const mediaUrls = ['https://example.com/a.jpg', 'https://example.com/b.jpg']
  const result = await review([{ ...post, files: [1], mediaUrls }, { action: 'delete', post: 'p2' }])
  for (const part of ['schedule', 'c1', 'instagram', post.at, post.text, 'clip.mp4', ...mediaUrls, 'delete', 'p2', 'Old caption'])
    assert.ok(result.details.includes(part), part)
  assert.deepEqual(calls, [])
})

test('works with the real Postiz planner, including a rejected plan', async () => {
  const real = createPostiz({ vault: undefined })
  const run = []
  const postiz = {
    overview: async () => ({ channels: [{ id: 'c1', name: 'acme', service: 'instagram' }], posts: [] }),
    plan: real.plan,
    run: async (item) => (run.push(item), { state: 'done' }),
  }
  const { call } = setup({ postiz }, { files: [{ id: 'f1', name: 'x.png', type: 'image/png' }] })
  const rejected = await call('postiz_post', { items: [{ action: 'now', channel: 'c1', text: 'no image' }] })
  assert.equal(rejected.ok, false)
  assert.match(rejected.content, /Instagram posts have an image or video/)
  assert.equal(run.length, 0)
  const sent = await call('postiz_post', { items: [{ action: 'now', channel: 'c1', text: 'hi', files: [1] }] })
  assert.equal(sent.ok, true)
  assert.equal(sent.summary, 'Posted 1 post in Postiz')
  assert.equal(run[0].files[0].id, 'f1')
})

test('a bot picks one of several accounts itself', async () => {
  const seen = []
  const choices = [
    { handle: 'a'.repeat(32), label: 'Profile 1' },
    { handle: 'b'.repeat(32), label: 'Profile 2' },
  ]
  let drafted
  const { call } = setup({
    integrations: {
      async action(input) {
        seen.push(input)
        return input.connection ? { items: [{ title: 'Invoice' }] } : { choices }
      },
      async mailbox(handle) {
        if (!handle) return { choices }
        if (handle === choices[1].handle) throw Error('No access')
        return { address: 'me@example.com', save: async () => (drafted = handle) && true }
      },
    },
  })
  const list = await call('app_read', { app: 'gmail', query: 'invoice' })
  assert.equal(list.ok, true)
  assert.match(list.content, /"account":"a{32}","label":"Profile 1","address":"me@example\.com"/)
  assert.match(list.content, /"account":"b{32}","label":"Profile 2"\}/)
  assert.match(list.content, /Call app_read again with the account you need/)
  assert.equal(seen[0].connection, undefined)
  assert.match((await call('app_read', { app: 'gmail', query: 'invoice', account: choices[0].handle })).content, /Invoice/)
  assert.equal(seen[1].connection, choices[0].handle)
  const unsure = await call('gmail_draft', { subject: 's', body: 'b' })
  assert.match(unsure.content, /Nothing was saved\. .* ask the owner\. Never save it in more than one/)
  assert.equal(drafted, undefined)
  assert.equal((await call('gmail_draft', { subject: 's', body: 'b', account: choices[0].handle })).ok, true)
  assert.equal(drafted, choices[0].handle)
})

test('builds a draft message and never claims an unconfirmed one', async () => {
  let raw
  const mailbox = (save) => ({ mailbox: async () => ({ address: 'me@example.com', save }) })
  const good = setup({
    integrations: mailbox(async (value, authorize) => ((raw = value), authorize())),
  })
  await good.call('gmail_draft', { to: 'a@example.com', subject: 'Héllo', body: 'one\ntwo' })
  const message = Buffer.from(raw, 'base64url').toString()
  assert.match(message, /^To: a@example\.com\r\nSubject: =\?UTF-8\?B\?/)
  assert.ok(message.endsWith(Buffer.from('one\r\ntwo').toString('base64')))

  const unsure = setup({
    integrations: mailbox(async (value, authorize) => {
      authorize()
      throw Error()
    }),
  })
  const result = await unsure.call('gmail_draft', { subject: 's', body: 'b' })
  assert.equal(result.ok, false)
  assert.match(result.content, /Check Gmail Drafts/)
})

test('resolves teammates and refuses itself', async () => {
  const { call, of } = setup()
  await call('ask_teammate', { teammate: 'b2', request: 'x' })
  await call('ask_teammate', { teammate: 'RACHEL', request: 'x' })
  assert.deepEqual(of('ask').map((c) => c[1]), ['b2', 'b2'])
  const unknown = await call('ask_teammate', { teammate: 'Bob', request: 'x' })
  assert.match(unknown.content, /Eva, Rachel/)
  const self = await call('ask_teammate', { teammate: 'eva', request: 'x' })
  assert.equal(self.ok, false)
  assert.equal(of('ask').length, 2)
})

test('cuts long content and long summaries', async () => {
  const { call } = setup({ team: { roster: () => [{ id: 'b2', name: 'R' }], ask: async () => 'y'.repeat(70000) } })
  const long = await call('ask_teammate', { teammate: 'R', request: 'x' })
  assert.ok(long.content.length <= 60000)
  assert.match(long.content, /Cut here: \d+ more characters/)
  const path = await setup().call('computer_run', { command: 'x', cwd: 'f'.repeat(900) })
  assert.ok(path.summary.length <= 140)
  const hidden = await setup().call('file_search', { query: 'password is hunter2' })
  assert.ok(!hidden.summary.includes('hunter2'))
})

test('shows only sentences meant for people', async () => {
  const failing = (error) => setup({ computer: { read: async () => Promise.reject(error) } })
  const read = async (error) => (await failing(error).call('file_read', { path: 'a' })).content
  assert.equal(await read(Error('No such file.')), 'No such file.')
  assert.equal(await read(Object.assign(Error('Vault is locked.'), { vaultError: true })), 'Vault is locked.')
  const generic = 'That did not work. Try again or use another way.'
  assert.equal(await read(new TypeError('x is undefined')), generic)
  assert.equal(await read(Object.assign(Error('connect /run/x.sock'), { code: 'ECONNREFUSED' })), generic)
  assert.equal(await read(Error()), generic)
})

test('rethrows after Stop and reads a failed page as a failure', async () => {
  const stop = new AbortController()
  const { call } = setup(
    {
      computer: {
        read: async () => {
          stop.abort()
          throw Error('stopped')
        },
      },
    },
    { signal: stop.signal },
  )
  await assert.rejects(call('file_read', { path: 'a' }), /stopped/)
  await assert.rejects(call('team_list', {}), { name: 'AbortError' })

  const page = setup({ browse: async () => 'No page was read. Say so.' })
  const result = await page.call('web_read', { url: 'https://example.com' })
  assert.equal(result.ok, false)
  assert.equal(result.summary, 'Could not read example.com')
})

test('chat read finds a group by title and passes the page on', async () => {
  const asked = []
  const chats = {
    groups: () => [{ id: 'g1', title: 'Launch Room' }],
    read: async (ctx, botId, options) => (asked.push([botId, options]), [{ at: 'x #1', from: 'Owner', text: 'hi' }]),
  }
  const { call } = setup({ chats })
  const found = await call('chat_read', { chat: ' launch room ', before: 'x #9', limit: 100 })
  assert.equal(found.summary, 'Read 1 message in the group chat “Launch Room”')
  assert.deepEqual(asked, [['b1', { limit: 100, contains: undefined, before: 'x #9', group: 'g1' }]])
  assert.match((await call('chat_read', { chat: 'Lunch' })).content, /Use one of: Launch Room/)
  assert.match((await call('chat_read', { limit: 101 })).content, /from 1 to 100/)
})

test('the team tools are closed to a helper, and routine_save checks the schedule', async () => {
  const { box, of, call } = setup()
  const helper = box.list(context({ job: { id: 'j', parent: 'p' } })).map((t) => t.name)
  for (const name of ['team_status', 'team_routines', 'routine_switch', 'routine_save', 'bot_create', 'bot_update', 'bot_delete'])
    assert(!helper.includes(name), name)
  const wrong = await call('routine_save', { teammate: 'Rachel', title: 'A', prompt: 'B' })
  assert.equal(wrong.ok, false)
  assert.match(wrong.content, /exactly one of cron/)
  await call('routine_save', { teammate: 'Rachel', title: ' A ', prompt: 'B', every_minutes: 30 })
  assert.deepEqual(of('admin.routineSave').map(([, input]) => input), [
    { id: undefined, teammate: 'Rachel', title: 'A', prompt: 'B', frequency: 'interval', everyMinutes: 30 },
  ])
})

test('transcribe hides a saved key, passes its inputs on and is offered like computer_run', async () => {
  const { call, of, box, ctx } = setup({ vault: { values: () => [{ variable: 'API_KEY', value: secret }] } })
  const result = await call('transcribe', { path: 'a b.m4a', language: 'en', from_seconds: 60, seconds: 30 })
  assert.ok(!result.content.includes(secret))
  assert.match(result.content, /fucking invoice, key is \[API_KEY saved in Vault\]/)
  assert.match(result.content, /"next_from_seconds":5400/)
  assert.match(result.content, /a\.m4a\.timestamps\.txt/)
  const [input, options] = of('run')[0]
  assert.equal(input.timeoutMs, 2400000)
  assert.equal(options.signal, ctx.signal)
  assert.deepEqual(JSON.parse(input.stdin), { path: '/workspace/a b.m4a', language: 'en', from_seconds: 60, seconds: 30 })
  assert.match((await call('transcribe', { path: 'a', seconds: 5401 })).content, /from 1 to 5400/)
  for (const over of [{}, { job: { id: 'j', parent: 'p' } }, { thread: { group: true } }]) {
    const names = box.list(context(over)).map((t) => t.name)
    assert.equal(names.includes('transcribe'), names.includes('computer_run'))
    assert.ok(names.includes('transcribe'))
  }
})

test('transcribe gives the bot the plain reason when it fails', async () => {
  const { call } = setup({ computer: { run: async () => ({ code: 127, stdout: '' }) } })
  const result = await call('transcribe', { path: 'a.m4a' })
  assert.equal(result.ok, false)
  assert.equal(result.content, 'Hearing is not set up on the bots’ computer yet.')
  assert.equal(result.summary, 'Could not transcribe a.m4a')
})

// A file on the computer in the chunks given, and a store that keeps it only when all of it arrived.
function sending(chunks, { looks = () => false } = {}) {
  const saved = 'sk_' + 'live_' + 'k9L8'.repeat(8)
  const kept = []
  let closed = 0
  const size = chunks.reduce((sum, chunk) => sum + chunk.length, 0)
  const { call } = setup({
    computer: {
      async open() {
        async function* stream() {
          yield* chunks
        }
        return { size, stream: stream(), close: () => closed++ }
      },
    },
    outbox: {
      saved: (words) => words.includes(saved),
      secret: looks,
      async add(ctx, name, { size, source }) {
        const got = []
        try {
          for await (const chunk of source) got.push(chunk)
        } catch {
          // A store says only that it could not.
          throw Object.assign(Error('Could not save the file. Check RGOS storage.'), { expose: true })
        }
        kept.push({ name, size, data: Buffer.concat(got) })
      },
    },
  })
  return { saved, kept, closed: () => closed, send: () => call('file_send', { path: 'out/final cut.mp4' }) }
}
const inPieces = (data, step) =>
  Array.from({ length: Math.ceil(data.length / step) }, (_, i) => data.subarray(i * step, (i + 1) * step))

test('file_send streams the file on as it is', async () => {
  const data = Buffer.alloc(3 * 1024 ** 2, 'x')
  const f = sending(inPieces(data, 65536))
  const result = await f.send()
  assert.equal(result.ok, true, result.content)
  assert.equal(f.kept[0].name, 'final cut.mp4')
  assert.equal(f.kept[0].size, data.length)
  assert.ok(f.kept[0].data.equals(data))
  assert.equal(f.closed(), 1)
})

test('a key cut in two by a chunk border or a window border is caught and nothing is kept', async () => {
  const head = 'sk_' + 'live_' + 'k9L8'.repeat(8)
  // Inside one window, across its end, and far into a long file, with binary bytes around it.
  for (const at of [100000 - 7, 1024 ** 2 - 7, 3 * 1024 ** 2 - 20]) {
    const data = Buffer.alloc(4 * 1024 ** 2, at % 2 ? 0 : 'a')
    data.write(head, at)
    const f = sending(inPieces(data, at === 100000 - 7 ? 100000 : 65536))
    const result = await f.send()
    assert.equal(result.ok, false)
    assert.match(result.content, /Not sent\. This file holds a key or password/)
    assert.equal(f.kept.length, 0)
  }
  const pem = Buffer.from('a'.repeat(1024 ** 2 - 5) + '-----BEGIN OPENSSH PRIVATE KEY-----\n')
  const f = sending(inPieces(pem, 1000))
  assert.match((await f.send()).content, /holds a key/)
  assert.equal(f.kept.length, 0)
})

test('what only looks like a key counts in text, not in a picture or video', async () => {
  const looks = (words) => words.includes('password=')
  const text = Buffer.from('a'.repeat(2 * 1024 ** 2) + ' password=hunter22 ' + 'b'.repeat(2 * 1024 ** 2))
  const plain = sending(inPieces(text, 65536), { looks })
  assert.match((await plain.send()).content, /holds a key/)
  assert.equal(plain.kept.length, 0)
  // A zero byte anywhere, even after the match, marks it as not text.
  const video = sending(inPieces(Buffer.concat([text, Buffer.alloc(10)]), 65536), { looks })
  assert.equal((await video.send()).ok, true)
})

// ---- the bots' browser

const webPage = { url: 'https://www.shop.example/a', title: 'Shop', text: 'key ' + secret, items: ['[e1] button "Sign in"'], more: false }
function browser(over) {
  const calls = []
  const rec = (name, reply) => async (...args) => (calls.push([name, ...args.filter((a) => !(a instanceof AbortSignal))]), reply)
  return {
    calls,
    deps: {
      open: rec('open', webPage),
      look: rec('look', webPage),
      about: rec('about', {}),
      act: rec('act', { ...webPage, path: '/workspace/f.csv' }),
      shot: rec('shot', { path: '/workspace/p.png' }),
      saveKey: rec('saveKey', { name: 'ACME_API_KEY', already: false }),
      ...over,
    },
  }
}
const browserRows = [
  ['browser_open', { url: 'shop.example' }, 'Opened shop.example', 'read'],
  ['browser_look', { more: true }, 'Looked at the page', 'read'],
  ['browser_click', { ref: 'e1' }, 'Clicked “Sign in”', 'act'],
  ['browser_type', { ref: 'e1', text: 'hello' }, 'Typed into “Sign in”', 'act'],
  ['browser_type', { ref: 'e1', secret: 'Shop login', submit: true }, 'Typed a saved login', 'act'],
  ['browser_press', { key: 'Escape' }, 'Pressed Escape', 'act'],
  ['browser_choose', { ref: 'e1', option: 'Blue' }, 'Chose “Blue”', 'act'],
  ['browser_upload', { ref: 'e1', path: '/workspace/a.pdf' }, 'Uploaded a.pdf', 'act'],
  ['browser_download', { ref: 'e1', path: '/workspace/f.csv' }, 'Downloaded f.csv', 'act'],
  ['browser_screenshot', { path: '/workspace/p.png' }, 'Took a picture of the page', 'read'],
  ['browser_save_key', { ref: 'e1', name: 'ACME_API_KEY' }, 'Saved ACME_API_KEY in the Vault', 'act'],
]

test('the browser tools use the bot’s own tab, with closed schemas and veiled pages', async () => {
  const web = browser()
  const { deps } = fakes({ browser: web.deps, secrets: { save: async () => {} }, vault: { values: () => [{ variable: 'PAGE_KEY', value: secret }], names: async () => [] } })
  const box = createToolbox(deps)
  let sent = 0
  const ctx = context({ reach: () => sent++ })
  const listed = box.list(ctx)
  for (const [name, args, summary, kind] of browserRows) {
    assert.equal(listed.find((t) => t.name === name).inputSchema.additionalProperties, false)
    const result = await box.call(ctx, name, args)
    assert.deepEqual([result.ok, result.summary, result.kind], [true, summary, kind], name)
    assert(!result.content.includes(secret), name)
  }
  assert.deepEqual(web.calls.map((c) => c[1]), web.calls.map(() => ctx.bot.id))
  // Only what may have sent something counts as out.
  assert.equal(sent, 3)
  for (const args of [{ ref: 'e1' }, { ref: 'e1', text: 'a', secret: 'b' }])
    assert.equal((await box.call(ctx, 'browser_type', args)).content, 'Give either text or secret.')
})

test('no browser, no browser tools', () => {
  const box = createToolbox(fakes().deps)
  assert(!box.list(context()).some((t) => t.name.startsWith('browser_')))
})

test('the step labels say what the browser is doing, never what is typed', () => {
  const ctx = { pageNames: new Map([['e1', 'Sign in']]) }
  assert.equal(stepLabel('browser_open', { url: 'https://www.amazon.com/x?q=1' }, ctx), 'Opening amazon.com')
  assert.equal(stepLabel('browser_click', { ref: 'e1' }, ctx), 'Clicking “Sign in”')
  assert.equal(stepLabel('browser_type', { ref: 'e1', secret: 'Amazon login' }, ctx), 'Typing a saved login')
  assert.equal(stepLabel('browser_type', { ref: 'e1', text: '481923' }, ctx), 'Typing on the page')
})
