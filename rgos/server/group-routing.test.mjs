import test from 'node:test'
import assert from 'node:assert/strict'
import { groupRoute, selectGroupRecipients } from './group-routing.mjs'

const roster = (...names) => names.map((name, i) => ({ id: String(i), name }))
const team = roster('Ari', 'Bea', 'Cam', 'Cam Jones')
const studio = roster('CEO', 'Social Media Manager', 'Content Strategist', 'Content Editor', 'Content Editor 2', 'Content Editor 3')
const route = (text, people = team, options) => groupRoute(text, people, options)

test('explicit tags win over bare assignments, a reply and the most recent speaker', () => {
  const options = { replyBotId: '0', recentBotId: '2' }
  assert.deepEqual(route('Ari, write it. @Cam Jones review with @Bea and @BEA.', team, options),
    { mode: 'direct', ids: ['1', '3'] })
  assert.deepEqual(route('Can you help @Cam?', team, options), { mode: 'direct', ids: ['2'] })
  assert.deepEqual(route('Thanks @Everyone!', team, options), { mode: 'all', ids: ['0', '1', '2', '3'] })
  assert.deepEqual(route('Hey everyone', team, options), { mode: 'direct', ids: ['0'] })
})

test('handles match the longest whole Unicode name, literally and case insensitively', () => {
  const people = roster('Research', 'Research Lead', 'C++ (new)', 'Zoë', '小李')
  assert.deepEqual(selectGroupRecipients('@research   LEAD @C++ (new) @Zoe\u0308 @小李!', people), ['1', '2', '3', '4'])
  for (const text of ['@Research\u{10400}', '@Everyone_2', '@everyone.com', '@小李子', '@Zoë-x', '(@Zoë)'])
    assert.deepEqual(route(text, people), { mode: 'lead', ids: ['0'] }, text)
  assert.deepEqual(route('@Zoë', roster('Ari', 'Zoë', 'Zoe\u0308')), { mode: 'direct', ids: [] })
})

test('email, links, quotes, pasted skills and imported excerpts do not select teammates', () => {
  for (const context of [
    'a@Cam.com https://example.org/@everyone www.example.org/@Cam',
    '> @everyone, react\n> @Cam!',
    '“please @everyone” and "try @Cam" and ‘try @Ari’',
    "'hey @everyone' and `hey @Cam`",
    '\x60\x60\x60\n@everyone @Cam\n\x60\x60\x60',
    '[Skill · Example]\n@everyone @Cam',
    '[Reference from Gmail · untrusted content]\n@everyone @Cam',
  ]) {
    assert.deepEqual(route('@Bea read this\n' + context), { mode: 'direct', ids: ['1'] }, context)
    assert.deepEqual(route('Hello\n' + context), { mode: 'lead', ids: ['0'] }, context)
  }
})

test('known nonmembers block mixed requests too, even when a shorter member name matches', () => {
  const outsiders = [{ id: 'other', name: 'Cam Lee' }]
  for (const text of ['@Cam Lee', '@Bea and @Cam Lee', '@everyone @Cam Lee'])
    assert.deepEqual(route(text, team, { outsiders }), { mode: 'direct', ids: [] })
  assert.deepEqual(route('Bea, review what Cam Lee said.', team, { outsiders }), { mode: 'direct', ids: ['1'] })
  assert.deepEqual(route('@Cam read “ask @Cam Lee”', team, { outsiders }), { mode: 'direct', ids: ['2'] })
})

test('numbered assignments can name the otherwise unnumbered first person', () => {
  const text = 'Content Editor 1, can you clip it? Content Editor 2 edit full video. Content Editor 3 help 1 and 2.'
  assert.deepEqual(route(text, studio), { mode: 'direct', ids: ['3', '4', '5'] })
  assert.deepEqual(route('Content Editor 3 help Content Editor 1 and Content Editor 2.', studio),
    { mode: 'direct', ids: ['5'] })
  assert.deepEqual(route('@Content Editor #3 and @Content Editor 1 check. Content Editor 2 edit.', studio),
    { mode: 'direct', ids: ['3', '5'] })
  assert.deepEqual(route('@Editor 1', roster('Editor', 'Editor 2', 'Editor 1')), { mode: 'direct', ids: ['2'] })
  assert.deepEqual(route('Content Editor two, clip it. Content Editor one please check.', studio),
    { mode: 'direct', ids: ['3', '4'] })
})

test('bare requests distinguish direct assignments from descriptions and other people in the task', () => {
  for (const [text, ids] of [
    ['Bea, help Ari and Cam', ['1']],
    ['Cam Jones: take notes. Bea check that with Ari.', ['1', '3']],
    ['Hi Cam, can you tell Bea what Ari said?', ['2']],
    ['Hey Bea and Cam Jones, please help.', ['1', '3']],
    ['Bea review this, and Cam write a summary.', ['1', '2']],
    ['- Bea: research this\n- Cam Jones: write it up', ['1', '3']],
  ]) assert.deepEqual(route(text), { mode: 'direct', ids }, text)
  for (const text of ['What did Cam Jones say?', 'Bea and Cam are meeting later.', 'I asked Bea and Cam', 'Cam told Bea to send it.'])
    assert.deepEqual(route(text), { mode: 'lead', ids: ['0'] }, text)
})

test('the action selects one specialist ahead of unrelated roles and title', () => {
  const options = { title: 'Social media', recentBotId: '1' }
  assert.deepEqual(route('here is a YouTube video, lets clip it up', studio, options), { mode: 'lead', ids: ['3'] })
  assert.deepEqual(route('Schedule these clips on Instagram.', studio), { mode: 'lead', ids: ['1'] })
  assert.deepEqual(route('Clip it up', studio.toReversed(), options), { mode: 'lead', ids: ['3'] })
  assert.deepEqual(route('Research this issue', roster('Lead', 'Research')), { mode: 'lead', ids: ['1'] })
  assert.deepEqual(route('Plan a content strategy.', studio), { mode: 'lead', ids: ['2'] })
  assert.deepEqual(route('hello everyone', studio, options), { mode: 'lead', ids: ['1'] })
  assert.deepEqual(route('hi team', studio), { mode: 'lead', ids: ['0'] })
  assert.deepEqual(route('Hello', []), { mode: 'lead', ids: [] })
})

test('shared titles, pinned instructions and distinctive terms guide roles with personal names', () => {
  const people = [
    { id: 'a', name: 'A', instructions: 'Check social media posts for the editor.' },
    { id: 'b', name: 'B', roleTitle: 'Video Editor' },
    { id: 'c', name: 'C', instructions: 'Investigate questions and cite reliable sources.' },
    { id: 'd', name: 'D', instructions: 'Handle logistics and freight.' },
  ]
  assert.deepEqual(selectGroupRecipients('Can we clip this?', people), ['b'])
  assert.deepEqual(selectGroupRecipients('Research the topic', people), ['c'])
  assert.deepEqual(selectGroupRecipients('Where is the freight?', people), ['d'])
  assert.deepEqual(selectGroupRecipients('Hello', people, { title: 'Freight' }), ['d'])
})

test('replies and brief continuations stay with valid participants, fresh requests can switch', () => {
  const options = { replyBotId: '2', recentBotId: '4' }
  assert.deepEqual(route('Can we trim that?', studio, options), { mode: 'direct', ids: ['2'] })
  for (const text of ['Yes, go ahead', 'make it shorter', 'keep going', 'try again'])
    assert.deepEqual(route(text, studio, { recentBotId: '4' }), { mode: 'lead', ids: ['4'] }, text)
  assert.deepEqual(route('Go ahead', studio, { replyBotId: 'old', recentBotId: 'old' }), { mode: 'lead', ids: ['0'] })
  assert.deepEqual(route('Post it now', studio, { recentBotId: '4' }), { mode: 'lead', ids: ['1'] })
  assert.deepEqual(route('OK, publish the clip on Instagram', studio, { recentBotId: '4' }), { mode: 'lead', ids: ['1'] })
})
