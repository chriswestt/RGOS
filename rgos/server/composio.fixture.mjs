// Shared only by the synthetic Composio server and browser tests.
import assert from 'node:assert/strict'

export const accountsUrl = 'https://backend.composio.dev/api/v3.1/connected_accounts?'
export function accountPage(url, init, user, slug, id, multiple = false) {
  assert.equal(init.method, 'GET')
  assert.equal(init.body, undefined)
  assert.equal(init.redirect, 'error')
  assert.ok(url.startsWith(accountsUrl))
  const params = new URL(url).searchParams
  assert.equal(params.size, 5)
  assert.deepEqual(Object.fromEntries(params), {
    user_ids: user,
    toolkit_slugs: slug,
    statuses: 'ACTIVE',
    account_type: 'PRIVATE',
    limit: '2',
  })
  const items = (multiple ? [id, 'ca_another'] : [id]).map((id) => ({
    id,
    toolkit: { slug },
    user_id: user,
    status: 'ACTIVE',
    is_disabled: false,
    auth_config: { id: 'ac_fixture', is_disabled: false },
    experimental: { account_type: 'PRIVATE' },
    state: { val: { displayName: 'private-fixture' } },
  }))
  return { items, next_cursor: null, total_items: items.length, total_pages: 1, current_page: 1 }
}
