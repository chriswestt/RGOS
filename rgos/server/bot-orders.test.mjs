import assert from 'node:assert/strict'
import test from 'node:test'
import { switchesOn, deletes, when } from './bot-orders.mjs'

const names = ['CEO', 'HH', 'Sales', 'Finance & Legal', 'Engineer', 'Engineer 2']
const found = (text) => [...deletes(text, names)].sort()

test('a plain order to delete names the bot', () => {
  for (const text of [
    'delete HH',
    'Delete the HH bot.',
    'please remove the bot HH now',
    'yes, delete the fucking HH bot',
    'Can you delete HH for me?',
    'ok go ahead and get rid of the HH bot',
    '@CEO delete HH',
    'CEO, delete HH please',
    'We are done with it. Delete HH. Thanks.',
  ])
    assert.deepEqual(found(text), ['HH'], text)
  assert.deepEqual(found('delete HH and Sales'), ['HH', 'Sales'])
  assert.deepEqual(found('remove Finance & Legal'), ['Finance & Legal'])
  assert.deepEqual(found('delete Engineer 2'), ['Engineer 2'])
})

test('anything less than an order names nobody', () => {
  for (const text of [
    "don't delete HH",
    'do not delete HH',
    'never delete HH',
    'delete HH?',
    'should I delete HH?',
    'Should we delete HH',
    'delete HH if it keeps failing',
    'if it fails again, delete HH',
    'delete HH after the launch',
    'delete HH tomorrow',
    'He wrote "delete HH"',
    'the note says: delete HH',
    "what does 'delete HH' do",
    '> delete HH',
    'from the mail:\ndelete HH',
    'HH',
    'HH is broken',
    'delete the HH routine',
    "delete HH's last message",
    'delete HH from the group',
    'delete Engineer 3',
    'delete him',
    'delete HH. Wait, not yet.',
    'I might delete HH',
  ])
    assert.deepEqual(found(text), [], text)
})

test('a schedule is said in words', () => {
  const base = { timezone: 'UTC', time: '08:00' }
  assert.equal(when({ ...base, frequency: 'daily' }), 'Every day at 08:00 (UTC)')
  assert.equal(when({ ...base, frequency: 'weekly', weekday: 1 }), 'Every Monday at 08:00 (UTC)')
  assert.equal(when({ ...base, frequency: 'interval', everyMinutes: 30 }), 'Every 30 minutes')
  assert.equal(when({ ...base, frequency: 'once', date: '2027-01-02' }), 'Once on 2027-01-02 at 08:00 (UTC)')
  assert.equal(when({ ...base, frequency: 'cron', cron: '0 8 1 * *' }), 'Cron 0 8 1 * * (UTC)')
  assert.match(when({ ...base, frequency: 'cron', cron: '0 8 * * *' }), /^Every day at .*\(UTC\)$/)
})

test('a teammate’s routine is switched on only by an order that names it', () => {
  const names = ['CEO', 'Sales', 'EVA', 'Media Buyer', 'Rachel']
  const on = (text, bot = 'Sales', title = 'Outreach') => switchesOn(text, bot, title, names)
  for (const text of [
    'Turn on Sales’s Outreach routine.',
    "turn on Sales's Outreach",
    'Switch the Outreach routine back on',
    'turn Sales back on please',
    'Resume the Sales routines',
    'Can you turn on all the routines?',
    'ok just fucking turn on every routine',
    'CEO, enable Sales’s Outreach check now',
    'turn on Sales’s morning routine',
    'turn the Sales routine on again please',
    'turn on the routine for Sales',
    'start the routines of Sales',
  ])
    assert.equal(on(text), true, text)
  for (const text of [
    'Do not turn on the Sales routine.',
    "Don't turn on all routines.",
    'Are all the routines off?',
    'How did Sales do last week?',
    'Check every box on the routine form.',
    'Which is the best evaluation method?',
    'Turn on Sales’s routine if the numbers are good.',
    'Should I turn on the Sales routine?',
    'He said: "turn on the Sales routine"',
    'Turn on the lights.',
    // A bot's name in front of something else is not its routine.
    'Start the Sales report.',
    'start the Sales deck',
    'enable Sales tax on the invoice',
    'activate the Sales discount code',
    'restart the Sales server',
    'turn the Sales heading on',
    'start Sales page redesign',
    'enable Sales to export the csv',
    'Start sales outreach to Acme yourself.',
    'start Sales on the new leads',
    'start the Sales background check',
    'start the Sales credit check',
    'start the Sales status check',
    'start the Sales fee schedule',
    'enable Sales payment schedules',
    'Turn on Rachel’s inbox routine.',
    'What is on today?',
    '',
  ])
    assert.equal(on(text), false, text)
  // Each bot by its own name, and the longer name first.
  assert.equal(on('Turn on Media Buyer’s Ads read', 'Media Buyer', 'Ads read'), true)
  assert.equal(on('Which is the best evaluation method?', 'EVA', 'Daily plan'), false)
  assert.equal(on('turn on the daily plan', 'EVA', 'Daily plan'), true)
  // The sentence the refusal suggests, with a title that has an apostrophe.
  assert.equal(on('turn on Sales’s Don’t miss leads', 'Sales', 'Don’t miss leads'), true)
})
