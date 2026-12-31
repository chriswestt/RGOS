// Offline Composio test double shared by the worker and browser tests.
import assert from 'node:assert/strict'
import { createIntegrations } from './integrations.mjs'
import { accountPage, accountsUrl } from './composio.fixture.mjs'
export const phoneId = '10101010-aaaa-4bbb-8ccc-aabbccddeeff'
export const meetingId = '20202020-bbbb-4bbb-8ccc-aabbccddeeff'
export const phonePlan = {
  kind: 'phone',
  number: '+14155550123',
  goal: 'What time does the studio open on Friday?',
}
export const meetingPlan = { kind: 'meeting', url: 'https://meet.google.com/abc-defg-hij' }
export function fakeCalls() {
  const base = 'https://backend.composio.dev/api/v3.1/tool_router/session'
  const user = 'fixture-owner'
  const f = {
    requests: [],
    posts: [],
    key: 'private',
    multiple: false,
    phoneEnded: false,
    left: false,
    reads: 0,
  }
  const account = (slug) => 'ca_' + slug + '_' + f.key
  const proxy = (data) => Response.json({ result_type: 'completed', status: 200, data })
  f.integrations = createIntegrations({
    env: { COMPOSIO_API_KEY: 'test-only', RGOS_COMPOSIO_USER_ID: user },
    fetch: async (url, init) => {
      f.requests.push(url)
      assert.equal(init.redirect, 'error')
      const data = init.body && JSON.parse(init.body)
      if (url.startsWith(accountsUrl)) {
        const slug = new URL(url).searchParams.get('toolkit_slugs')
        return Response.json(accountPage(url, init, user, slug, account(slug), f.multiple))
      }
      if (url === base) {
        assert.equal(data.user_id, user)
        if (!data.proxy_execute.enable) return Response.json({ session_id: 'trs_directory' })
        const [slug] = data.toolkits.enable
        assert.deepEqual(data.connected_accounts, { [slug]: [account(slug)] })
        await f.duringCheck?.()
        return Response.json({
          session_id: 'trs_' + slug,
          config: { user_id: user, connected_accounts: data.connected_accounts },
        })
      }
      if (url.startsWith(base + '/trs_directory/toolkits?')) {
        const slug = new URL(url).searchParams.get('toolkits') || 'bland_ai'
        const name = slug === 'bland_ai' ? 'Bland AI' : 'Recall.ai'
        return Response.json({
          items: [
            {
              slug,
              name,
              enabled: true,
              connected_account: { id: account(slug), status: 'ACTIVE', user_id: user },
            },
          ],
        })
      }
      const slug = data.toolkit_slug
      assert.equal(url, base + '/trs_' + slug + '/proxy_execute')
      const post = data.method === 'POST'
      if (post) {
        f.posts.push(data)
        if (f.dropped) throw Error('private-fixture')
        await f.duringPost?.()
      } else {
        assert.equal(data.method, 'GET')
        f.reads++
      }
      if (slug === 'bland_ai') {
        const prefix = 'https://api.bland.ai/v1/calls'
        if (post) {
          if (data.endpoint === prefix + '/' + phoneId + '/stop') f.phoneEnded = true
          else assert.equal(data.endpoint, prefix)
          return proxy({ status: 'success', call_id: phoneId })
        }
        assert.equal(data.endpoint, prefix + '/' + phoneId)
        return proxy({
          call_id: phoneId,
          completed: f.phoneEnded,
          status: f.phoneEnded ? 'completed' : 'in-progress',
          summary: 'The studio opens at nine.',
          transcripts: [
            { user: 'assistant', text: 'Are you open on Friday?' },
            { user: 'user', text: 'Nine in the morning.' },
          ],
          debug: 'private-fixture',
        })
      }
      assert.equal(slug, 'recallai')
      const prefix = 'https://us-east-1.recall.ai/api/v1/bot/'
      if (post) {
        if (data.endpoint === prefix + meetingId + '/leave_call/') {
          f.left = true
          return proxy(null)
        }
        assert.equal(data.endpoint, prefix)
        return proxy({ id: meetingId })
      }
      assert.equal(data.endpoint, prefix + meetingId + '/')
      return proxy({ id: meetingId, status_changes: [{ code: f.left ? 'done' : 'in_call_recording' }] })
    },
  })
  return f
}
