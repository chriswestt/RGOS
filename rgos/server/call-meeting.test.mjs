// Offline contract tests. The proxy and signed asset transport are both fakes.
import test from 'node:test'
import assert from 'node:assert/strict'
import {
  normalizeMeeting,
  startMeeting,
  readMeeting,
  stopMeeting,
  validMeetingEndpoint,
} from './call-meeting.mjs'

const root = 'https://us-east-1.recall.ai/api/v1/bot/'
const bot = '1bc22fe7-536b-4867-b762-89eb5cfacc28'
const recording = '8be22c8c-dfc6-44a9-aa04-b9c433887ea6'
const get = root + bot + '/'
const leave = get + 'leave_call/'
const meet = 'https://meet.google.com/abc-defg-hij'
const teams = 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_MTZiNTE4YjM%40thread.v2/0'
const params = '?context=' + encodeURIComponent(JSON.stringify({ Tid: bot, Oid: recording }))
const signed =
  'https://recallai-production-bot-data.s3.amazonaws.com/_workspace-' +
  bot +
  '/recordings/' +
  recording +
  '/transcript/' +
  bot +
  '/transcript.json?X-Amz-Signature=fixture'
const make = (url = meet) => normalizeMeeting({ name: '  Mara 📝  ', url })
const status = (code) => ({ id: bot, status_changes: [{ code }] })
const ready = (url = signed) => ({
  ...status('done'),
  recordings: [
    {
      id: recording,
      media_shortcuts: {
        transcript: {
          status: { code: 'done' },
          data: { download_url: url, provider_data_download_url: 'https://else.invalid/never' },
        },
        video_mixed: { data: { download_url: 'https://else.invalid/never' } },
      },
    },
  ],
})
const line = (id, name, ...words) => ({
  participant: { id, name, email: 'other@example.invalid' },
  words: words.map((text) => ({ text })),
  other: 'hidden',
})
const never = () => assert.fail('No request should have been made')

test('accepts only direct Meet, Zoom and Teams meeting IDs and typed business context', () => {
  for (const url of [
    meet,
    'https://zoom.us/j/123456789',
    'https://us02web.zoom.us/j/12345678901',
    'https://teams.microsoft.com/meet/123456789',
    'https://teams.live.com/meet/103456789',
    'https://teams.cloud.microsoft/meet/1234567890123',
    teams,
    teams + params,
  ]) {
    const data = make(url)
    assert.equal(data.name, 'AI transcript - Mara')
    assert.equal(data.url, url)
    assert.match(data.disclosure, /24 hours/)
  }
  for (const url of [
    null,
    123,
    {},
    '',
    'http://meet.google.com/abc-defg-hij',
    meet + '\n',
    meet + '?authuser=0',
    meet + '#token',
    meet + '?next=https://example.invalid',
    'https://meet.google.com@else.invalid/abc-defg-hij',
    'https://evil/../' + meet,
    'https://meet.google.com:443/abc-defg-hij',
    'https://zoom.us/j/123456789?pwd=secret',
    'https://foo.zoom.us.example.invalid/j/123456789',
    'https://zoom.us/s/123456789',
    'https://teams.microsoft.com/meet/123456789?p=secret',
    teams + params + '&pwd=secret',
    teams + '?context=%',
    teams + '?context=null',
    teams + '?context=%7B%22Tid%22%3A%22secret%22%7D',
    teams + '?context=' + encodeURIComponent(JSON.stringify({ Tid: bot, Oid: recording, pass: 'secret' })),
    teams + '?context=' + 'x'.repeat(1024),
  ])
    assert.throws(
      () => make(url),
      (e) => e.expose && !e.message.includes('secret'),
    )
  assert.throws(() => normalizeMeeting({ name: 'password = private', url: meet }))
  assert.equal(normalizeMeeting({ name: '<🛠>', url: meet }).name, 'AI transcript - RGOS')
})

test('the proxy exposes only the three US East operations and validates before dispatch', async () => {
  for (const [method, url] of [
    ['POST', root],
    ['POST', leave],
    ['GET', get],
  ])
    assert.equal(validMeetingEndpoint(method, url), true)
  for (const [method, url] of [
    ['GET', root],
    ['POST', get],
    ['GET', leave],
    ['GET', get + '?a=b'],
    ['POST', leave + '#'],
    ['POST', leave + '../'],
    ['GET', get + '\n'],
    ['DELETE', get],
    ['GET', get.replace('us-east-1', 'eu-central-1')],
    ['POST', 'https://attacker.invalid/' + leave],
    ['POST', null],
  ])
    assert.equal(validMeetingEndpoint(method, url), false)
  for (const id of [bot + '#', bot + '\n', null, '../x', '', 1]) {
    await assert.rejects(readMeeting(id, never), /Invalid meeting ID/)
    await assert.rejects(stopMeeting(id, never), /Invalid meeting ID/)
  }
  await assert.rejects(startMeeting({ ...make(), url: meet + '?pwd=secret' }, never), /direct Google/)
  await assert.rejects(startMeeting({ ...make(), name: 'Hidden' }, never), /Review/)
  await assert.rejects(startMeeting({ ...make(), disclosure: 'changed' }, never), /Review/)
})

test('one meeting create request uses the reviewed name and destination with transcript-only recording and finite limits', async () => {
  const calls = []
  const plan = make(teams + params)
  const id = await startMeeting(plan, async (...args) => {
    calls.push(args)
    return { id: bot, secret: 'hidden' }
  })
  assert.equal(id, bot)
  assert.deepEqual(calls, [
    [
      'POST',
      root,
      {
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
      },
    ],
  ])
  for (const response of [null, {}, { id: bot, error: 'rejected' }, { id: 'bad/id' }])
    await assert.rejects(
      startMeeting(make(), async () => response),
      /unconfirmed/,
    )
  let attempts = 0
  await assert.rejects(
    startMeeting(make(), async () => {
      attempts++
      throw Error('simulated disconnect')
    }),
  )
  assert.equal(attempts, 1)
})

test('one irreversible leave request, no replay after ambiguous responses', async () => {
  for (const [reply, accepted] of [
    [null, true],
    [{}, true],
    [{ id: bot }, true],
    [{ id: recording }, false],
    [{ error: 'denied' }, false],
    [{ id: bot, error: 'denied' }, false],
    [undefined, false],
  ]) {
    const calls = []
    assert.equal(
      await stopMeeting(bot, async (...args) => {
        calls.push(args)
        return reply
      }),
      accepted,
    )
    assert.deepEqual(calls, [['POST', leave]])
  }
  let attempts = 0
  await assert.rejects(
    stopMeeting(bot, async () => {
      attempts++
      throw Error('simulated disconnect')
    }),
  )
  assert.equal(attempts, 1)
})

test('status refresh uses the matching receipt, newest status and only published transcripts', async () => {
  for (const [code, state] of [
    ['joining_call', 'pending'],
    ['in_waiting_room', 'pending'],
    ['in_call_recording', 'active'],
    ['in_call_not_recording', 'active'],
    ['call_ended', 'ended'],
    ['done', 'ended'],
    ['fatal', 'failed'],
  ]) {
    const data = status(code)
    data.status_changes.unshift({ code: 'in_waiting_room' })
    const out = await readMeeting(
      bot,
      async (...args) => {
        assert.deepEqual(args, ['GET', get])
        return data
      },
      never,
    )
    assert.deepEqual(out, { state })
  }
  for (const data of [
    null,
    {},
    status('strange'),
    { ...status('done'), id: recording },
    { ...status('done'), error: 'private' },
  ])
    await assert.rejects(
      readMeeting(bot, async () => data, never),
      /status unavailable/,
    )
  const data = ready()
  data.recordings[0].media_shortcuts.transcript.status.code = 'processing'
  assert.deepEqual(await readMeeting(bot, async () => data, never), { state: 'ended' })
})

test('speaker labels, line numbers and text only from a scoped, temporary media link', async () => {
  const rows = [line(2, 'Mara', 'Hello', 'there.'), line(4, null, 'Yes.\nNext.'), line(2, 'Mara', 'Great.')]
  const calls = []
  const result = await readMeeting(
    bot,
    async () => ready(),
    async (url, options) => {
      calls.push(url)
      assert.equal(options.credentials, 'omit')
      assert.equal(options.redirect, 'error')
      assert.equal(options.headers, undefined)
      assert.equal(options.referrerPolicy, 'no-referrer')
      assert(options.signal instanceof AbortSignal)
      return Response.json(rows)
    },
  )
  assert.deepEqual(calls, [signed])
  assert.deepEqual(result, {
    state: 'ended',
    transcript: '1. Speaker 1 (Mara): Hello there.\n2. Speaker 2: Yes. Next.\n3. Speaker 1 (Mara): Great.',
  })
  const long = await readMeeting(
    bot,
    async () => ready(),
    async () => Response.json([line(1, null, '😀'.repeat(8000))]),
  )
  assert(long.truncated && long.transcript.length <= 10000 && long.transcript.isWellFormed())
  const multi = ready()
  multi.recordings.push({ ...multi.recordings[0] })
  const bounded = await readMeeting(
    bot,
    async () => multi,
    async () => Response.json(rows),
  )
  assert.deepEqual(bounded, { ...result, truncated: true })
})

test('rejects unrelated hosts, unrelated recordings, redirects, oversize data and malformed transcripts', async () => {
  const changed = [
    signed.replace('https', 'http'),
    signed.replace('s3.amazonaws.com', 's3.amazonaws.com.invalid'),
    signed.replace('https://', 'https://account@'),
    signed.replace('amazonaws.com', 'amazonaws.com:7777'),
    signed.replace(recording, bot),
    signed.replace('/transcript/', '/video_mixed/'),
    signed.replace('transcript.json', 'video.mp4'),
    signed.replace('transcript.json', '../transcript.json'),
    signed + '#fragment',
    signed.split('?')[0],
    signed.replace('transcript.json', '%252e%252e/file.json'),
  ]
  let hits = 0
  for (const url of changed)
    assert.deepEqual(
      await readMeeting(
        bot,
        async () => ready(url),
        async () => {
          hits++
        },
      ),
      { state: 'ended' },
    )
  assert.equal(hits, 0)
  for (const fetcher of [
    () => Response.redirect('https://else.invalid'),
    () => new Response('[]', { headers: { 'Content-Length': '9999999' } }),
    () => new Response(' '.repeat(4194305)),
    () => Response.json({ private: 'secret' }),
    () => Response.json([{ words: [] }]),
    () => Response.json([line(1, 'Mara', 123)]),
    () => {
      throw Error(signed)
    },
  ])
    assert.deepEqual(await readMeeting(bot, async () => ready(), fetcher), { state: 'ended' })
})
