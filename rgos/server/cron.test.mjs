import test from 'node:test'
import assert from 'node:assert/strict'
import { describe, next, parse } from './cron.mjs'

const zone = 'America/Los_Angeles'
function upcoming(expr, from, count, timezone = zone) {
  const found = []
  for (let at = Date.parse(from), i = 0; i < count; i++) {
    at = next(expr, timezone, at)
    found.push(new Date(at).toISOString().slice(0, 16) + 'Z')
  }
  return found
}
const utc = (text) => text.split(' ').map((item) => '2027-' + item + 'Z')

test('every imported schedule fires at the expected Pacific times', () => {
  // Monday 4 January 2027, 16:00 PST.
  const from = '2027-01-05T00:00Z'
  for (const [expr, expected] of [
    ['0 23 * * *', '01-05T07:00 01-06T07:00'],
    ['0 9 * * *', '01-05T17:00 01-06T17:00'],
    ['0 8-22/2 * * *', '01-05T02:00 01-05T04:00 01-05T06:00 01-05T16:00'],
    ['0 7 * * 1-5', '01-05T15:00 01-06T15:00 01-07T15:00 01-08T15:00 01-11T15:00'],
    ['30 7 * * 1-5', '01-05T15:30 01-06T15:30'],
    ['5 */4 * * *', '01-05T00:05 01-05T04:05 01-05T08:05'],
    ['15 8-20 * * 1-5', '01-05T00:15 01-05T01:15 01-05T02:15 01-05T03:15 01-05T04:15 01-05T16:15'],
    ['0 8-21 * * *', '01-05T01:00 01-05T02:00 01-05T03:00 01-05T04:00 01-05T05:00 01-05T16:00'],
    ['0 8-18 * * 1-5', '01-05T01:00 01-05T02:00 01-05T16:00'],
    ['0 8,20 * * *', '01-05T04:00 01-05T16:00 01-06T04:00'],
    ['0 8 1-3 * *', '02-01T16:00 02-02T16:00 02-03T16:00 03-01T16:00'],
    ['0 8 * * 1', '01-11T16:00 01-18T16:00'],
    ['0 6 * * *', '01-05T14:00 01-06T14:00'],
    ['30 6 * * *', '01-05T14:30 01-06T14:30'],
    ['*/30 * * * *', '01-05T00:30 01-05T01:00 01-05T01:30'],
    ['0 1,6,9 16 12 *', '12-16T09:00 12-16T14:00 12-16T17:00'],
  ])
    assert.deepEqual(upcoming(expr, from, expected.split(' ').length), utc(expected), expr)
  // Summer time is one hour closer to UTC.
  assert.deepEqual(upcoming('0 9 * * *', '2027-07-01T00:00Z', 1), utc('07-01T16:00'))
})

test('lists, ranges, steps, both Sundays and either restricted day', () => {
  assert.deepEqual(parse('1-10/3,50/4 1,3 * * *').minutes, [1, 4, 7, 10, 50, 54, 58])
  const from = '2027-01-05T00:00Z'
  assert.deepEqual(upcoming('0 8 * * 0', from, 2), upcoming('0 8 * * 7', from, 2))
  assert.deepEqual(upcoming('0 8 * * 7', from, 1), utc('01-10T16:00'))
  // The 6th (a Wednesday) or any Friday.
  assert.deepEqual(upcoming('0 8 6 * 5', from, 3), utc('01-06T16:00 01-08T16:00 01-15T16:00'))
})

test('a skipped spring time waits and a repeated autumn time fires once', () => {
  assert.deepEqual(upcoming('30 2 * * *', '2027-03-13T11:00Z', 2), utc('03-15T09:30 03-16T09:30'))
  assert.deepEqual(upcoming('*/30 * * * *', '2027-03-14T09:00Z', 2), utc('03-14T09:30 03-14T10:00'))
  assert.deepEqual(upcoming('30 1 * * *', '2027-11-07T00:00Z', 2), utc('11-07T08:30 11-08T09:30'))
  // Starting inside the repeated hour must not fire its second copy.
  assert.deepEqual(upcoming('30 1 * * *', '2027-11-07T09:00Z', 1), utc('11-08T09:30'))
})

test('leap days and yearly times skipped in spring wait for the next real date', () => {
  assert.deepEqual(upcoming('0 9 29 2 *', '2096-02-29T09:00Z', 1, 'UTC'), ['2104-02-29T09:00Z'])
  assert.deepEqual(upcoming('30 2 14 3 *', '2026-03-15T00:00Z', 1), ['2028-03-14T09:30Z'])
})

test('other time zones use their own clock', () => {
  const from = '2027-03-27T00:00Z'
  assert.deepEqual(upcoming('0 9 * * *', from, 2, 'Europe/Berlin'), utc('03-27T08:00 03-28T07:00'))
})

test('results are whole minutes strictly after the start, or an error', () => {
  const at = Date.parse('2027-01-05T17:00Z')
  assert.equal(next('0 9 * * *', zone, at - 1), at)
  assert.equal(next('0 9 * * *', zone, at), at + 86400000)
  assert.throws(() => next('0 0 31 2 *', zone, at), /no matching time/)
})

test('invalid expressions explain what to fix', () => {
  for (const [expr, message] of [
    ['0 0 9 * * *', /five fields/],
    ['', /five fields/],
    [undefined, /five fields/],
    ['@daily', /five fields/],
    ['0 9 * JAN *', /month field/],
    ['0 9 * * MON', /day of week field/],
    ['60 * * * *', /between 0 and 59/],
    ['0 24 * * *', /between 0 and 23/],
    ['0 0 0 * *', /between 1 and 31/],
    ['0 0 * 13 *', /between 1 and 12/],
    ['0 0 * * 8', /between 0 and 7/],
    ['*/0 * * * *', /step/],
    ['0 9-8 * * *', /smaller/],
    ['1,,2 * * * *', /minute field/],
  ])
    assert.throws(() => parse(expr), { message })
})

test('describe uses short English for common shapes', () => {
  for (const [expr, text] of [
    ['0 9 * * *', 'Every day at 9:00 AM'],
    ['0 7 * * 1-5', 'Weekdays at 7:00 AM'],
    ['0 8-22/2 * * *', 'Every 2 hours from 8 AM to 10 PM'],
    ['*/30 * * * *', 'Every 30 minutes'],
    ['0 8 * * 1', 'Mondays at 8:00 AM'],
    ['0 8,20 * * *', 'Every day at 8:00 AM and 8:00 PM'],
    ['0 8 1-3 * *', 'Custom schedule (0 8 1-3 * *)'],
    ['nonsense', 'Custom schedule (nonsense)'],
  ])
    assert.equal(describe(expr), text)
})

test('a thousand calls finish well under a second', () => {
  const started = performance.now()
  for (let i = 0; i < 1000; i++) next('0 8-22/2 * * *', zone, Date.parse('2027-01-05T00:00Z') + i * 3600000)
  assert.ok(performance.now() - started < 900)
})
