import { createHmac, randomBytes } from 'node:crypto'

export const meetingReaders = ['googlemeet', 'zoom', 'fathom']
const meetRoot = 'https://meet.googleapis.com/v2/'
const zoomRoot = 'https://api.zoom.us/v2/'
const fathomRoot = 'https://api.fathom.ai/external/v1/'
const changed = 'This meeting or connection changed. Find meetings again and choose the correct date.'
const validResource = (name, parent) =>
  typeof name === 'string' &&
  name.startsWith(parent) &&
  /^[a-zA-Z0-9_-]{1,256}$/.test(name.slice(parent.length))
function stop(message) {
  throw Object.assign(Error(message), { expose: true })
}
function utc(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT/.test(value) || !Number.isFinite(Date.parse(value)))
    throw Error()
  return new Date(value).toISOString().slice(0, 19).replace('T', ' ') + ' UTC'
}
function rows(data, field) {
  if (data?.error || data?.errors || data?.code || !data || typeof data !== 'object' || Array.isArray(data))
    throw Error()
  // Empty repeated fields are omitted in Google Meet's protobuf JSON.
  if (data[field] === undefined && field !== 'meetings' && field !== 'items') return []
  if (!Array.isArray(data[field])) throw Error()
  return data[field]
}
function identifier(slug, query) {
  if (slug === 'fathom' && !query) return ''
  if (slug === 'zoom') {
    const number = query.replaceAll(/[ -]/g, '')
    if (/^[1-9]\d{8,10}$/.test(number)) return number
    stop('Enter a 9–11 digit Zoom meeting ID. Leave out links and passcodes.')
  }
  if (slug === 'googlemeet') {
    const match = query.match(/^(?:https:\/\/meet\.google\.com\/)?([a-z]{3}-[a-z]{4}-[a-z]{3})\/?$/i)
    if (match) return match[1].toLowerCase()
    stop('Enter a Google Meet code or direct meeting link without extra parameters.')
  }
  stop('Find meetings from the connected account without a search.')
}

// Resolve the link to an immutable space. A recurring meeting code is an
// alias, so it is never an instruction to open the most recent transcript.
// https://developers.google.com/workspace/meet/api/reference/rest/v2/conferenceRecords/list
async function meetDates(code, get) {
  const room = await get(meetRoot + 'spaces/' + code + '?fields=name,meetingCode')
  if (room?.error || room.meetingCode !== code || !validResource(room.name, 'spaces/'))
    stop('Could not verify this Meet space. Check the meeting code and account.')
  const params = new URLSearchParams({
    filter: 'space.name = "' + room.name + '"',
    pageSize: '10',
    fields: 'conferenceRecords(name,startTime,endTime,space)',
  })
  const page = await get(meetRoot + 'conferenceRecords?' + params)
  return rows(page, 'conferenceRecords')
    .slice(0, 10)
    .filter((row) => row?.endTime)
    .map((row) => {
      if (row.space !== room.name || !validResource(row.name, 'conferenceRecords/')) stop(changed)
      return { id: row.name, title: 'Google Meet', date: utc(row.startTime) }
    })
}

// https://developers.google.com/workspace/meet/api/reference/rest/v2/conferenceRecords.transcripts.entries/list
async function meetText(choice, get, item) {
  const base = choice.id + '/transcripts'
  const page = await get(meetRoot + base + '?pageSize=3&fields=transcripts(name,startTime,state)')
  const results = []
  for (const segment of rows(page, 'transcripts').slice(0, 3)) {
    if (!validResource(segment?.name, base + '/')) stop(changed)
    if (segment.state !== 'FILE_GENERATED') continue
    const date = utc(segment.startTime)
    const path = segment.name + '/entries'
    const response = await get(meetRoot + path + '?pageSize=100&fields=transcriptEntries(name,text)')
    const passages = []
    let length = 0
    for (const entry of rows(response, 'transcriptEntries').slice(0, 100)) {
      if (!validResource(entry?.name, path + '/') || typeof entry.text !== 'string') stop(changed)
      const text = entry.text.trim()
      if (!text) continue
      passages.push(text)
      length += text.length + 1
      if (length > 10000) break
    }
    if (passages.length)
      results.push(item('Meet transcript · ' + date, 'First 100 entries at most', passages.join('\n')))
  }
  if (!results.length)
    stop(
      'No readable transcript is ready in the first three segments. Check transcription, access and the meeting date.',
    )
  return results
}

// https://developers.zoom.us/docs/api/meetings/ (List past meeting instances,
// Get a meeting or webinar summary). The number is not an occurrence UUID.
async function zoomDates(number, get) {
  const data = await get(zoomRoot + 'past_meetings/' + number + '/instances')
  return rows(data, 'meetings')
    .map((row) => {
      if (typeof row?.uuid !== 'string' || !/^[A-Za-z0-9+/]{22}==$/.test(row.uuid)) stop(changed)
      return { id: row.uuid, title: 'Zoom meeting', date: utc(row.start_time) }
    })
    .sort((a, b) => b.date.localeCompare(a.date))
    .slice(0, 10)
}

async function zoomText(number, choice, get, item) {
  const uuid = encodeURIComponent(choice.id)
  const path = choice.id.startsWith('/') || choice.id.includes('//') ? encodeURIComponent(uuid) : uuid
  const result = await get(zoomRoot + 'meetings/' + path + '/meeting_summary')
  if (
    result?.error ||
    result?.code ||
    result.meeting_uuid !== choice.id ||
    result.meeting_id !== Number(number)
  )
    stop(changed)
  return summary(item, result.meeting_topic || choice.title, choice.date, result.summary_content)
}

function summary(item, title, date, body) {
  if (typeof body !== 'string' || !body.trim())
    stop('No meeting summary is available. Check that it was generated and that you have access.')
  return [item(title, date, date + '\n' + body.trim())]
}

// https://developers.fathom.ai/api-reference/meetings/list-meetings
// OAuth requires a separate GET for the selected recording's summary.
async function fathomDates(get, item) {
  const page = await get(fathomRoot + 'meetings')
  return rows(page, 'items')
    .slice(0, 10)
    .map((row) => {
      if (!Number.isSafeInteger(row?.recording_id) || row.recording_id < 1) stop(changed)
      const title = item(row.title || row.meeting_title || 'Fathom recording', '', '').title
      return { id: row.recording_id, title, date: utc(row.recording_start_time) }
    })
}

// Server-authenticated selections avoid storing a directory of recordings
// or accepting a provider ID from the browser. Check current access and the
// exact occurrence again before opening content. A restart invalidates picks.
export function createMeetingReader() {
  const secret = randomBytes(32)
  const sign = (...values) => createHmac('sha256', secret).update(JSON.stringify(values)).digest('base64url')
  return async ({ slug, query = '', selection }, connect, item) => {
    const id = identifier(slug, query.trim())
    if (selection !== undefined && (typeof selection !== 'string' || !/^[a-zA-Z0-9_-]{86}$/.test(selection)))
      stop(changed)
    const { account, get } = await connect()
    const scope = sign(slug, account, id)
    if (selection && !selection.startsWith(scope)) stop(changed)
    const records =
      slug === 'googlemeet'
        ? await meetDates(id, get)
        : slug === 'zoom'
          ? await zoomDates(id, get)
          : await fathomDates(get, item)
    const choices = records.map((row) => ({
      title: row.title,
      detail: row.date,
      selection: scope + sign(scope, row),
    }))
    if (new Set(records.map((row) => row.id)).size !== records.length) stop(changed)
    if (new Set(choices.map((row) => row.detail + row.title)).size !== records.length)
      stop('Two meetings have the same title and start time. Check them in the meeting app.')
    if (!selection) return { meetings: choices }
    const choice = records[choices.findIndex((row) => row.selection === selection)]
    if (!choice) stop(changed)
    if (slug === 'googlemeet') return { items: await meetText(choice, get, item) }
    if (slug === 'zoom') return { items: await zoomText(id, choice, get, item) }
    const result = await get(fathomRoot + 'recordings/' + choice.id + '/summary')
    if (
      result?.error ||
      result?.errors ||
      (result?.recording_id != null && result.recording_id !== choice.id)
    )
      stop(changed)
    return { items: summary(item, choice.title, choice.date, result?.summary?.markdown_formatted) }
  }
}
