import test from 'node:test'
import assert from 'node:assert/strict'
import { createIntegrations } from './integrations.mjs'
import { accountPage, accountsUrl } from './composio.fixture.mjs'

const base = 'https://backend.composio.dev/api/v3.1/tool_router/session'
const meet = 'https://meet.googleapis.com/v2/'
const zoom = 'https://api.zoom.us/v2/'
const fathom = 'https://api.fathom.ai/external/v1/'
const privateValue = 'hidden-detail'
const queries = { googlemeet: 'abc-defg-hij', zoom: '123 456 7890', fathom: '' }
const first = '2026-12-08T08:00:00Z'
const latest = '2026-12-13T08:00:00Z'
const uuid = '/AAAAAA//AAAAAiAiAiiAQ=='
const original = 'conferenceRecords/original'
const segment = original + '/transcripts/segment1'
const space = 'spaces/room1'
function fixtures() {
  return {
    googlemeet: [
      { name: space, meetingCode: 'abc-defg-hij' },
      {
        conferenceRecords: [
          { name: 'conferenceRecords/live', space, startTime: latest },
          { name: 'conferenceRecords/new', space, startTime: latest, endTime: '2026-12-13T09:00:00Z' },
          { name: original, space, startTime: first, endTime: '2026-12-08T09:00:00Z' },
        ],
      },
      {
        transcripts: [
          { name: original + '/transcripts/segment0', state: 'ENDED' },
          { name: segment, startTime: first, state: 'FILE_GENERATED', docsDestination: privateValue },
        ],
      },
      {
        transcriptEntries: [
          { name: segment + '/entries/a', text: 'Action items', participant: privateValue },
          { name: segment + '/entries/b', text: 'Review Tuesday.' },
        ],
        nextPageToken: privateValue,
      },
    ],
    zoom: [
      {
        meetings: [
          { uuid, start_time: first },
          { uuid: 'Vg8IdgluR5WDeWIkpJlElQ==', start_time: latest },
        ],
      },
      {
        meeting_id: 1234567890,
        meeting_uuid: uuid,
        meeting_host_email: privateValue,
        meeting_topic: 'Planning',
        summary_content: 'Review Tuesday.',
        next_steps: [privateValue],
      },
    ],
    fathom: [
      {
        items: [
          { title: 'Press', recording_start_time: latest, recording_id: 97 },
          {
            title: 'Budget',
            recording_start_time: first,
            recording_id: 32,
            share_url: privateValue,
            calendar_invitees: [privateValue],
          },
        ],
      },
      { summary: { markdown_formatted: 'Review Tuesday.' }, transcript: privateValue },
    ],
  }
}
function fixture(slug) {
  const calls = []
  const pinned = []
  const data = fixtures()[slug]
  const settings = { account: 'ca_owner', multiple: false }
  const user = 'owner'
  let count = 0,
    requests = 0
  const service = createIntegrations({
    env: { COMPOSIO_API_KEY: 'fixture', RGOS_COMPOSIO_USER_ID: user },
    async fetch(url, init) {
      requests++
      const body = init.body && JSON.parse(init.body)
      assert.equal(init.redirect, 'error')
      if (url.startsWith(accountsUrl))
        return Response.json(accountPage(url, init, user, slug, settings.account, settings.multiple))
      if (url === base && !body.proxy_execute.enable) return Response.json({ session_id: 'trs_catalog' })
      if (url === base + '/trs_catalog/toolkits?toolkits=' + slug)
        return Response.json({
          items: [
            {
              slug,
              name: slug,
              connected_account: { id: settings.account, user_id: user, status: 'ACTIVE' },
            },
          ],
        })
      if (url === base) {
        assert.deepEqual(body.toolkits, { enable: [slug] })
        assert.deepEqual(body.connected_accounts, { [slug]: [settings.account] })
        assert.equal(body.user_id, user)
        count = 0
        pinned.push('trs_meet' + pinned.length)
        return Response.json({
          session_id: pinned.at(-1),
          config: { user_id: user, connected_accounts: body.connected_accounts },
        })
      }
      assert.equal(url, base + '/' + pinned.at(-1) + '/proxy_execute')
      assert.equal(body.method, 'GET')
      assert.equal(body.toolkit_slug, slug)
      assert.equal(body.body, undefined)
      calls.push(body.endpoint)
      return Response.json({ status: 200, result_type: 'completed', data: data[count++] })
    },
  })
  const read = (extra = {}) => service.action({ action: 'read', slug, query: queries[slug], ...extra })
  const select = async () => (await read()).meetings.at(-1).selection
  return { read, select, calls, pinned, data, settings, requests: () => requests }
}

for (const slug of Object.keys(queries)) {
  const preflight = slug === 'googlemeet' ? 2 : 1
  test(
    slug + ' verifies the selected occurrence using a freshly pinned session before reading any content',
    async () => {
      const f = fixture(slug)
      const result = await f.read()
      assert.equal(f.calls.length, preflight)
      assert.equal(result.meetings.length, 2)
      assert.equal(result.meetings[1].detail, '2026-12-08 08:00:00 UTC')
      assert.doesNotMatch(
        JSON.stringify(result),
        /Review Tuesday|hidden-|ca_owner|trs_meet|original|conferenceRecords|AAAAAA/,
      )
      const { items } = await f.read({ selection: result.meetings[1].selection })
      assert.equal(items.length, 1)
      assert.match(items[0].text, /2026-12-08 08:00:00 UTC[\s\S]*Review Tuesday\./)
      assert.doesNotMatch(
        JSON.stringify(items),
        /hidden-|ca_owner|trs_meet|original|conferenceRecords|AAAAAA/,
      )
      assert.equal(f.pinned.length, 2)
      assert.deepEqual(f.calls.slice(preflight, preflight * 2), f.calls.slice(0, preflight))
      if (slug === 'googlemeet') {
        assert.equal(f.calls[0], meet + 'spaces/abc-defg-hij?fields=name,meetingCode')
        assert.equal(new URL(f.calls[1]).searchParams.get('filter'), 'space.name = "spaces/room1"')
        assert.deepEqual(f.calls.slice(4), [
          meet + original + '/transcripts?pageSize=3&fields=transcripts(name,startTime,state)',
          meet + segment + '/entries?pageSize=100&fields=transcriptEntries(name,text)',
        ])
        assert.match(items[0].text, /Action items\nReview Tuesday/)
      } else if (slug === 'zoom') {
        assert.equal(f.calls[0], zoom + 'past_meetings/1234567890/instances')
        assert.equal(
          f.calls.at(-1),
          zoom + 'meetings/' + encodeURIComponent(encodeURIComponent(uuid)) + '/meeting_summary',
        )
      } else {
        assert.equal(f.calls[0], fathom + 'meetings')
        assert.equal(f.calls.at(-1), fathom + 'recordings/32/summary')
      }
    },
  )
  test(
    slug + ' rejects stale, fabricated, changed-account and ambiguous selections before reading content',
    async () => {
      const f = fixture(slug)
      const selection = await f.select()
      await assert.rejects(
        f.read({ selection: selection.slice(0, -1) + (selection.at(-1) === 'A' ? 'B' : 'A') }),
        /changed/,
      )
      assert.equal(f.calls.length, 2 * preflight)
      f.settings.multiple = true
      await assert.rejects(f.read({ selection }), /one active/)
      f.settings.multiple = false
      f.settings.account = 'ca_replaced'
      await assert.rejects(f.read({ selection }), /changed/)
      assert.equal(f.calls.length, 2 * preflight)
      f.settings.account = 'ca_owner'
      if (slug === 'googlemeet') f.data[1].conferenceRecords.pop()
      if (slug === 'fathom') f.data[0].items[1].recording_id = 55
      if (slug === 'zoom') f.data[0].meetings[0].start_time = '2026-12-08T08:10:00Z'
      await assert.rejects(f.read({ selection }), /changed/)
      assert.equal(f.calls.length, 3 * preflight)
      const afterRestart = fixture(slug)
      await assert.rejects(afterRestart.read({ selection }), /changed/)
      assert.equal(afterRestart.calls.length, 0)
    },
  )
  test(slug + ' rejects arbitrary IDs, passcodes and injected requests before opening Composio', async () => {
    const f = fixture(slug)
    for (const input of [
      { query: 'https://zoom.us/j/1234567890?pwd=secret' },
      { query: 'https://meet.google.com@else.invalid/abc-defg-hij' },
      { query: 'spaces/test' },
      { query: '1/../../messages' },
      { query: 'abc-defg-hij?name=other' },
      { selection: '' },
      { selection: 'conferenceRecords/other' },
      { meetingId: '123' },
      { account: 'other' },
      { method: 'GET' },
      { endpoint: 'https://else.invalid' },
      { body: {} },
    ])
      await assert.rejects(f.read(input))
    assert.equal(f.requests(), 0)
  })
}

test('Meet rejects misbound spaces, records, unfinished transcripts, other entries and unsafe URLs', async () => {
  for (const update of [
    ([room]) => (room.name = 'spaces/../../members'),
    ([room]) => (room.meetingCode = 'abc-defg-alt'),
    ([, records]) => (records.conferenceRecords[2].space = 'spaces/else'),
    ([, , page]) => (page.transcripts[1].name = 'conferenceRecords/new/transcripts/segment1'),
    ([, , page]) => (page.transcripts[1].state = 'ENDED'),
    ([, , , entries]) => (entries.transcriptEntries[1].name = segment + '/entries/../other'),
  ]) {
    const f = fixture('googlemeet')
    const selection = await f.select()
    update(f.data)
    await assert.rejects(f.read({ selection }), (err) => err.expose && !err.message.includes('hidden-'))
    assert.ok(!f.calls.some((url) => url.includes('..') || url.includes('/new/')))
  }
})
test('Meet caps each transcription and labels truncated excerpts', async () => {
  const f = fixture('googlemeet')
  const selection = await f.select()
  f.data[3].transcriptEntries[0].text = 'x'.repeat(11000)
  const {
    items: [first],
  } = await f.read({ selection })
  assert.equal(first.truncated, true)
  assert.ok(first.text.endsWith('x'.repeat(10000)))
  assert.doesNotMatch(first.text, /Review Tuesday/)
})
test('wrong Zoom UUID, meeting number or Fathom recording cannot supply an excerpt', async () => {
  for (const [slug, update] of [
    ['zoom', { meeting_uuid: 'other' }],
    ['zoom', { meeting_id: 1234567899 }],
    ['zoom', { summary_content: null }],
    ['fathom', { recording_id: 37 }],
    ['fathom', { summary: null }],
  ]) {
    const f = fixture(slug)
    const selection = await f.select()
    Object.assign(f.data[1], update)
    await assert.rejects(f.read({ selection }), /changed|available/)
  }
})
test('indistinguishable recording rows require the owner to verify the meeting at its source', async () => {
  const f = fixture('fathom')
  const [a, b] = f.data[0].items
  a.recording_start_time = b.recording_start_time
  a.title = b.title
  await assert.rejects(f.read(), /same title/)
  assert.equal(f.calls.length, 1)
})
