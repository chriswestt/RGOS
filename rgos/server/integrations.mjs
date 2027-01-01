import { validPhoneEndpoint } from './call-phone.mjs'
import { validMeetingEndpoint } from './call-meeting.mjs'
import { mailboxAddress } from './gmail-drafts.mjs'
import { item, readApp, supported } from './app-reads.mjs'
import { createMeetingReader, meetingReaders } from './app-meeting-reads.mjs'
import { createCatalog } from './composio-catalog.mjs'
import { findSecrets, hasPrivateKey } from './secret-text.mjs'
const directory = createCatalog([...supported, ...meetingReaders])
// The single-owner server owns the Composio identity, API key and session.
// Only the catalogue, coarse status, hosted Connect Link and requested excerpts reach the browser.
const root = 'https://backend.composio.dev/api/v3.1'
// Linear only exposes GraphQL. The operation and selection are constant.
// A validated issue key is the sole variable. Never accept a client query.
const linearIssueQuery =
  'query RgosIssue($id: String!) { issue(id: $id) { identifier url title state { name } dueDate description } }'
// Composio's REST API uses "type" for header parameters. The SDK uses "in".
const proxyHeaders = {
  linear: [{ type: 'header', name: 'Content-Type', value: 'application/json' }],
  tiktok: [{ type: 'header', name: 'Content-Type', value: 'application/json' }],
  notion: [{ type: 'header', name: 'Notion-Version', value: '2026-12-01' }],
  github: [
    { type: 'header', name: 'Accept', value: 'application/vnd.github+json' },
    { type: 'header', name: 'X-GitHub-Api-Version', value: '2026-03-10' },
  ],
}
// Composio also prefixes numeric names such as 1Password with an underscore.
const validSlug = (s) =>
  typeof s === 'string' && s.length <= 128 && /^(?:[a-z0-9]|_[0-9])[a-z0-9_-]*$/.test(s)
const issue = (message) => Object.assign(Error(message), { expose: true })
class DirectoryExpired extends Error {}
const accountIssues = {
  multiple:
    'RGOS needs exactly one active private connection for this app. Check which account to keep in Composio.',
  missing: 'No active private connection found. Check the owner ID and app connection in Composio.',
  disabled: 'The app, account or sign-in configuration is disabled. Check this connection in Composio.',
  mismatch: 'Could not verify the active private account. Check the owner and app connection in Composio.',
}
function check(value) {
  if (!value) throw issue('Choose a valid app or search term.')
}
const otherApp = 'That action does not belong to this app. Find the name with app_actions.'
const unconfirmed = 'It may have gone through. Check before trying again.'
const validAction = (s) => typeof s === 'string' && /^[A-Za-z0-9_-]{1,160}$/.test(s)

// Apps can echo sign-in material. Key and token values never reach a bot.
const privateField =
  /^(?:(?:access|refresh|id|auth|bearer|bot|user|api|session)?[_-]?token|(?:client|webhook|app|signing)?[_-]?secret|password|passwd|api[_-]?key|private[_-]?key|authorization|cookie)$/i
const webhookLink = /https:\/\/(?:hooks\.slack\.com\/services|(?:\w+\.)?discord(?:app)?\.com\/api\/webhooks)\/[\w/-]+/g
function veil(value, key, depth = 0) {
  if (typeof value === 'string') {
    if (hasPrivateKey(value)) return '(hidden)'
    let out = value.replaceAll(key, '(hidden)').replace(webhookLink, '(hidden)')
    for (const secret of findSecrets(out))
      if (!/^https?:\/\//i.test(secret.value)) out = out.replaceAll(secret.value, '(hidden)')
    return out
  }
  if (!value || typeof value !== 'object') return value
  if (depth > 20) return '(too deep)'
  if (Array.isArray(value)) return value.map((entry) => veil(entry, key, depth + 1))
  return Object.fromEntries(
    Object.entries(value).map(([name, entry]) => [
      name,
      privateField.test(name) && typeof entry === 'string' && entry ? '(hidden)' : veil(entry, key, depth + 1),
    ]),
  )
}

// Enough to fill in an action: names, types and what is required.
function shape(schema, depth = 0) {
  const kinds = [schema?.type, ...(schema?.anyOf ?? schema?.oneOf ?? []).map((s) => s?.type)]
  const type = [...new Set(kinds.flat().filter((t) => typeof t === 'string' && t !== 'null'))].join(' or ') || 'any'
  const inner = depth < 3 && (schema?.properties ? schema : schema?.anyOf?.find((s) => s?.properties))
  return {
    type,
    ...(inner && {
      properties: Object.fromEntries(
        Object.entries(inner.properties).map(([name, entry]) => [name, shape(entry, depth + 1)]),
      ),
      ...(inner.required?.length && { required: inner.required }),
    }),
    ...(depth < 3 && schema?.items && { items: shape(schema.items, depth + 1) }),
  }
}

export function createIntegrations({
  env = process.env,
  fetch = globalThis.fetch,
  verifyAccount,
  readMeeting = createMeetingReader(),
} = {}) {
  const key = env.COMPOSIO_API_KEY?.trim()
  const user = env.RGOS_COMPOSIO_USER_ID?.trim()
  const configured = Boolean(key && user && user.length <= 128)
  let session,
    until = 0

  function checkReader(reader) {
    if (reader && (reader.signal.aborted || !reader.valid())) throw Error()
  }
  async function api(path, data, reader) {
    checkReader(reader)
    const timeout = AbortSignal.timeout(12000)
    const response = await fetch(root + path, {
      method: data ? 'POST' : 'GET',
      headers: { 'x-api-key': key, 'Content-Type': 'application/json', Accept: 'application/json' },
      body: data ? JSON.stringify(data) : undefined,
      redirect: 'error',
      signal: reader ? AbortSignal.any([timeout, reader.signal]) : timeout,
    })
    checkReader(reader)
    if (response.redirected) throw Error()
    if ((response.status === 404 || response.status === 410) && !data && path.includes('/toolkits?'))
      throw new DirectoryExpired()
    if (response.status === 404 && !data && path.startsWith('/tools/')) throw issue(otherApp)
    if (response.status === 401 || response.status === 403)
      throw issue('Check the Composio project key and its permissions on the host.')
    if (response.status === 429) throw issue('Composio is busy. Try again later.')
    if (!response.ok) throw Error()
    return response.json()
  }
  const request = (path, data, reader) => api('/tool_router/session' + path, data, reader)

  function open() {
    if (!session || Date.now() >= until) {
      until = Date.now() + 5 * 60_000
      const opening = request('', {
        user_id: user,
        instant: false,
        workbench: { enable: false },
        proxy_execute: { enable: false },
        manage_connections: { enable: true, enable_connection_removal: false },
      })
        .then(({ session_id, config }) => {
          if (!/^trs_[A-Za-z0-9_-]+$/.test(session_id) || (config?.user_id && config.user_id !== user))
            throw Error()
          return '/' + session_id
        })
        .catch((error) => {
          if (session === opening) session = undefined
          throw error
        })
      session = opening
    }
    return session
  }

  // A directory session can expire while the owner signs in. Renew once
  // for toolkit GETs only. Never replay link creation or proxy operations.
  async function toolkits(query, reader, retry = true) {
    checkReader(reader)
    const current = open()
    const path = await current
    try {
      const page = await request(path + '/toolkits?' + query, undefined, reader)
      return { path, page }
    } catch (error) {
      if (!(error instanceof DirectoryExpired)) throw error
      // Another request may have already replaced the same stale session.
      if (session === current) session = undefined
      if (!retry) throw error
      return toolkits(query, reader, false)
    }
  }

  function toolkit(item) {
    if (!validSlug(item?.slug) || typeof item.name !== 'string') throw Error()
    const account = item.connected_account
    if (account && account.user_id !== user) throw Error()
    const status =
      account?.status === 'ACTIVE'
        ? 'connected'
        : account?.status === 'INITIATED' || account?.status === 'INITIALIZING'
          ? 'pending'
          : item.is_no_auth || item.meta?.isNoAuth
            ? 'no_auth'
            : item.enabled === false || !item.composio_managed_auth_schemes?.length
              ? 'setup_required'
              : account
                ? 'expired'
                : 'disconnected'
    return {
      slug: item.slug,
      name: item.name.slice(0, 96),
      status,
      description: typeof item.meta?.description === 'string' ? item.meta.description.slice(0, 260) : '',
    }
  }

  // Bulk directory results establish sign-in only. Never check all accounts
  // just to list apps or start a content session to test a connection.
  async function lookup(slug, reader) {
    // open() is shared with other sessions. A cancelled reader cannot
    // cancel their directory setup or continue after it resolves.
    const { path, page } = await toolkits('toolkits=' + encodeURIComponent(slug), reader)
    const matches = page.items.filter((item) => item.slug === slug)
    if (matches.length > 1) throw issue(accountIssues.multiple)
    const row = matches[0]
    return { path, row, app: row && toolkit(row) }
  }

  // A toolkit lists its default account, even when several are active.
  // Verify uniqueness independently before opening a content session. Never
  // retain or return the account response, which can contain private fields.
  // https://docs.composio.dev/reference/api-reference/connected-accounts/getConnectedAccounts
  async function checkAccount(entry, reader) {
    const { slug, connected_account: selected } = entry
    if (
      entry.enabled === false ||
      selected.is_disabled === true ||
      selected.auth_config?.is_disabled === true
    )
      return 'disabled'
    if (typeof selected.id !== 'string' || !/^ca_[a-zA-Z0-9_-]+$/.test(selected.id)) return 'mismatch'
    const query = new URLSearchParams({
      user_ids: user,
      toolkit_slugs: slug,
      statuses: 'ACTIVE',
      account_type: 'PRIVATE',
      limit: '2',
    })
    const page = await api('/connected_accounts?' + query, undefined, reader)
    if (!Array.isArray(page?.items)) throw Error()
    if (!page.items.length) return 'missing'
    if (page.items.length > 1 || page.total_items > 1 || page.total_pages > 1) return 'multiple'
    if (
      (page.total_items != null && page.total_items !== 1) ||
      (page.next_cursor != null && page.next_cursor !== '') ||
      (page.total_pages != null && page.total_pages !== 1) ||
      (page.current_page != null && ![0, 1].includes(page.current_page))
    )
      return 'mismatch'
    const [row] = page.items
    if (row?.is_disabled === true || row?.auth_config?.is_disabled === true) return 'disabled'
    // user_id can be omitted on account records. The directory selection
    // already matched our owner. Require its exact ID in the owner-filtered list.
    if (
      row?.id !== selected.id ||
      row.toolkit?.slug !== slug ||
      row.status !== 'ACTIVE' ||
      row.is_disabled !== false ||
      row.auth_config?.is_disabled !== false ||
      (row.user_id != null && row.user_id !== user) ||
      (row.experimental?.account_type != null && row.experimental.account_type !== 'PRIVATE') ||
      (selected.auth_config?.id && row.auth_config.id !== selected.auth_config.id)
    )
      return 'mismatch'
    return 'verified'
  }
  async function directoryAccount(slug, reader) {
    const { row, app } = await lookup(slug, reader)
    if (app?.status !== 'connected') throw issue('Connect this app through Composio first.')
    // A previous successful status check never authorizes a subsequent read.
    const state = await checkAccount(row, reader)
    if (state !== 'verified') throw issue(accountIssues[state])
    return row.connected_account.id
  }
  async function pinAccount(slug, reader) {
    checkReader(reader)
    const account = verifyAccount
      ? await verifyAccount(slug, reader?.signal)
      : await directoryAccount(slug, reader)
    const { session_id, config } = await request(
      '',
      {
        user_id: user,
        instant: false,
        toolkits: { enable: [slug] },
        connected_accounts: { [slug]: [account] },
        manage_connections: { enable: false, enable_connection_removal: false },
        workbench: { enable: false },
        proxy_execute: { enable: true },
      },
      reader,
    )
    const pinned = config?.connected_accounts?.[slug]
    if (
      typeof session_id !== 'string' ||
      !/^trs_[a-zA-Z0-9_-]+$/.test(session_id) ||
      config?.user_id !== user ||
      !Array.isArray(pinned) ||
      pinned.length !== 1 ||
      pinned[0] !== account
    )
      throw Error()
    return { session_id, account }
  }
  // The actions a connected app offers, for a bot to choose from.
  async function tools(slug, search, reader) {
    // A caller that checks the account itself has already seen the connection.
    if (!verifyAccount && (await lookup(slug, reader)).app?.status !== 'connected')
      throw issue('Connect this app through Composio first.')
    const params = new URLSearchParams({ toolkit_slug: slug, limit: '25' })
    if (search.trim()) params.set('query', search.trim())
    const page = await api('/tools?' + params, undefined, reader)
    if (!Array.isArray(page?.items)) throw Error()
    return {
      items: page.items
        .filter((tool) => tool?.toolkit?.slug === slug && validAction(tool.slug) && !tool.is_deprecated)
        .slice(0, 25)
        .map((tool) => ({
          action: tool.slug,
          description: String(tool.description ?? '').replace(/\s+/g, ' ').trim().slice(0, 200),
          input: shape(tool.input_parameters),
        })),
      ...(page.next_cursor && { more: 'There are more. Narrow them with search.' }),
    }
  }

  // The action must be this app's own, and the account verified right now.
  async function ready(slug, name, reader) {
    const found = await api('/tools/' + name, undefined, reader)
    if (found?.slug !== name || found.toolkit?.slug !== slug) throw issue(otherApp)
    return verifyAccount ? verifyAccount(slug, reader?.signal) : directoryAccount(slug, reader)
  }

  // One POST, never retried. Anything unclear after it left is unknown.
  // https://docs.composio.dev/reference/api-reference/tools/postToolsExecuteByToolSlug
  async function execute(slug, name, args, reader, sending) {
    const account = await ready(slug, name, reader)
    checkReader(reader)
    const timeout = AbortSignal.timeout(60000)
    const unknown = { successful: false, unknown: true, error: unconfirmed }
    sending?.()
    let response, body
    try {
      response = await fetch(root + '/tools/execute/' + name, {
        method: 'POST',
        headers: { 'x-api-key': key, 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({ connected_account_id: account, user_id: user, arguments: args }),
        redirect: 'error',
        signal: reader ? AbortSignal.any([timeout, reader.signal]) : timeout,
      })
      body = await response.json().catch(() => undefined)
    } catch (error) {
      if (error?.expose || reader?.signal.aborted) throw error
      return unknown
    }
    if (response.status >= 500 || response.status === 408) return unknown
    const refused = (message, fallback) => ({
      successful: false,
      error: veil(typeof message === 'string' && message ? message.slice(0, 2000) : fallback, key),
    })
    if (response.status === 429) return refused('', 'Composio is busy. Nothing ran. Try again later.')
    if (response.status >= 400)
      return refused(
        [body?.error?.message, body?.error?.suggested_fix].filter((s) => typeof s === 'string').join(' '),
        'Composio refused this. Check the input, the project key and the connection.',
      )
    if (!response.ok || typeof body?.successful !== 'boolean') return unknown
    if (body.successful) return { successful: true, data: veil(body.data ?? {}, key) }
    if (Number(body.data?.status_code) >= 500) return unknown
    return refused(body.error || body.data?.message, 'The app refused this.')
  }

  // Gmail writes are never part of the general read/connection API. Only
  // the server review flow receives this capability. Re-select the active
  // connection and confirm the human-readable identity before committing.
  async function mailbox() {
    if (!configured) throw issue('Connect Gmail through Composio first.')
    const base = 'https://gmail.googleapis.com/gmail/v1/users/me/'
    async function identity() {
      const { session_id, account } = await pinAccount('gmail')
      const path = '/' + session_id + '/proxy_execute'
      const profile = await request(path, {
        toolkit_slug: 'gmail',
        method: 'GET',
        endpoint: base + 'profile?fields=emailAddress',
      })
      const address = profile?.data?.emailAddress
      if (
        profile?.result_type !== 'completed' ||
        profile.status !== 200 ||
        profile.error ||
        !mailboxAddress(address)
      )
        throw issue('Could not verify your Gmail account. Check its Composio permissions.')
      return { path, account, address }
    }
    const before = await identity()
    return {
      address: before.address,
      async save(raw, authorize) {
        const latest = await identity()
        if (latest.account !== before.account || latest.address !== before.address)
          throw issue('The Gmail account changed. Review again before saving.')
        authorize()
        const result = await request(latest.path, {
          toolkit_slug: 'gmail',
          method: 'POST',
          endpoint: base + 'drafts',
          body: { message: { raw } },
        })
        return (
          result?.result_type === 'completed' &&
          [200, 201].includes(result.status) &&
          !result.error &&
          typeof result?.data?.id === 'string' &&
          !!result.data.id.trim()
        )
      },
    }
  }

  async function action(input, reader, sending) {
    if (!configured && input?.action !== 'catalog') throw issue('Configure Composio on the RGOS host first.')
    try {
      const { action, slug, search = '', cursor = '', connected } = input
      const only = (...fields) => Object.keys(input).every((field) => fields.includes(field))
      if (action === 'tools') {
        check(only('action', 'slug', 'search') && validSlug(slug))
        check(typeof search === 'string' && search.length <= 128)
        return await tools(slug, search, reader)
      }
      // 'check' runs nothing. It is what an approval card is drawn from.
      if (action === 'check' || action === 'execute') {
        check(only('action', 'slug', 'tool', 'arguments') && validSlug(slug) && validAction(input.tool))
        if (action === 'check') {
          await ready(slug, input.tool, reader)
          return {}
        }
        check(input.arguments && typeof input.arguments === 'object' && !Array.isArray(input.arguments))
        return await execute(slug, input.tool, input.arguments, reader, sending)
      }
      if (action === 'list' || action === 'catalog') {
        check(
          Object.keys(input).every((field) => ['action', 'search', 'cursor', 'connected'].includes(field)),
        )
        check(
          typeof search === 'string' &&
            search.length <= 128 &&
            typeof cursor === 'string' &&
            cursor.length <= 1024,
        )
        check(connected === undefined || typeof connected === 'boolean')
        if (action === 'catalog') {
          if (connected) throw issue('Check connected apps in the live Composio directory.')
          return directory.browse(search, cursor)
        }
        check(!cursor.startsWith('catalog:'))
        const params = new URLSearchParams({ limit: '40' })
        if (search.trim()) params.set('search', search.trim())
        if (cursor) params.set('cursor', cursor)
        if (connected) params.set('is_connected', 'true')
        const { page } = await toolkits(params, reader)
        if (!Array.isArray(page.items) || page.items.length > 50) throw Error()
        const next = page.next_cursor
        return {
          items: page.items.map(toolkit),
          nextCursor: typeof next === 'string' && next.length <= 1024 && next ? next : null,
        }
      }
      if (action === 'read') {
        const { query = '' } = input
        const meeting = meetingReaders.includes(slug)
        check(
          (supported.includes(slug) || meeting) &&
            typeof query === 'string' &&
            query.length <= 512 &&
            Object.keys(input).every(
              (key) => ['action', 'slug', 'query'].includes(key) || (meeting && key === 'selection'),
            ),
        )
        // Parse links before opening even the directory session. A malformed
        // link never triggers a Composio call or consumes a provider read.
        let pinned
        async function get(target) {
          pinned ??= await pinAccount(slug, reader)
          const result = await request(
            '/' + pinned.session_id + '/proxy_execute',
            {
              toolkit_slug: slug,
              ...(slug === 'linear'
                ? {
                    method: 'POST',
                    endpoint: 'https://api.linear.app/graphql',
                    body: { query: linearIssueQuery, variables: { id: target } },
                  }
                : slug === 'tiktok'
                  ? { method: 'POST', endpoint: target, body: { max_count: 10 } }
                  : { method: 'GET', endpoint: target }),
              parameters: proxyHeaders[slug],
            },
            reader,
          )
          if (result.result_type === 'completed') {
            if (result.status === 429) throw issue('The app is rate limiting reads. Try again later.')
            if (result.status === 403 || result.status === 404) {
              if (slug === 'notion')
                throw issue('Check the page link and share the page with your Notion connection.')
              if (slug === 'github')
                throw issue('Check the link and your GitHub connection’s access to this repository.')
              if (slug === 'slack') throw issue('Check the Slack link and access to this conversation.')
              if (slug === 'linear') throw issue('Check the Linear issue link and workspace access.')
              if (slug === 'asana') throw issue('Check the Asana task link and workspace access.')
              if (slug === 'trello') throw issue('Check the Trello card link and board access.')
              if (slug === 'youtube')
                throw issue('Check YouTube channel access, read permissions and API quota.')
              if (slug === 'tiktok') throw issue('Check TikTok video list permissions.')
              if (slug === 'instagram')
                throw issue(
                  'Connect a Business or Creator account through Instagram Login and check media access.',
                )
              if (slug === 'threads')
                throw issue('Check Threads access in your Composio authentication settings.')
              if (slug === 'canva') throw issue('Check Canva access to your profile and design metadata.')
              if (slug === 'pinterest') throw issue('Check Pinterest read access for your Pins.')
              if (slug === 'googlemeet')
                throw issue(
                  'Check the Meet code, transcript access and read-only meeting permissions. Google removes conference records after 30 days.',
                )
              if (slug === 'zoom')
                throw issue(
                  'Check the Zoom meeting ID, access to past meetings and AI Companion summary permissions.',
                )
              if (slug === 'fathom')
                throw issue('Check recording and summary access for your Fathom account.')
            }
          }
          if (result.result_type !== 'completed' || result.status !== 200 || result.error || !result.data)
            throw Error()
          return result.data
        }
        if (meeting)
          return await readMeeting(
            input,
            async () => {
              pinned = await pinAccount(slug, reader)
              return { account: pinned.account, get }
            },
            item,
          )
        return { items: await readApp(slug, query.trim(), get) }
      }
      check(['connect', 'status'].includes(action) && validSlug(slug) && Object.keys(input).length === 2)
      const { path, row, app } = await lookup(slug)
      if (action === 'status') {
        if (!app) throw issue('This app is in the directory but is unavailable in your Composio project.')
        if (app.status === 'connected' && (supported.includes(slug) || meetingReaders.includes(slug)))
          return { ...app, account: await checkAccount(row) }
        return app
      }
      if (!app || !['disconnected', 'expired', 'pending'].includes(app.status))
        throw issue('This app cannot start a new connection. Refresh the list to check its status.')
      const { redirect_url } = await request(path + '/link', { toolkit: slug })
      const url = new URL(redirect_url)
      if (
        !['https://app.composio.dev', 'https://connect.composio.dev'].includes(url.origin) ||
        url.username ||
        url.password ||
        !url.pathname.startsWith('/link/')
      )
        throw Error()
      return { url: url.href }
    } catch (error) {
      if (error?.expose) throw error
      throw issue('Could not verify the Composio connection. Check the host settings and try again.')
    }
  }

  // Private capability for the server's receipt workflow. Never expose a
  // generic proxy, a destination URL or the connected account to the client.
  async function callSession(kind, reader) {
    if (!configured || !['phone', 'meeting'].includes(kind))
      throw issue('Configure Composio for calls and meetings.')
    const phone = kind === 'phone'
    const slug = phone ? 'bland_ai' : 'recallai'
    const allows = phone ? validPhoneEndpoint : validMeetingEndpoint
    const { session_id, account } = await pinAccount(slug, reader)
    return {
      account,
      async proxy(method, endpoint, body) {
        if (!allows(method, endpoint) || (method === 'GET' && body !== undefined)) throw Error()
        const result = await request(
          '/' + session_id + '/proxy_execute',
          {
            toolkit_slug: slug,
            method,
            endpoint,
            ...(body !== undefined && {
              body,
              parameters: [{ type: 'header', name: 'Content-Type', value: 'application/json' }],
            }),
          },
          reader,
        )
        if (
          result?.result_type !== 'completed' ||
          result.error ||
          ![200, 201, 202, 204].includes(result.status)
        )
          throw Error()
        return result.data ?? null
      },
    }
  }
  return { configured, action, mailbox, callSession, catalog: directory.catalog }
}
