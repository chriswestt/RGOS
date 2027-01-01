import { creatorReaders, readCreator } from './app-creator-reads.mjs'
// Fixed GET routes and read-only Linear and TikTok operations. Only
// selected fields from one owner-pinned Composio account reach the preview.
const field = (s, length = 320) =>
  typeof s === 'string'
    ? s
        .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, ' ')
        .trim()
        .slice(0, length)
        .replace(/[\uD800-\uDBFF]$/, '')
    : ''
export const item = (title, detail, body) => {
  const name = field(title, 180) || 'Untitled'
  return {
    title: name,
    detail: field(detail),
    text: [name, field(body, 10000)].filter(Boolean).join('\n'),
    ...(body?.length > 10000 && { truncated: true }),
  }
}
const validId = (s) => /^[\w-]{1,180}$/.test(s)
const getUrl = (base, params) => base + '?' + new URLSearchParams(params)
const documents = {
  googledocs: 'document',
  googlesheets: 'spreadsheets',
  googleslides: 'presentation',
}
export const supported = [
  'gmail',
  'googledrive',
  'googlecalendar',
  ...Object.keys(documents),
  'slack',
  'notion',
  'github',
  'linear',
  'asana',
  'trello',
  ...creatorReaders,
]
const issue = (message) => Object.assign(Error(message), { expose: true })

function fileId(slug, input) {
  if (validId(input)) return input
  const url = URL.parse(input)
  if (url?.origin === 'https://docs.google.com') {
    const [, kind, d, id] = url.pathname.split('/')
    if (kind === documents[slug] && d === 'd' && id && validId(id)) return id
  }
  throw issue('Paste the Google file link or ID for this app.')
}

// Links identify the requested item. Never forward the supplied URL, its
// query parameters, workspace hostname or fragment to a provider.
function link(value) {
  if (!/^https:\/\//i.test(value) || /[\s\\]/.test(value) || /\/(?:\.|%2e){1,2}\//i.test(value)) return
  const url = URL.parse(value)
  if (url && !url.username && !url.password && !url.port) return url
}

async function slack(query, get) {
  const url = link(query)
  const match = url?.pathname.match(/^\/archives\/([CGD][A-Z0-9]{8,31})\/p(\d{10})(\d{6})\/?$/)
  if (!match || !/^[a-z0-9][a-z0-9-]*\.slack\.com$/.test(url.hostname))
    throw issue(
      'Paste a Slack message link from Copy link. Channel links and thread replies are unsupported.',
    )
  const channel = match[1]
  const ts = match[2] + '.' + match[3]
  if (url.searchParams.getAll('thread_ts').some((value) => value !== ts))
    throw issue('Choose the first message in a Slack thread. Replies are unsupported.')
  if (url.searchParams.getAll('cid').some((value) => value !== channel))
    throw issue('This link has conflicting channel IDs. Copy the message link from Slack again.')
  const response = await get(
    getUrl('https://slack.com/api/conversations.history', {
      channel,
      latest: ts,
      inclusive: 'true',
      limit: '1',
    }),
  )
  if (response.ok !== true) {
    if (response.error === 'ratelimited') throw issue('Slack is rate limiting reads. Try again later.')
    throw issue('Slack couldn’t read this message. Check channel access and history permissions.')
  }
  if (!Array.isArray(response.messages)) throw Error()
  const message = response.messages[0]
  // Slack may return an earlier message when the requested one is missing.
  if (
    message?.ts !== ts ||
    message.type !== 'message' ||
    message.hidden ||
    (message.thread_ts && message.thread_ts !== ts) ||
    ['message_deleted', 'message_changed', 'tombstone'].includes(message.subtype)
  )
    throw issue('No matching top-level Slack message was available. Check the link and access.')
  const text =
    typeof message.text === 'string'
      ? message.text.replaceAll('&lt;', '<').replaceAll('&gt;', '>').replaceAll('&amp;', '&')
      : ''
  return text.trim() ? [item('Slack message', '', text)] : []
}

const notionId = /(?:^|-)([0-9a-f]{32}|[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/i
const textBlocks = new Set([
  'paragraph',
  'heading_1',
  'heading_2',
  'heading_3',
  'bulleted_list_item',
  'numbered_list_item',
  'to_do',
  'toggle',
  'code',
  'quote',
  'callout',
])
async function notion(query, get) {
  const url = link(query)
  const name = url?.pathname.split('/').filter(Boolean).at(-1)
  const match = (url ? name || '' : query).match(notionId)
  if (
    !match ||
    (!url && match[1] !== query) ||
    (url &&
      (!/^(?:(?:www\.)?notion\.so|[a-z0-9-]+\.notion\.site)$/.test(url.hostname) ||
        url.searchParams.has('p')))
  )
    throw issue('Paste a Notion page ID or its full page link. Open database entries as pages first.')
  const hex = match[1].toLowerCase().replaceAll('-', '')
  const id = hex.replace(/^(.{8})(.{4})(.{4})(.{4})(.{12})$/, '$1-$2-$3-$4-$5')
  const page = await get('https://api.notion.com/v1/blocks/' + id + '/children?page_size=50')
  if (page.object !== 'list' || !Array.isArray(page.results)) throw Error()
  const lines = []
  for (const block of page.results.slice(0, 50)) {
    if (block?.object !== 'block' || block.in_trash || block.archived || !textBlocks.has(block.type)) continue
    const content = block[block.type]
    if (!Array.isArray(content?.rich_text)) continue
    const line = content.rich_text
      .map((part) => (part?.type === 'text' && typeof part.plain_text === 'string' ? part.plain_text : ' '))
      .join('')
      .trim()
    if (!line) continue
    const prefix =
      block.type === 'to_do'
        ? content.checked
          ? '[x] '
          : '[ ] '
        : block.type.endsWith('_list_item')
          ? '• '
          : ''
    lines.push(prefix + line)
  }
  return lines.length ? [item('Notion page', 'Top-level text', lines.join('\n'))] : []
}

async function github(query, get) {
  const url = link(query)
  const parts =
    url?.hostname === 'github.com'
      ? url.pathname.match(/^\/([^/]+)\/([^/]+)\/(?:issues|pull)\/([1-9]\d{0,9})\/?$/)
      : query.match(/^([^/]+)\/([^/#]+)#([1-9]\d{0,9})$/)
  if (
    !parts ||
    !/^[a-zA-Z0-9][a-zA-Z0-9-]{0,38}$/.test(parts[1]) ||
    !/^[a-zA-Z0-9_.-]{1,100}$/.test(parts[2]) ||
    ['.', '..'].includes(parts[2])
  )
    throw issue('Paste a GitHub issue or pull request link, or use owner/repo#123.')
  const [, owner, repo, number] = parts
  const project = owner + '/' + repo
  // GitHub issues include pull requests. Never fetch comments, diffs or files.
  const data = await get('https://api.github.com/repos/' + project + '/issues/' + number)
  if (
    data.number !== Number(number) ||
    typeof data.title !== 'string' ||
    !['open', 'closed'].includes(data.state) ||
    data.repository_url?.toLowerCase() !== 'https://api.github.com/repos/' + project.toLowerCase()
  )
    throw issue('GitHub returned a different issue or repository. Check the current link.')
  const kind = data.pull_request ? 'Pull request' : 'Issue'
  const detail = kind + ' · ' + data.state
  return [
    item(
      project + '#' + number + ' · ' + data.title,
      detail,
      [detail, typeof data.body === 'string' && data.body].filter(Boolean).join('\n'),
    ),
  ]
}

// A link is an identifier, not a target for the HTTP client. Require an
// unambiguous HTTPS authority and reject escaped path separators and dot steps.
function taskPath(value, host) {
  if (typeof value !== 'string' || !value.toLowerCase().startsWith('https://' + host + '/')) return ''
  const path = value.split(/[?#]/, 1)[0]
  if (/%(?:2e|2f|5c)|\/\.{1,2}$/i.test(path)) return ''
  return link(value)?.pathname ?? ''
}

function taskItem(title, status, due, description) {
  const detail = [field(status, 120), due && 'Due ' + field(due, 40)].filter(Boolean).join(' · ')
  const body = [detail, typeof description === 'string' && description].filter(Boolean).join('\n')
  return [item(title, detail, body)]
}

function linearLink(value) {
  const match = taskPath(value, 'linear.app').match(
    /^\/([a-z0-9][a-z0-9-]{0,63})\/issue\/([a-z][a-z0-9]{0,31}-[1-9]\d{0,9})(?:\/[^/]+)?\/?$/i,
  )
  if (match) return { workspace: match[1].toLowerCase(), id: match[2].toUpperCase() }
}

async function linear(query, getIssue) {
  const requested = linearLink(query)
  if (!requested) throw issue('Paste a Linear issue link from linear.app, including the workspace.')
  // The identifier alone is not unique across workspaces. Verify the
  // canonical URL returned by Linear before exposing any part of the issue.
  const result = await getIssue(requested.id)
  const row = result?.data?.issue
  const actual = linearLink(row?.url)
  if (
    (result?.errors != null && (!Array.isArray(result.errors) || result.errors.length)) ||
    actual?.workspace !== requested.workspace ||
    actual.id !== requested.id ||
    row.identifier !== requested.id ||
    !field(row.title) ||
    !field(row.state?.name)
  )
    throw issue('Couldn’t verify this Linear issue. Check its link and the connected workspace.')
  return taskItem(row.identifier + ' · ' + row.title, row.state.name, row.dueDate, row.description)
}

async function asana(query, get) {
  const path = taskPath(query, 'app.asana.com')
  const modern = path.match(
    /^\/1\/([1-9]\d{0,23})\/(?:project\/[1-9]\d{0,23}\/|home\/)?task\/([1-9]\d{0,23})\/?$/,
  )
  const id = modern?.[2] ?? path.match(/^\/0\/(?:0|[1-9]\d{0,23})\/([1-9]\d{0,23})(?:\/f)?\/?$/)?.[1]
  if (!id) throw issue('Paste an Asana task link. Open the task itself first.')
  // Keep IDs as strings. Task IDs can be outside the safe integer range.
  const result = await get(
    getUrl('https://app.asana.com/api/1.0/tasks/' + id, {
      opt_fields: 'gid,name,completed,due_on,due_at,notes,workspace.gid',
    }),
  )
  const task = result?.data
  if (
    result?.errors ||
    task?.gid !== id ||
    (modern && task.workspace?.gid !== modern[1]) ||
    typeof task.completed !== 'boolean' ||
    !field(task.name)
  )
    throw issue('Couldn’t verify this Asana task. Check its link and the connected workspace.')
  return taskItem(
    task.name,
    task.completed ? 'Completed' : 'Incomplete',
    task.due_at || task.due_on,
    task.notes,
  )
}

async function trello(query, get) {
  const id = taskPath(query, 'trello.com').match(/^\/c\/([a-zA-Z0-9]{8})(?:\/[^/]+)?\/?$/)?.[1]
  if (!id) throw issue('Paste a Trello card link from trello.com/c/. Board links are unsupported.')
  const card = await get(
    getUrl('https://api.trello.com/1/cards/' + id, {
      fields: 'shortLink,name,desc,closed,due,dueComplete',
    }),
  )
  if (card?.shortLink !== id || typeof card.closed !== 'boolean' || !field(card.name))
    throw issue('Couldn’t verify this Trello card. Check its link and board access.')
  const status = card.closed ? 'Archived' : card.dueComplete === true ? 'Complete' : 'Open'
  return taskItem(card.name, status, card.due, card.desc)
}

export async function readApp(slug, query, get) {
  if (creatorReaders.includes(slug)) return readCreator(slug, query, get, item)
  if (slug === 'slack') return slack(query, get)
  if (slug === 'notion') return notion(query, get)
  if (slug === 'github') return github(query, get)
  if (slug === 'linear') return linear(query, get)
  if (slug === 'asana') return asana(query, get)
  if (slug === 'trello') return trello(query, get)
  if (slug === 'gmail') {
    const base = 'https://gmail.googleapis.com/gmail/v1/users/me/messages'
    const page = await get(getUrl(base, { maxResults: '5', q: query || 'in:inbox', fields: 'messages(id),resultSizeEstimate' }))
    const items = []
    for (const { id } of (page.messages || []).slice(0, 5)) {
      if (typeof id !== 'string' || !validId(id)) throw Error()
      const mail = await get(
        getUrl(base + '/' + id, { format: 'metadata', fields: 'payload(headers),snippet' }) +
          '&metadataHeaders=From&metadataHeaders=Subject&metadataHeaders=Date',
      )
      const header = (name) =>
        field(mail.payload?.headers?.find((h) => h.name?.toLowerCase() === name)?.value)
      const sender = [header('from'), header('date')].filter(Boolean).join(' · ')
      items.push(
        item(header('subject'), sender, [sender, field(mail.snippet, 1000)].filter(Boolean).join('\n')),
      )
    }
    return items
  }
  if (slug === 'googlecalendar') {
    const page = await get(
      getUrl('https://www.googleapis.com/calendar/v3/calendars/primary/events', {
        maxResults: '10',
        singleEvents: 'true',
        orderBy: 'startTime',
        timeMin: new Date().toISOString(),
        fields: 'items(summary,start,end,location)',
        ...(query && { q: query }),
      }),
    )
    return (page.items || []).slice(0, 10).map((event) => {
      const when = [event.start?.dateTime || event.start?.date, event.end?.dateTime || event.end?.date]
        .filter(Boolean)
        .join(' – ')
      return item(event.summary, when, [when, field(event.location)].filter(Boolean).join('\n'))
    })
  }
  if (slug === 'googledrive') {
    const literal = query.replaceAll('\\', '\\\\').replaceAll("'", "\\'")
    const page = await get(
      getUrl('https://www.googleapis.com/drive/v3/files', {
        pageSize: '10',
        orderBy: 'modifiedTime desc',
        fields: 'files(id,name,modifiedTime)',
        q: query ? "trashed = false and name contains '" + literal + "'" : 'trashed = false',
      }),
    )
    return (page.files || []).slice(0, 10).map((file) => {
      if (typeof file.id !== 'string' || !validId(file.id)) throw Error()
      return item(file.name, file.modifiedTime, 'https://drive.google.com/open?id=' + file.id)
    })
  }
  const id = fileId(slug, query)
  if (slug === 'googlesheets') {
    const sheet = await get('https://sheets.googleapis.com/v4/spreadsheets/' + id + '/values/A1:Z50')
    const text = (sheet.values || [])
      .slice(0, 50)
      .map((row) =>
        row
          .slice(0, 26)
          .map((v) => field(String(v), 500))
          .join('\t'),
      )
      .join('\n')
    return text.trim() ? [item(sheet.range || 'Sheet', 'First sheet · A1–Z50', text)] : []
  }
  if (slug === 'googledocs') {
    const doc = await get(
      getUrl('https://docs.googleapis.com/v1/documents/' + id, {
        fields: 'title,body(content(paragraph(elements(textRun(content)))))',
      }),
    )
    const text = (doc.body?.content || [])
      .flatMap((c) => c.paragraph?.elements ?? [])
      .map((e) => e.textRun?.content || '')
      .join('')
    return text.trim() ? [item(doc.title, 'Document text · First tab', text)] : []
  }
  if (slug === 'googleslides') {
    const deck = await get(
      getUrl('https://slides.googleapis.com/v1/presentations/' + id, {
        fields: 'title,slides(pageElements(shape(text(textElements(textRun(content))))))',
      }),
    )
    const text = (deck.slides || [])
      .map((s, i) => {
        const contents = (s.pageElements || [])
          .flatMap((e) => e.shape?.text?.textElements ?? [])
          .map((t) => t.textRun?.content || '')
          .join('')
          .trim()
        return contents ? 'Slide ' + (i + 1) + '\n' + contents : ''
      })
      .filter(Boolean)
      .join('\n\n')
    return text ? [item(deck.title, 'Slide text', text)] : []
  }
  throw Error()
}
