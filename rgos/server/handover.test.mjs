import assert from 'node:assert/strict'
import test from 'node:test'
import { handedTo, takesBack } from './handover.mjs'
import { refusals, unclear, wide } from './handover.fixture.mjs'

const names = [
  'CEO', 'CTO', 'Engineer 2', 'CMO', 'Sales', 'Rachel', 'Client Success', 'Agency Client Success', 'EVA', 'Finance & Legal',
  'Media Buyer', 'UGC Manager', 'Content Strategist', 'Social Media Manager', 'Content Editor', 'Content Editor 2', 'Content Editor 3',
]
const roster = names.map((name) => ({ id: name, name }))
const all = names.filter((name) => name !== 'CEO').sort()
const who = (text, reply, self = 'CEO') => [...handedTo(text, roster, self, reply)].sort()

test('a question, a plan, a draft or talk about teammates opens nothing', () => {
  // The owner's message that made build 57 message EVA.
  const plan = `Hey, looks like we're active. We made all the fucking changes, and we are looking good!

Based on all of your context and where we are currently, we need to figure out exactly how we can really, really transfer everything over to RGOS instead of the old Grokbot. All the connections that you're missing and anything that we need to do, I want to make sure we can get done by today.

For example, Rachel being in the DMs needs to switch over, along with anything the other agents are currently doing, all the routine setup, and all of that.`
  for (const text of [
    plan,
    'I just asked the CEO a question, and for some fucking reason, it notified Eva #1.',
    'What is EVA working on?',
    'How is Rachel doing with the DMs?',
    'Why did you message EVA?',
    'Did you ask Sales about it?',
    'did you ask sales about it',
    'Have you seen what Rachel sent?',
    'Give me a plan for the team.',
    'Which agents are missing keys?',
    'Get this done today. Rachel is still on Grok.',
    'Send the invoice to the client.',
    'Move everything to RGOS and make sure Rachel works.',
    'Should I message the team or wait until Monday?',
    'should i message the team or wait until monday',
    'Have Rachel and Sales finished the migration yet?',
    'have rachel and sales finished the migration yet',
    'Do we have everyone connected?',
    'What did @Rachel say?',
    "I need you to give me a plan to move everything off Grokbot. We already have Rachel in the DMs and Sales has the leads. How do we get the other bots up and running without breaking anything? Don't message anybody yet.",
    'Get sales by channel for last week.',
    "Get the UGC files and use Rachel's last email as a template.",
    'Send the team report to me only.',
    'Send it to the sales page.',
    'Just read the last message Rachel sent me.',
    'Don’t send it. Just draft a message to the team.',
    'Write a DM to Sales for me to review.',
    'Rachel said “message the team”. What do you think?',
    'Rachel said she would finish it and message the team.',
    'Do not send a message. Draft this for me: “@Rachel please set it up.”',
    'Don t message the team.',
    'Do not\nmessage the team.',
    "Don't message EVA.",
    'Never ask Rachel for anything',
    "Tell Rachel to post the report. Actually, don't message anyone.",
    'Tell EVA to book it. Never mind.',
    'Tell Engineer 3 to fix it.',
    "Don't, under any circumstances, message the team.",
    'Give me a draft to send to the team.',
    'Check if I already sent that to the team.',
    'Check with me before you send it to the team.',
    'have all the bots set up their routines yet',
    'have the bots actually started working yet',
    'have all the agents already switched to RGOS',
    'Message everyone in this chat.',
    'I need everyone to be on RGOS by Friday',
    'Before you tell Sales, check with me.',
    'If I say yes tomorrow, tell the team.',
    'We need to tell the team at some point',
    'Tell me what Rachel is doing',
    'Send me the numbers from Sales',
    'Give me the list of all the bots',
    'What should I tell EVA?',
    'Show me how to message the team',
    'Did the sales agent ever give me all the messages that we sent',
    'I just worked with the sales agent to change all the copy',
    'Okay why are you the one scheduling the Reels? Shouldn’t it be the social media manager doing that?',
    'We should tell the team at some point',
    'You can tell the team is tired',
    'Make sure Rachel has access without messaging her',
    'Make sure the bots have that but do not message them',
    'Yes',
    '',
  ])
    assert.deepEqual(who(text), [], text)
})

test('an order opens it for exactly the teammates it names', () => {
  for (const [text, expected] of [
    ['Tell EVA to set up her morning brief.', ['EVA']],
    ['tell eva to do it', ['EVA']],
    ['Bro, tell Eva to set up all of her routines right now.', ['EVA']],
    ['Fucking tell Eva to do her job', ['EVA']],
    ['Go tell Eva', ['EVA']],
    // His own words from December, when he did want work passed on.
    ['have CTO deploy Documenso on the Twenty CRM server', ['CTO']],
    ['just ask the CMO', ['CMO']],
    ['All right, have the social media manager schedule both of those for trial reels tomorrow with our caption.', ['Social Media Manager']],
    ['Okay send them to the social media manager and have them post it by tomorrow, all 14 of them', ['Social Media Manager']],
    ["Okay yeah, just ask the CMO and make sure that we're sending that video in one of the emails", ['CMO']],
    ["So give that playbook to the CTO and see where we're missing, what we're failing on", ['CTO']],
    ['- Add it to the free course resources.\n- Tell the bots that this is my referral link.', all],
    ['I need to get all the bots up to date on what they missed', all],
    ['I just connected you to VidIQ so make sure all the bots have that.', all],
    ['And we can have the CMO write the copy for them', ['CMO']],
    ['make sure all the bots have that', all],
    ["you'll send this all to the social media manager", ['Social Media Manager']],
    ['Yeah pass this convo to the media buyer', ['Media Buyer']],
    ['you can ask the CMO and the CTO for help', ['CMO', 'CTO']],
    ['get all the bots up to date on what they missed', all],
    ['I think we should have the CTO build it out', ['CTO']],
    ['relay this to the other agents', all],
    ['Ask your teammate Rachel what 17 times 23 is, then tell me their answer.', ['Rachel']],
    ['Okay cool, have Rachel take over the DMs.', ['Rachel']],
    ['Yeah message Sales and tell them to switch over', ['Sales']],
    ['So basically, I want you to tell Eva to do it', ['EVA']],
    ['Alright, tell everyone we are live on RGOS.', all],
    ['Tell the content editor to make 3 reels and tell the social media manager to post them', ['Content Editor']],
    ['Can you tell EVA to set up her brief?', ['EVA']],
    ['ask Rachel and Sales what they need', ['Rachel', 'Sales']],
    ['Have Rachel, Sales and EVA create their routines', ['EVA', 'Rachel', 'Sales']],
    ['Can you get the social media manager to post this?', ['Social Media Manager']],
    ['Hand this over to Rachel', ['Rachel']],
    ['Give the reel to Content Editor 2', ['Content Editor 2']],
    ['Give Rachel the list.', ['Rachel']],
    // Left shut on purpose: the bot asks, and a yes opens it.
    ['Check the ad budget with finance.', []],
    ['I want EVA to book the flight', []],
    ['@Rachel please switch over', ['Rachel']],
    ['Message the whole team about Friday', all],
    ['Tell all the bots to stop posting', all],
    ['Do not message Sales, but tell EVA', ['EVA']],
    ["Don't message Sales, BUT tell EVA.", ['EVA']],
    ['Rachel is behind. Tell her to catch up.', []],
    ['Tell EVA not to post today', ['EVA']],
    ['Tell the team except Sales to pause.', all.filter((name) => name !== 'Sales')],
    ["Tell Rachel and Sales to switch but don't message Sales until tomorrow.", ['Rachel']],
    ['Have Rachel send her report to the team. Do not contact anyone else.', ['Rachel']],
    ['Tell Rachel to send the deck to Sales.', ['Rachel']],
    ['Tell the CTO to message the team when the fix ships.', ['CTO']],
    ['Ask Rachel if I should message everyone.', ['Rachel']],
    ['Just ask Rachel, not Sales. Tell her to take over.', ['Rachel']],
    ['Message Rachel only. Ask her to take over from Sales.', ['Rachel']],
    ['Tell the bot named EVA to stop.', ['EVA']],
    ['Tell Content Editor two to cut the first minute.', ['Content Editor 2']],
    ['Tell Content Editor #2 to export.', ['Content Editor 2']],
    ["I don't care how, just fucking tell EVA to sort it.", ['EVA']],
    ['I can’t join, so tell the CTO to start without me.', ['CTO']],
    ['Loop Rachel in on the launch.', ['Rachel']],
    ['Tell only Rachel to post.', ['Rachel']],
    ['Forward to EVA.', ['EVA']],
    ["Don't forget to tell EVA.", ['EVA']],
    ['Bro just tell the damn team to post', all],
    ['Send a message to the team', all],
    ['Pull the numbers, then send them to Sales', ['Sales']],
    ['Send this to Sales and Rachel please', ['Rachel', 'Sales']],
    ['Hey can you ask Rachel to check the DMs? Thanks', ['Rachel']],
    ['Let EVA know I am running late', ['EVA']],
    ['Tell Finance and Legal and Sales to sign off.', ['Finance & Legal', 'Sales']],
    ['Mesage Rachel right now.', ['Rachel']],
    ['Get the numbers and tell Sales.', ['Sales']],
  ])
    assert.deepEqual(who(text), expected, text)
  assert.deepEqual(who("@Content Editor 2 what's in the queue?", '', 'Content Editor 2'), [])
})

test('a yes opens only what the bot offered in its last question', () => {
  const offer = 'Rachel is ready. Want me to tell **EVA** and Sales to switch?'
  for (const [text, expected] of [
    ['Yes, do it', ['EVA', 'Sales']],
    ['go', ['EVA', 'Sales']],
    ['Yes, please.', ['EVA', 'Sales']],
    ['@CEO yes, go ahead.', ['EVA', 'Sales']],
    ['Yes, do that. I’m going to be offline for the next couple of hours, so make sure you leave me a note here when everything is done.', ['EVA', 'Sales']],
    ['Yes, but not Sales.', ['EVA']],
    ['Yes, but only EVA.', ['EVA']],
    ['Tell them to do it tomorrow', ['EVA', 'Sales']],
    ['No', []],
    ['No, cancel it.', []],
    ['Forget it', []],
    ['Please wait.', []],
    ['Okay, hold off.', []],
    ['Go back to the first slide.', []],
    ["ok but don't message anyone", []],
    ['Yes, but not yet', []],
    ['Yes, but not until I approve', []],
    ['Yes. Only EVA.', ['EVA']],
    ['Yes. No, wait.', []],
    ['Yes. Actually no', []],
    ['Yes?', []],
    ['What’s on my calendar?', []],
    ['Thanks, what else is open?', []],
  ])
    assert.deepEqual(who(text, offer), expected, text)
  for (const reply of [
    'EVA is on the brief. Should I look at her log?',
    'If we do this, we’ll need to message the team. Want me to show you the timeline?',
    'Want me to tell EVA? Or is something else more urgent?',
    'Should it go out at 7am?',
  ])
    assert.deepEqual(who('Yes.', reply), [], reply)
  assert.deepEqual(who('Yes.', 'We should message the team eventually. Want me to tell EVA to switch?'), ['EVA'])
})

test('messages that once opened it too far stay shut', () => {
  const wrong = []
  const check = (kind, [out, text], found) => {
    const names = out === 'ALL' ? all : out === 'ALL except Rachel' ? all.filter((name) => name !== 'Rachel') : out.split('+')
    const over = found.filter((name) => names.includes(name))
    if (over.length) wrong.push([kind, over.length > 5 ? 'ALL' : over.join('+'), text])
  }
  for (const row of wide) check('order', row, who(row[1]))
  for (const row of refusals) check('answer', row, who(row[1], 'Want me to tell EVA and Sales to switch?'))
  for (const row of unclear) check('offer', row, who('Yes', row[1]))
  assert.deepEqual(wrong, [])
  // A cancellation counts however far down it is, and a text too long to read opens nothing.
  const long = 'Tell EVA to post this.\n' + 'Weekly sales were up 10% across both channels. '.repeat(175)
  assert.deepEqual(who(long + "\nActually, don't message anyone."), [])
  assert.deepEqual(who('Tell EVA to post this.' + ' x'.repeat(12000)), [])
})

test('odd names, an empty team and very long text stay safe and quick', () => {
  assert.deepEqual([...handedTo('Tell C++ (new) to go', [{ id: 'x', name: 'C++ (new)' }], 'y')], ['x'])
  assert.deepEqual([...handedTo('Tell EVA to go', [], 'y')], [])
  // A name that holds a word such as "team" means that bot alone.
  const lead = [...roster, { id: 'Team Lead', name: 'Team Lead' }]
  assert.deepEqual([...handedTo('Tell Team Lead to pause.', lead, 'CEO')], ['Team Lead'])
  // In a group, everyone is the group.
  assert.deepEqual([...handedTo('Message everyone in this chat.', roster, 'CEO', '', ['CEO', 'EVA'])], ['EVA'])
  const at = performance.now()
  for (const n of [24, 400]) handedTo('have ' + 'the bots and '.repeat(n) + 'the bots finished', roster, 'CEO')
  for (const text of ['give '.repeat(8000), 'a '.repeat(20000), 'A' + ' '.repeat(32000) + 'B', '@EVA '.repeat(6400), 'send it to '.repeat(4000), 'tell eva and '.repeat(3000), 'have '.repeat(9000), 'a, '.repeat(9000)])
    handedTo(text, roster, 'CEO', text + '?')
  assert.ok(performance.now() - at < 1500, String(performance.now() - at))
})

test('"him" is the one teammate the owner last named', () => {
  const earlier = ['I literally just gave it to the media buyer', 'look in the chat with the media buyer then']
  const after = (text, before = earlier, reply = '', self = 'CTO') => [...handedTo(text, roster, self, reply, undefined, before)].sort()
  for (const text of ['Or ask him, or do something', 'ask her to send it over', 'message them about it'])
    assert.deepEqual(after(text), ['Media Buyer'], text)
  for (const text of ["don't ask him", 'ask him only after I give the green light', 'should I ask him?', 'ask him. actually, hold off', 'Draft this: ask him', 'He wrote "ask him"', 'Yes'])
    assert.deepEqual(after(text), [], text)
  assert.deepEqual(after('ask him', ['Sales and Rachel both have it']), [])
  assert.deepEqual(after('ask him', ['the media buyer has it', 'Sales and Rachel both saw it']), [])
  assert.deepEqual(after('ask him', ['Sales has it', 'the media buyer has it now', 'look again']), ['Media Buyer'])
  assert.deepEqual(after('ask him', ['tell everyone we are live']), [])
  assert.deepEqual(after('then ask him', [], 'Media Buyer used the key at 4:35 PM. I cannot read that chat.'), ['Media Buyer'])
  assert.deepEqual(after('then ask him', [], 'Media Buyer gave the key to Sales.'), [])
  assert.deepEqual(after('ask him', []), [])
  // Never the bot that is answering.
  assert.deepEqual(after('ask him', earlier, '', 'Media Buyer'), [])
  assert.deepEqual(after('ask him', ['Sales has it', 'CTO, look at this']), ['Sales'])
  // A name in this message, or an offer, comes before an earlier one.
  assert.deepEqual(after('ask Sales'), ['Sales'])
  assert.deepEqual(after('Rachel is behind. Tell her to catch up.'), [])
  assert.deepEqual(after('ask him', earlier, 'Want me to tell EVA to switch?'), ['EVA'])
  // Someone else may be meant: a person named in this message, or an order that is not its opening.
  for (const text of ['John from the bank called. Tell him I said no', 'Dave wants the file. Send him the file', 'My dad is sick. Call the doctor and ask him about it', 'Call the doctor and ask him about it'])
    assert.deepEqual(after(text, ['thanks Sales']), [], text)
  // Named to be left out is not named to be asked.
  for (const said of ['never message Sales again', 'do not involve Sales', 'stop pinging Sales about this', 'leave Sales out of this', 'keep the media buyer out of it', 'do it without Sales', 'handle it without the media buyer'])
    assert.deepEqual(after('ask him', [said]), [], said)
  for (const said of ['leave it to Sales', 'keep Sales posted', 'Sales is out today', 'without delay, Sales has it'])
    assert.deepEqual(after('ask him', [said]), ['Sales'], said)
  assert.deepEqual(after('ask him', ["the media buyer didn't save it"]), ['Media Buyer'])
  assert.deepEqual(after('so just ask him then'), ['Media Buyer'])
  // The way he really says it.
  for (const text of ['Or just fucking ask him, or do anything, God!', 'fucking ask him', 'go ask him', 'ask him already', 'can you ask him', 'bro just ask him then'])
    assert.deepEqual(after(text), ['Media Buyer'], text)
  for (const text of ["don't fucking ask him", 'ask him then hold off', 'God I hate it when people ask him'])
    assert.deepEqual(after(text), [], text)
  assert.deepEqual(after('God, just message Rachel already', []), ['Rachel'])
  assert.deepEqual(after('Jesus, tell Sales to fix it', []), ['Sales'])
  assert.deepEqual(after('God I hate when people message Rachel', []), [])
  // A leading "or" is an order only when it points back at someone.
  assert.deepEqual(after('Or tell Sales'), [])
})

const offerEva = 'Want me to tell EVA to switch?'

test('a correction that opens a sentence is part of the order, and "first" is sequencing', () => {
  for (const [text, expected] of [
    ['ask Rachel first', ['Rachel']],
    ['ask Rachel first then post it', ['Rachel']],
    ['tell EVA first', ['EVA']],
    ['actually ask Rachel', ['Rachel']],
    ['actually fucking ask Rachel first', ['Rachel']],
    ['no ask Rachel', ['Rachel']],
    ['no, ask Rachel', ['Rachel']],
    ['no wait, ask Rachel', ['Rachel']],
    ['no wait ask Rachel instead', ['Rachel']],
    ['wait ask Rachel', ['Rachel']],
    ['nah ask Rachel', ['Rachel']],
    ['hold on, tell EVA to pause it', ['EVA']],
    ['scratch that, ask Rachel', ['Rachel']],
    ['never mind, just ask Sales', ['Sales']],
    ['forget that. ask Sales', ['Sales']],
    ['ask Rachel instead', ['Rachel']],
  ]) {
    assert.deepEqual(who(text), expected, text)
    // The correction also drops what came before: an offer, or an earlier sentence.
    assert.deepEqual(who(text, offerEva), expected, text + ' / offer')
  }
  for (const [text, expected] of [
    ['no wait, ask Rachel', ['Rachel']],
    ['tell EVA to post it. no wait, ask Rachel', ['Rachel']],
    ['Tell EVA. Actually no, ask Sales', ['Sales']],
    ["don't message anyone. actually ask Rachel", ['Rachel']],
    ['ask Sales. forget that. ask Rachel first', ['Rachel']],
    ['tell EVA to post it. actually tell her to hold it', ['EVA']],
  ])
    assert.deepEqual(who(text), expected, text)

  const earlier = ['I literally just gave it to the media buyer', 'look in the chat with the media buyer then']
  const after = (text, reply = '') => [...handedTo(text, roster, 'CTO', reply, undefined, earlier)].sort()
  for (const text of ['actually ask him', 'no wait ask him', 'ask him first', 'no just fucking ask him', 'no. ask him', 'ask him instead']) {
    assert.deepEqual(after(text), ['Media Buyer'], text)
    assert.deepEqual(after(text, offerEva), text === 'ask him first' ? ['EVA'] : ['Media Buyer'], text + ' / offer')
  }
  // He turned the offer down, so "him" is not the one it offered.
  for (const text of ['no ask him', 'ask him instead'])
    assert.deepEqual([...handedTo(text, roster, 'CTO', offerEva)], [], text)
})

test('the same in his own rush: swearing, typos, run-ons', () => {
  for (const [text, expected] of [
    ['bro no ask Rachel', ['Rachel']],
    ['no no no ask Rachel', ['Rachel']],
    ['nah fuck that, ask Rachel', ['Rachel']],
    ['wtf no, ask Rachel first and then send it', ['Rachel']],
    ['scratch that shit, ask Sales', ['Sales']],
    ['actualy ask rachel frist', ['Rachel']],
    ['Actually. Ask Rachel.', ['Rachel']],
    ['wait wait wait ask rachel', ['Rachel']],
    ['I changed my mind, ask Sales', ['Sales']],
    ['tell EVA to book it and then... no wait, tell Sales', ['Sales']],
    ['Rachel is useless. no, ask Sales', ['Sales']],
    ['no wait, give it to Rachel instead', ['Rachel']],
    ['no send it to Rachel first', ['Rachel']],
    ['ask Rachel first, no excuses', ['Rachel']],
    ['tell Rachel the answer is no', ['Rachel']],
    ['ask Rachel and then actually no', []],
    ['ask Rachel but wait', []],
    ['ask Rachel but actually dont', []],
    ['ask Rachel. nvm', []],
    ['ask Rachel, jk', []],
    ['ask Rachel, actually wait, let me think', []],
    ['tell EVA, on second thought no', []],
    ['no wait ask Rachel but not yet', []],
    ['actually ask Rachel nah', []],
    ['wait until I say, then ask Rachel', []],
    ['no one asked you to ask Rachel', []],
    ['no need to ask Rachel', []],
    ['no more asking Rachel', []],
    ['the guy said:\nno, ask Rachel', []],
  ])
    assert.deepEqual(who(text), expected, text)
})

test('a correction after an order takes it back, and a correction is not an order', () => {
  for (const text of [
    'ask him. actually, hold off',
    'ask Rachel, actually no',
    'ask Rachel actually no',
    'ask Rachel... wait no',
    'tell EVA. no wait',
    'ask Rachel, never mind',
    'ask him then hold off',
    'ask Rachel, no',
    'ask Rachel, nah',
    'ask Rachel. nah',
    'ask Rachel. oh wait no',
    'ask Rachel, wait',
    'ask Rachel, actually',
    'ask Rachel, no wait',
    'ask Rachel, no, I will do it',
    "ask Rachel, actually I'll do it myself",
    'ask Rachel but actually no',
    'ask Rachel, no ask Sales',
    'ask me first',
    'check with me first',
    'run it by me first',
    'show me first',
    'ask Rachel but show me first',
    'ask Rachel only after I give the green light',
    'ask Rachel first if I approve',
    'once I confirm, ask Rachel first',
    "don't ask Rachel first",
    'never ask Rachel first',
    "actually don't ask Rachel",
    "no don't tell EVA",
    "wait don't message Sales",
    "no wait, don't ask Rachel",
    "hold on don't ping him",
    'should I ask Rachel first?',
    'actually, should we ask Rachel?',
    'wait, did you ask Rachel?',
    'no, ask Rachel?',
    'no',
    'wait',
    'actually',
    'no wait',
    'hold on',
    'scratch that',
    'actually Rachel said ask Sales',
    'I asked Rachel first',
    'he asked Rachel first',
    'first draft: ask Rachel',
    'He wrote "actually ask Rachel"',
    "ask Rachel? actually I'll do it myself",
    "actually I'll ask Rachel myself",
    'Draft this:\nno, ask Rachel',
    'no wait, ask Rachel once I confirm',
    'tell EVA. no wait, ask Rachel only if I approve',
    'ask Rachel. scratch that, ask him',
    'ask Rachel. no, ask him',
  ]) {
    assert.deepEqual(who(text), [], text)
    assert.deepEqual(who(text, offerEva), [], text + ' / offer')
  }
  // Legit words that only look like taking it back.
  for (const [text, expected] of [
    ['tell EVA, no rush', ['EVA']],
    ['tell EVA to wait', ['EVA']],
    ['tell EVA to reply yes or no', ['EVA']],
    ['tell Sales to wait, no exceptions', ['Sales']],
    ['ask Rachel what she actually thinks', ['Rachel']],
    ['tell EVA, wait for the file', ['EVA']],
  ])
    assert.deepEqual(who(text), expected, text)
})

test('his order said again, a swap of teammates, and "before" for the bot\'s own steps', () => {
  for (const [text, expected] of [
    ['bro I said ask Rachel', ['Rachel']],
    ['no I said ask rachel', ['Rachel']],
    ['I told you to ask Rachel', ['Rachel']],
    ['like I said, ask Rachel', ['Rachel']],
    ['I literally just said tell EVA', ['EVA']],
    ['I already told you, message Sales', ['Sales']],
    ["no don't ask Rachel, tell EVA", ['EVA']],
    ['not Rachel, ask Sales', ['Sales']],
    ["don't bother Rachel with it, just ask EVA", ['EVA']],
    ["ask Rachel. don't ask Rachel, tell EVA", ['EVA']],
    ["tell Sales. don't ask Rachel, tell EVA", ['EVA', 'Sales']],
    ['wait ask Rachel before you post anything', ['Rachel']],
    ['ask Rachel before you send it', ['Rachel']],
    ['check with EVA before posting', ['EVA']],
  ]) {
    assert.deepEqual(who(text), expected, text)
    if (!text.includes('. ')) assert.deepEqual(who(text, offerEva), expected, text + ' / offer')
  }
  const after = (text, reply = '') => [...handedTo(text, roster, 'CTO', reply, undefined, ['give it to the media buyer'])]
  for (const text of ['I said ask him', 'bro I told you to ask him']) {
    assert.deepEqual(after(text), ['Media Buyer'], text)
    assert.deepEqual(after(text, offerEva), ['Media Buyer'], text + ' / offer')
  }
  for (const text of [
    'he said ask Rachel',
    'Rachel said ask Sales',
    'she told me to ask EVA',
    "I said don't ask Rachel",
    'I never said ask Rachel',
    'did I say ask Rachel?',
    'I said I would ask Rachel',
    'I said maybe ask Rachel',
    'I asked Rachel',
    'I told Rachel to ask Sales',
    'I told you not to ask Rachel',
    "don't ask Rachel, never mind",
    "don't ask Rachel, tell EVA only if I approve",
    "don't bother the team, just ask EVA",
    'not Rachel',
    'ask Rachel only after I give the green light',
    'ask Rachel once I confirm',
    'before you ask Rachel, show me',
    "don't ask Rachel before I say so",
    'ask Rachel after I approve',
    'ask Rachel before I post it',
    'ask Rachel before you post, but only once I say so',
    'ask Rachel before you post, check with me',
  ]) {
    assert.deepEqual(who(text), [], text)
    assert.deepEqual(who(text, offerEva), [], text + ' / offer')
  }
})

test('the newer readings stay shut on a take-back, a wait, a condition or somebody else\'s words', () => {
  for (const text of [
    'actually ask Rachel. dont', 'actually ask Rachel, dont bother', "actually ask Rachel. I'll do it", 'actually ask Rachel, never',
    'actually ask Rachel, or not', 'actually ask Rachel i guess not', 'actually ask Rachel, im joking', 'ask Rachel first. stop',
    'ask Rachel first, nvm that', 'ask Rachel first. naw', 'ask Rachel first, hmm no', 'ask Rachel first, actually nobody', 'tell EVA first. cancel',
    'ask Rachel before getting my ok', 'ask Rachel before checking with me', 'ask Rachel before running it past me',
    'ask Rachel before hearing back from me', 'ask Rachel before you get my ok', 'ask Rachel before you have my approval',
    'this is from the client\nactually ask Rachel about pricing', 'the email says. actually ask Rachel', 'she wrote this\nno ask Rachel',
    'read this email from bob. no wait ask Rachel about it', 'write a post that says. no wait, ask Rachel', 'yesterday I was like. no, ask Rachel',
    "ask Rachel first when I'm back", 'ask Rachel instead once im back', 'ask Rachel first tomorrow if it rains', 'ask Rachel instead but not today',
    'wait for my ok. actually ask Rachel', 'dont message anyone until I say. no, ask Rachel', 'if the ads tank. actually ask Rachel',
    'I said ask Rachel, what did she say', 'I said ask Rachel, did you even do it',
    'check with me. no ask Rachel', 'hold off on messaging people. actually ask Rachel', 'I said no ask Rachel', 'I told you to ask Rachel right',
    '[Skill \u00b7 post]\nactually ask Rachel', 'no ask Rachel, nobody actually', 'ask Rachel. naw', 'ask Rachel, naw',
  ])
    assert.deepEqual(who(text), [], text)
  for (const said of ['fuck Rachel, leave her out', 'leave Rachel the hell out of this', 'leave Rachel and her stuff out', 'Rachel stays out of it', 'no Rachel on this one', 'not Rachel'])
    assert.deepEqual([...handedTo('ask him', roster, 'CEO', '', undefined, [said])], [], said)
  assert.deepEqual([...handedTo('ask him', roster, 'CEO', '', undefined, ['we cant do this without Rachel'])], ['Rachel'])
})

test('more of the ways he gives the same order', () => {
  for (const opener of [
    'naw', 'na', 'noo', 'omg no', 'um actually', 'oh wait', 'hmm no', 'but actually', 'or actually', 'hold up', 'my bad', 'fuck it',
    'screw that', 'never mind that', 'cancel that', 'no stop', 'rather', 'correction:', 'acutally',
    'I meant', 'no I meant', 'sorry I meant', 'I asked you to', 'told you to',
    'not EVA', 'dont ask EVA', 'stop asking EVA,', 'no dont ask me,',
  ])
    assert.deepEqual(who(opener + ' ask Rachel'), ['Rachel'], opener)
  for (const text of [
    'I said ask Rachel goddamn', 'I said ask Rachel you idiot', 'I said ask Rachel twice', 'ask Rachel first ok', 'ask Rachel first pls',
    'ask Rachel first lol', 'ask Rachel first so we know', 'actually ask Rachel real quick', 'no ask Rachel dumbass', 'ask Rachel before we post',
    'I said ask Rachel. why didnt you',
  ])
    assert.deepEqual(who(text), ['Rachel'], text)
})

test('what only a newer reading hears stands on nothing but a harmless tail', () => {
  for (const after of [
    'ill do it', 'ima do it', 'imma handle it', 'I can do it', "I'll message her", "I'll talk to her myself", 'skip it', 'drop it', 'kill that',
    'abort', 'ignore that', 'disregard', 'nm', 'yeah no', 'my mistake', 'thats wrong', 'already handled', 'I already did', 'on hold',
    'flibber the whatsit',
  ]) {
    assert.deepEqual(who('actually ask Rachel. ' + after), [], after)
    assert.deepEqual(who('actually ask Rachel, ' + after), [], ', ' + after)
    assert.deepEqual(who('ask Rachel first. ' + after), [], 'first. ' + after)
  }
  for (const after of ['ok', 'pls', 'lol', 'thanks', 'now', 'asap', 'real quick', 'bro', 'goddamn', 'you idiot', 'so we know', 'then post it'])
    assert.deepEqual(who('actually ask Rachel, ' + after), ['Rachel'], after)
  // Somebody else's words before the correction.
  for (const text of [
    'got this text. no ask Rachel', 'heres the text. no ask Rachel', 'pasting it. actually ask Rachel', 'bob texted. actually ask Rachel',
    'a guy commented. no ask Rachel', 'client dm. no wait ask Rachel', 'got this text. ask Rachel first',
  ])
    assert.deepEqual(who(text), [], text)
})

test('a take-back in the last clause shuts a plain order too, and his words to the teammate do not', () => {
  for (const text of ['ask Rachel first stop', 'no tell Rachel dont', 'ask Rachel, psych', 'ask Rachel. let me do it', 'ask Rachel, dont bother',
    'ask Rachel, dont', 'ask Rachel. stop', 'ask Rachel, or not', "ask Rachel. I'll do it", 'ask Rachel, leave it', 'ask Rachel lol no', 'ask Rachel, nvm that'])
    assert.deepEqual(who(text), [], text)
  for (const [text, expected] of [
    ['tell EVA to reply yes or no', 'EVA'],
    ["tell Rachel don't worry", 'Rachel'],
    ["actually tell Rachel I'll handle the rest", 'Rachel'],
    ['no tell Rachel I got it', 'Rachel'],
    ["actually tell Rachel don't worry", 'Rachel'],
    ["tell EVA first, don't bother me", 'EVA'],
    ['actually tell Rachel not to post until friday', 'Rachel'],
    ['actually ask Rachel to post after lunch', 'Rachel'],
    ['no ask Rachel to do it later', 'Rachel'],
    ['no ask Rachel about the after hours leads', 'Rachel'],
    ['actually ask Rachel when you get a sec', 'Rachel'],
    ['actually ask Rachel before you send me anything', 'Rachel'],
    ['I said ask Rachel what happened with the ads', 'Rachel'],
    ['I told you to ask Rachel about last week', 'Rachel'],
    ['no i mean ask Rachel', 'Rachel'],
    ['I meant ask Rachel', 'Rachel'],
  ])
    assert.deepEqual(who(text), [expected], text)
  for (const text of ['ask EVA to post. and actually ask Rachel too', 'ask EVA to post. actually also ask Rachel', 'ask EVA to post. actually ask Rachel as well'])
    assert.deepEqual(who(text), ['EVA', 'Rachel'], text)
})

test('a wait he must lift hides in no message to a teammate', () => {
  for (const wait of [
    'ill do it', "i'll do it", 'i got it', 'ima do it', 'when I tell you', 'if I text you', "after I've checked", 'once you hear from me',
    'once the boss approves', 'until we talk', 'unless I am there', "when I'm back", 'after you hear back from me', 'once Dave signs off',
    'when he says so', 'if the client gives the ok',
  ])
    assert.deepEqual(who('actually ask Rachel about it ' + wait), [], wait)
  for (const text of [
    'actually tell Rachel to post only with my ok', 'actually tell Rachel not to post until friday', "actually ask Rachel to do it when she's back",
    'actually ask Rachel what happens if I cancel',
  ])
    assert.deepEqual(who(text), ['Rachel'], text)
  for (const tail of [
    'and tell me what she says', 'and let me know', 'and report back', 'and get back to me', 'let me know when done', 'its urgent', "it's urgent",
    'I need it today', 'we need it', 'asap', 'right now',
  ])
    assert.deepEqual(who('actually ask Rachel, ' + tail), ['Rachel'], tail)
  for (const tail of ['and tell me what she says', 'and let me know', 'and report back', 'and get back to me', 'let me know when done', 'its urgent', 'I need it today', 'we need it', 'asap', 'right now'])
    assert.deepEqual(who('actually ask Rachel ' + tail), ['Rachel'], 'no comma: ' + tail)
  for (const text of ['actually ask Rachel about it after my ok', 'actually ask Rachel about it or dont', 'actually ask Rachel, and let me know first', 'actually ask Rachel then pause',
    'got a dumb text. no ask Rachel', 'dont listen to this. no ask Rachel', 'tell EVA this is what bob sent. no ask Rachel'])
    assert.deepEqual(who(text), [], text)
  assert.deepEqual(who('actually ask Rachel. then tell me when she answers'), ['Rachel'])
  for (const text of ['I said ask Rachel and you didnt', "I told you to ask Rachel and you didn't"]) assert.deepEqual(who(text), ['Rachel'], text)
})

test('a wait on his signal shuts an order, however he puts it, corrected or not', () => {
  for (const wait of [
    'after my green light', 'after my final ok', 'once my lawyer says ok', 'after my review', 'once you get my ok', 'when you have my approval',
    'once I approve', 'as soon as I give the word', 'the moment I text you', 'only after my sign-off', 'if I say go', 'when you hear from me',
    'once legal signs off', 'after the client agrees', "until I've reviewed it", 'not before my nod', 'once the boss is fine with it',
    'when I ping you', 'after Rachel approves', 'unless I reply', 'once we have my blessing', 'till I confirm',
  ])
    for (const opener of ['', 'actually ']) {
      assert.deepEqual(who(opener + 'ask Rachel about it ' + wait), [], opener + wait)
      assert.deepEqual(who(opener + 'ask Rachel ' + wait), [], opener + 'bare ' + wait)
    }
  for (const text of [
    "tell Rachel to call me when I'm back", 'ask Rachel to post it after my call with Dan', "tell Rachel I'll be late if the flight slips",
    "ask Rachel what she'd do if I cancel", 'tell Rachel not to post until friday', "ask Rachel to do it when she's back",
    "tell Rachel to call me when I'm done with lunch", 'ask Rachel to post it after my meeting', 'tell Rachel to keep it up until monday',
    "ask Rachel if she can cover when she's free", "tell Rachel I'm flying out after my shoot", 'ask Rachel what happens if the ads tank',
    'tell Rachel to send it once the video renders', 'ask Rachel to check it when she gets in', 'ask Rachel how it went after the launch',
    'tell Rachel to text me if she needs anything', 'tell Rachel to post only with my ok', 'ask Rachel if I should message everyone',
  ])
    for (const opener of ['', 'actually ']) assert.deepEqual(who(opener + text), ['Rachel'], opener + text)
})

test('the bare word "this" is not pasted text', () => {
  for (const [text, expected] of [
    ['this is wrong. no ask Rachel', 'Rachel'], ['this sucks. actually ask Rachel', 'Rachel'], ['I got it wrong. no ask Rachel', 'Rachel'],
    ['Rachel is behind on this. no, ask Sales', 'Sales'], ['this is dumb. actually ask Rachel', 'Rachel'], ['this is so slow. no ask Rachel', 'Rachel'],
  ])
    assert.deepEqual(who(text), [expected], text)
  for (const text of [
    'this text is dumb. no ask Rachel', 'this email sucks. actually ask Rachel', 'this message is wrong. no ask Rachel', 'this post is broken. no ask Rachel',
    'this dm is dumb. no ask Rachel', 'this note is wrong. no ask Rachel', 'this is from bob, dumb. no ask Rachel', "here's a dumb one. no ask Rachel",
    'heres a dumb one. no ask Rachel', 'pasting this dumb thing. no ask Rachel', 'this is what bob said, wrong. no ask Rachel',
  ])
    assert.deepEqual(who(text), [], text)
})

test('a take-back is told from a detail he adds or swaps', () => {
  for (const words of [
    'no', 'no wait', 'wait', 'stop', 'dont', 'dont send it', 'cancel', 'abort that shit', 'hold on', 'leave it', 'leave her out',
    'no, leave her', 'changed my mind', 'forget it', 'not yet', 'actually no', 'actually nah forget about it', 'scratch that',
    'never mind', 'nvm', 'ok no', 'march only. no, leave her', 'wait until i say so',
  ])
    assert.equal(takesBack(words), true, words)
  for (const words of [
    'march only', 'use the march numbers', 'thanks man', 'thanks', 'make it banana instead', 'no rush', 'no worries', 'no problem',
    'wait for the report then send', "don't forget the logo", 'and hurry up', 'also tell EVA', 'leave a note for bob',
    'there is no logo yet so make one', 'she was useless anyway',
  ])
    assert.equal(takesBack(words), false, words)
})

test('in a plain order, what the teammate is told or asked to do is not a wait on him', () => {
  for (const [text, expected] of [
    ['tell EVA to text me after my call', 'EVA'],
    ['ask Rachel to let me know once I can review it', 'Rachel'],
    ['tell EVA to ping me when she needs my approval', 'EVA'],
    ["ask Rachel to tell the client I'll say yes after my review", 'Rachel'],
    ['ask Sales if they got my ok', 'Sales'],
    ["tell Rachel if I don't answer to use her judgment", 'Rachel'],
    ['ask Rachel if she told me about the approval when I was out', 'Rachel'],
    ['tell Rachel that after my call I want the numbers', 'Rachel'],
    ['tell Rachel when I get back we go over the review', 'Rachel'],
  ])
    assert.deepEqual(who(text), [expected], text)
  for (const text of [
    'ask Rachel about it after my green light', 'ask Rachel once I approve', 'tell EVA when I give the ok', 'ask Rachel about it only with my ok',
    'message Sales after I confirm', 'ask Rachel to post it, after my green light', 'ask Rachel when I give the word we post',
  ])
    assert.deepEqual(who(text), [], text)
})
const calledOff = [
  'dnt send it', 'dont send it', 'do not send that', 'donot send it', 'rather not', 'id rather not send it',
  'actually nah', 'nah leave it', 'nah', 'no', 'no no no', 'wait', 'wait wait', 'hold', 'hold your horses',
  'hang on', 'hang on a sec', 'one sec', 'one sec before you send', 'pause', 'pause that', 'whoa whoa', 'whoa',
  'woah hold up', 'bro stop', 'stfu and stop', 'kill it', 'kill that', 'kill the send', 'dont', 'dnot send',
  'dotn send it', 'stpo', 'stopp', 'cancle it', 'cancel that shit', 'not that one', 'thats the wrong client',
  'wrong client', 'wrong one', 'wrong file', 'thats wrong', 'that price is wrong', 'not her', 'nvm', 'nm',
  'forget bout it', 'forget about it', 'ignore that', 'ignore my last message', 'ignore what i said', 'disregard',
  'disregard that', 'scrap that', 'scrap it', 'scratch it', 'bin it', 'delete that draft dont send', 'abandon it',
  'abandon ship', 'call it off', 'back off', 'lay off', 'shelve it', 'shelve that', 'table it', 'table that for now',
  'park it', 'save it as a draft', 'just draft it', 'draft only', 'keep it as a draft', 'keep it in drafts',
  'i take it back', 'take that back', 'not anymore', 'no longer needed', 'dont bother', 'dont do it', 'let it be',
  'let it go', 'leave it', 'leave it for now', 'leave that for tomorrow', 'send it tomorrow instead',
  'tomorrow not today', 'not today', 'later', 'do it later', 'after i check', 'let me check first',
  'let me see it first', 'i wanna see it first', 'show me before you send', 'before you send lemme see',
  'only draft it', 'i changed my mind', 'nevermind that', 'never mind', 'no dont', 'no, dont send', 'bro no',
  'fuck no', 'hell no', 'absolutely not', 'hard no', 'negative', 'nope', 'i said no', 'i dont want it sent',
  'shouldnt send that', 'you shouldnt send it', 'should not go out', 'that shouldnt go out yet', 'cant send that',
  'we cant send that', 'no need', 'no need to send it', 'its not needed', 'skip', 'skip her', 'skip the send',
  'skip bob', 'drop bob', 'remove bob from it', 'take bob off', 'send it to nobody', 'stahp', 'stop stop', 'ABORT',
  'im not sure about this', 'not sure anymore', 'maybe not', 'actually maybe not', 'on second thought no', 'scratch',
  'unsend it', 'undo that', 'dont u dare', 'dont you fucking dare', 'NOOOO', 'noooo', 'nooo dont', 'noo',
]
const carriedOn = [
  'dont forget the logo', 'never mind the typo, send it', 'nevermind the typo just send it',
  'stop by Rachels chat first', 'wait til the ads are live then post', 'wait until its live then post it',
  'no problem send it', 'not bad, ship it', 'cancel the old one and send the new one',
  'leave the subject line as it is and send', 'no rush', 'no worries take your time', 'dont worry about the budget',
  'dont stop', 'dont stop till its done', 'never stop', 'i dont care just send it', 'why dont you add a logo',
  'add a stop sign to the logo', 'make it a non stop flight', 'the bus stop ad too', 'also add the cancel button',
  'put "cancel anytime" in the footer', 'mention they can cancel anytime', 'subject should be dont miss out',
  'headline: never pay full price', 'write "no fees" in it', 'no fees, say that in the email', 'no emojis',
  'no emojis please', 'not too long', 'not so formal', 'make sure its not too long', 'dont make it too long',
  'dont use emojis', 'never use the word synergy', 'yeah dont use that font', 'forget the blue, use red',
  'leave out the price', 'leave the logo as it is', 'leave a note for bob', 'march only', 'use the march numbers',
  'make it banana instead', 'also tell EVA', 'thanks man', 'and hurry up', 'send it now', 'go ahead', 'yes send it',
  'ok go', 'perfect send', 'i cant wait to see it', 'dont forget to cc me', 'not gonna lie looks good send it',
  'no cap this is fire send it', 'nah its good send it', 'no its fine send it', 'nope all good, send',
  'wait is it done yet', 'wait til you see the numbers lol send them', 'stop asking and send it', 'stop being slow',
  'dont ask me just do it', 'dont ask, send it', 'just do it dont check with me', 'no need to ask me just send',
  'undo the bold', 'drop the price to 20', 'drop it in the shared folder', 'skip the intro and send',
  'hold it to 3 sentences', 'change of plan add bob too', 'actually add bob too', 'actually make it shorter',
  'use bob@x.com not the old one', 'send to bob not alice', 'and dont forget the attachment',
  'the client said no rush', 'bob said stop by friday', 'its due at noon not 5', 'i said send it',
  'halt the ads campaign and tell rachel', 'stop the ads too', 'pause the ads', 'also cancel my 3pm',
  'abort mission lol jk send it', 'jk send it', 'just kidding send it', 'you never disappoint, send it',
  'never better', 'no more than 100 words', 'no longer than a page', 'not only bob but alice too',
  'if not bob then alice',
]

test('the reviewer’s take-backs withdraw, and its follow-ups keep what he allowed', () => {
  assert.deepEqual(calledOff.filter((words) => !takesBack(words)), [])
  assert.deepEqual(carriedOn.filter((words) => takesBack(words)), [])
})

test('a wait on his signal counts with "the", "on my", "pending" and no subject at all', () => {
  for (const wait of [
    'after the green light', 'on my go', 'on my signal', 'on my word', 'pending my ok', 'pending approval', 'once approved', 'once confirmed',
    'once cleared', 'when Dan gives the word', 'but only with my ok', 'not until I say', 'hold until I say go', 'after the go-ahead', 'after the ok',
    'once the word is in', 'with my ok', 'once signed off', 'when Dan gives the go-ahead',
  ])
    for (const opener of ['', 'actually ']) assert.deepEqual(who(opener + 'ask Rachel about it ' + wait), [], opener + wait)
  for (const text of [
    'tell Rachel to post only with my ok', 'ask Rachel to post it after my call with Dan', 'tell Rachel to send it once the video renders',
    'ask Rachel how it went after the launch', 'ask Rachel about the pending invoices', 'tell Rachel to hold it on my word doc', 'ask Rachel about it after the call',
  ])
    assert.deepEqual(who(text), ['Rachel'], text)
})

const freshOff = `yo dont
hol up
hold the phone
holdup
waittt
waitttt dont
wiat
dont sned it
nooope
nuh uh
na
naa bro
not gonna send that
were not doing that
we're not doing this anymore
im good actually dont
i dont want eva deleted
keep eva
keep her
keep the bot
eva stays
she stays
spare her
dont delete shit
u better not
you better not send that
please dont
forget eva
forget rachel
forget the whole thing
forget all that
fuck that
fuck it dont
screw that
nix that
nix it
axe it
yank it
pull it
pull the post
pull that back
end it
quit it
quit
enough
thats enough
freeze
chill
chill on that
ease up
easy there not that one
rachel shouldnt get this
leave rachel out of it
leave her outta this
without rachel
rachel is off this
only me, not rachel
ill handle it myself
imma do it myself
i already sent it
already did it myself
already done dont
no longer
thats old info
that number is bs
thats the old price
u got the wrong guy
bad idea
this is a mistake
my mistake dont
oops not that
oops wrong chat
ignore me that was for someone else
wasnt for you
dont listen to what i said before
cancel everything
cancell
canel that
stop plz
STOP
sotp
dont!!!
abort abort
nevr mind
nvrmind
neva mind
delete nothing
change nothing
touch nothing
send nothing
post nothing`.split('\n')
const freshFine = `nah youre good send it
not bad
not too shabby
looks dope
cool ship it
yup
yea do it
k
ok and cc dana
oh and make it blue
make the title bigger
shorter
bit more casual
less corporate
no fluff
no hashtags pls
no need to be fancy
not as long
dont be weird about it
dont overthink it
dont hold back
dont wait for me
dont stop there post it too
cant stop laughing at that logo
wrong color, make it red
thats wrong, its 50 not 40 fix it and send
the price is wrong fix it to 20
fix the typo before you send
before you send add my number
wait no i meant tuesday, send it tuesday
hang on also add dana
one sec heres the link
let me know when its sent
let me see the result after
check with me after its live
remind me later
send it now not later
not today tomorrow is the meeting, mention that
add a line about our cancel policy
tell them to stop by at 5
ask if they want to cancel their order
the subject should be stop wasting money
use the word halt in the headline
include drop it like its hot
write never give up at the bottom
put no refunds on the flyer
mention free skip the line
say we never close
tell bob not to worry
tell her dont be late
ask rachel why she didnt reply
remove the second paragraph
take out the emoji
cut the last line
skip the greeting
drop the price
kill the intro
leave the rest as is
keep it short
and no typos this time
the other one was better use that
instead of friday say monday
actually use the new logo
oh shit forgot, add the date
lmao ok
hurry tf up
u done yet
how long
also delete the old draft after
and stop the old ads
pause the campaign too
hold a table for 4 too
my flight got cancelled so move the meeting
she said no worries
they havent replied yet
if he says no send the backup
no problemo
all good
love it
np take ur time
not urgent
whenever
ya thats fine
sounds right
nice one
send both`.split('\n')
const mates = [{ id: 'e', name: 'Eva' }, { id: 'r', name: 'Rachel' }]

test('fresh wording: what is missed or wrongly flagged does not grow', () => {
  assert.ok(freshOff.filter((words) => !takesBack(words, mates)).length <= 45)
  assert.ok(freshFine.filter((words) => takesBack(words, mates)).length <= 5)
  for (const words of [
    'keep eva', 'eva stays', 'spare her', 'forget eva', 'dont touch eva', 'leave rachel out of it', 'without rachel', 'not rachel',
    'stop plz', 'cancell', 'send nothing', 'hol up', 'hold up', 'holdup', 'wait wait', 'and hol up', 'also no', 'and wait',
  ])
    assert.equal(takesBack(words, mates), true, words)
  for (const words of ['no fluff', 'dont overthink it', 'not urgent', 'no problemo', 'fix the typo before you send', 'one sec heres the link', 'keep it short'])
    assert.equal(takesBack(words, mates), false, words)
})

test('plain English take-backs of a deletion, a key, a routine or a spend are heard', () => {
  for (const words of [
    'not gonna send that', 'were not doing that', "we're not doing this anymore", 'u better not', 'bad idea', 'this is a mistake',
    'i already sent it', 'already did it myself', 'ill handle it myself', 'end it', 'quit', 'thats enough', 'rachel is off this',
    'pull the post', 'keep the old key', 'the old key stays', 'keep it off', 'leave the routine off',
  ])
    assert.equal(takesBack(words, mates), true, words)
  for (const words of ['not gonna lie, send it', 'bad idea to wait, send it', 'no mistake, its right', 'quit stalling and send it', 'end it with a question'])
    assert.equal(takesBack(words, mates), false, words)
})
