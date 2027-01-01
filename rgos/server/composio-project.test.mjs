import test from 'node:test'
import assert from 'node:assert/strict'
import { workspaceApps } from './composio-project.mjs'
import { createToolbox } from './toolbox.mjs'

// One vault project with the given Slack accounts. Slack has no reader limit here:
// Discord stands for any app that has none.
function project(ids) {
  const calls = []
  const apps = workspaceApps({
    env: {},
    vault: { composioProject: () => ({ id: 'p', revision: 1, value: 'fixture-only-project-key' }) },
    fetcher: async (url, init) => {
      calls.push({ url, method: init.method, body: init.body && JSON.parse(init.body) })
      if (url.includes('/connected_accounts?'))
        return Response.json({
          items: ids.map((id) => ({
            id,
            user_id: 'owner-fixture',
            toolkit: { slug: 'discord' },
            status: 'ACTIVE',
            is_disabled: false,
            auth_config: { id: 'ac_fixture', is_disabled: false },
            state: { val: { access_token: 'private-value' } },
          })),
          next_cursor: null,
          total_items: ids.length,
        })
      if (url.includes('/tools?')) return Response.json({ items: [], next_cursor: null })
      if (url.includes('/tools/execute/')) return Response.json({ successful: true, data: { ok: 1 } })
      return Response.json({ slug: 'DISCORD_CREATE_MESSAGE', toolkit: { slug: 'discord' } })
    },
  })
  const box = createToolbox({ integrations: apps })
  let reached = 0
  const ctx = { signal: new AbortController().signal, job: {}, reach: () => reached++ }
  return {
    calls,
    reached: () => reached,
    call: (name, args) => box.call(ctx, name, args),
    posts: () => calls.filter((c) => c.method === 'POST'),
  }
}
const post = { app: 'discord', action: 'DISCORD_CREATE_MESSAGE', input: { content: 'Private words for Sam' } }

test('a bot acts in a connected app that has no reader', async () => {
  const f = project(['ca_one'])
  assert.equal((await f.call('app_actions', { app: 'discord' })).ok, true)
  const result = await f.call('app_act', post)
  assert.equal(result.summary, 'Ran DISCORD_CREATE_MESSAGE in discord')
  assert.equal(result.content, '{"ok":1}')
  assert.equal(f.reached(), 1)
  assert.deepEqual(f.posts().map((c) => c.body), [
    { connected_account_id: 'ca_one', user_id: 'owner-fixture', arguments: post.input },
  ])
})

test('with several accounts nothing runs until one is named', async () => {
  const f = project(['ca_one', 'ca_two'])
  const asked = await f.call('app_act', post)
  assert.match(asked.content, /Nothing ran\./)
  assert.doesNotMatch(asked.content, /private-value|ca_one|ca_two/)
  assert.equal(f.posts().length, 0)
  assert.equal(f.reached(), 0)
  const { accounts } = JSON.parse(asked.content)
  await f.call('app_act', { ...post, account: accounts[1].account })
  assert.deepEqual(f.posts().map((c) => c.body.connected_account_id), ['ca_two'])
})

test('an app that is not connected offers nothing', async () => {
  const f = project([])
  assert.match((await f.call('app_actions', { app: 'discord' })).content, /Connect this app/)
  assert.equal((await f.call('app_act', post)).ok, false)
  assert.equal(f.posts().length, 0)
})
