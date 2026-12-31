// Recall's US East workspace via the owner's pinned Composio account.
// https://docs.recall.ai/docs/meeting-urls
// https://docs.recall.ai/reference/bot_create
// https://docs.recall.ai/reference/bot_leave_call_create
// https://docs.recall.ai/docs/download-schemas
import { credential } from './memory.mjs'

const root = 'https://us-east-1.recall.ai/api/v1/bot/'
const uuid = (s) =>
  typeof s === 'string' && s.length === 36 && /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(s)
const fail = (message) => {
  throw Object.assign(Error(message), { expose: true })
}
const invalid = () =>
  fail(
    'Use a direct Google Meet, Zoom or Teams meeting link without passwords, passcodes or tracking fields.',
  )
const disclosure =
  'Silent AI participant. Recall.ai US East processes speech for a transcript with speaker names. Transcript retention is 24 hours. No saved audio or video requested. Up to 60 minutes of transcription. Obtain permission from all participants before joining. Provider charges may apply.'

function destination(raw) {
  if (typeof raw !== 'string' || raw.length > 1024 || /[\p{Cc}\p{Cf}\\#]/u.test(raw)) invalid()
  const url = raw.trim()
  if (/^https:\/\/meet\.google\.com\/[a-z]{3}-[a-z]{4}-[a-z]{3}\/?$/i.test(url)) return url.toLowerCase()
  if (
    /^https:\/\/(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)?zoom\.(?:us|com)\/j\/[1-9]\d{8,10}\/?$/i.test(url)
  )
    return url.toLowerCase()
  if (/^https:\/\/teams\.(?:microsoft\.com|cloud\.microsoft|live\.com)\/meet\/\d{8,24}\/?$/i.test(url))
    return url.toLowerCase()
  // Business Teams invites use a thread path plus an optional typed UUID
  // pair. Never forward arbitrary context parameters or launcher redirects.
  const path = url.match(
    /^https:\/\/teams\.(?:microsoft\.com|cloud\.microsoft)\/l\/meetup-join\/19(?:%3a|:)meeting_[a-z\d_-]{8,220}(?:%3d|=){0,2}(?:%40|@)thread\.v2\/\d{1,20}\/?(?:\?context=([^&?]+))?$/i,
  )
  if (!path) invalid()
  if (!path[1]) return url
  let context
  try {
    context = JSON.parse(decodeURIComponent(path[1]))
  } catch {
    invalid()
  }
  if (!uuid(context?.Tid) || !uuid(context?.Oid) || Object.keys(context).length !== 2) invalid()
  const canonical = JSON.stringify({ Tid: context.Tid, Oid: context.Oid })
  return url.split('?')[0] + '?context=' + encodeURIComponent(canonical)
}

export function normalizeMeeting({ name, url }) {
  if (typeof name !== 'string' || name.length > 180 || credential(name)) fail('Check the bot name first.')
  const safe = name
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}\p{M} .'-]/gu, ' ')
    .replace(/ +/g, ' ')
    .trim()
  const short = [...safe].slice(0, 40).join('').trim()
  if (credential(short)) fail('Check the bot name first.')
  const label = /[\p{L}\p{N}]/u.test(short) ? short : 'RGOS'
  return { name: 'AI transcript - ' + label, url: destination(url), disclosure }
}

export function validMeetingEndpoint(method, url) {
  if (typeof url !== 'string' || !url.startsWith(root)) return false
  if (method === 'POST' && url === root) return true
  const tail = url.slice(root.length)
  return (
    uuid(tail.slice(0, 36)) &&
    ((method === 'POST' && tail.slice(36) === '/leave_call/') || (method === 'GET' && tail.slice(36) === '/'))
  )
}

function checkId(id) {
  if (!uuid(id)) throw Error('Invalid meeting ID.')
  return root + id + '/'
}

export async function startMeeting(plan, proxy) {
  if (
    typeof plan.name !== 'string' ||
    !plan.name.startsWith('AI transcript - ') ||
    plan.name !==
      normalizeMeeting({ name: plan.name.slice('AI transcript - '.length), url: plan.url }).name ||
    plan.url !== destination(plan.url) ||
    plan.disclosure !== disclosure
  )
    fail('Review this meeting again.')
  const result = await proxy('POST', root, {
    bot_name: plan.name,
    meeting_url: plan.url,
    automatic_leave: {
      waiting_room_timeout: 300,
      noone_joined_timeout: 300,
      in_call_not_recording_timeout: 300,
      in_call_recording_timeout: 3600,
      recording_permission_denied_timeout: 30,
    },
    recording_config: {
      video_mixed_mp4: null,
      participant_events: null,
      meeting_metadata: null,
      transcript: { provider: { recallai_streaming: {} } },
      retention: { type: 'timed', hours: 24 },
    },
  })
  if (!uuid(result?.id) || result.error) throw Error('Meeting creation unconfirmed.')
  return result.id
}

export async function stopMeeting(id, proxy) {
  const result = await proxy('POST', checkId(id) + 'leave_call/')
  return (
    result === null ||
    (!!result &&
      typeof result === 'object' &&
      !Array.isArray(result) &&
      !result.error &&
      (result.id === id || Object.keys(result).length === 0))
  )
}

const assetHosts = new Set([
  'recallai-production-bot-data.s3.amazonaws.com',
  'recallai-production-bot-data.s3.us-east-1.amazonaws.com',
])
const maxBytes = 4 * 1024 * 1024
const invalidMedia = () => {
  throw Error('Unreadable meeting transcript.')
}
// Signed provider media is fetched separately from the authenticated API.
// Bind the path to the recording, not just the shared S3 origin. Never pass
// the URL to the client or carry credentials or headers across hosts.
async function download(recording, shortcut, fetchAsset) {
  let res
  try {
    const href = shortcut?.data?.download_url
    if (!uuid(recording) || typeof href !== 'string' || href.length > 8192 || /[\s\p{Cc}\\#]/u.test(href))
      invalidMedia()
    const url = new URL(href)
    const path = decodeURIComponent(url.pathname)
    if (
      url.protocol !== 'https:' ||
      !assetHosts.has(url.hostname) ||
      url.href !== href ||
      url.username ||
      url.password ||
      url.port ||
      !path.includes('/recordings/' + recording + '/') ||
      !/\/transcripts?\//.test(path) ||
      !path.endsWith('.json') ||
      /[\\?%#\p{Cc}]/u.test(path) ||
      /\/\.{1,2}(?:\/|$)/.test(path) ||
      !(url.searchParams.get('X-Amz-Signature') || url.searchParams.get('Signature'))
    )
      invalidMedia()
    res = await fetchAsset(href, {
      method: 'GET',
      redirect: 'error',
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(10000),
    })
    if (
      res.status !== 200 ||
      res.redirected ||
      !res.body ||
      Number(res.headers.get('content-length')) > maxBytes
    )
      invalidMedia()
    const chunks = []
    let size = 0
    for await (const bytes of res.body) {
      size += bytes.byteLength
      if (size > maxBytes) invalidMedia()
      chunks.push(bytes)
    }
    const rows = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
    if (!Array.isArray(rows)) invalidMedia()
    return rows
  } catch {
    if (res?.body && !res.body.locked) await res.body.cancel().catch(() => {})
    invalidMedia()
  }
}

const safeText = (value) =>
  value
    .replace(/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim()
function excerpt(rows) {
  const speakers = new Map()
  let transcript = ''
  let line = 0
  for (const row of rows) {
    const id = row?.participant?.id
    if (!Number.isSafeInteger(id) || !Array.isArray(row.words)) invalidMedia()
    const text = safeText(
      row.words
        .map((word) => {
          if (typeof word?.text !== 'string') invalidMedia()
          return word.text
        })
        .join(' '),
    )
    if (!text) continue
    const raw = row.participant.name
    const name = typeof raw === 'string' ? [...safeText(raw)].slice(0, 64).join('') : ''
    if (!speakers.has(id)) speakers.set(id, speakers.size + 1)
    const label = 'Speaker ' + speakers.get(id) + (name ? ' (' + name + ')' : '')
    const next = (line ? '\n' : '') + ++line + '. ' + label + ': ' + text
    if (transcript.length + next.length > 10000) {
      transcript = (transcript + next).slice(0, 10000).replace(/[\uD800-\uDBFF]$/, '')
      return { transcript, truncated: true }
    }
    transcript += next
  }
  return transcript ? { transcript } : {}
}

export async function readMeeting(id, proxy, fetchAsset = globalThis.fetch) {
  const data = await proxy('GET', checkId(id))
  if (data?.id !== id || data?.error || !Array.isArray(data?.status_changes))
    throw Error('Meeting status unavailable.')
  const code = data.status_changes.at(-1)?.code
  if (code === 'fatal') return { state: 'failed' }
  if (code === 'call_ended' || code === 'done') {
    const ended = { state: 'ended' }
    const recordings = data.recordings
    if (!Array.isArray(recordings)) return ended
    // A bot may move between breakout rooms. Participant IDs only apply in
    // one room. Fetch one transcript per owner request and flag more rooms.
    const recording = recordings.find((item) => {
      const shortcut = item?.media_shortcuts?.transcript
      return shortcut?.data?.download_url && (!shortcut.status?.code || shortcut.status.code === 'done')
    })
    if (!recording) return ended
    try {
      const rows = await download(recording.id, recording.media_shortcuts.transcript, fetchAsset)
      return { ...ended, ...excerpt(rows), ...(recordings.length > 1 && { truncated: true }) }
    } catch {
      // A missing/expired asset cannot invalidate a confirmed end, which
      // would keep a stale active receipt and prevent another meeting.
      return ended
    }
  }
  if (
    [
      'in_call_recording',
      'in_call_not_recording',
      'recording_permission_allowed',
      'recording_permission_denied',
      'breakout_room_entered',
      'breakout_room_left',
      'breakout_room_opened',
      'breakout_room_closed',
    ].includes(code)
  )
    return { state: 'active' }
  if (!data.status_changes.length || ['ready', 'joining_call', 'in_waiting_room'].includes(code))
    return { state: 'pending' }
  throw Error('Meeting status unavailable.')
}
