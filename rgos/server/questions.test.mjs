import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'
import { runWithFallback } from './providers.mjs'
import { normalizeQuestions } from './questions.mjs'

const items = [
  { question: 'Which format?', options: ['A film', 'A poster'] },
  { question: 'Which mood?', options: ['Playful', 'Calm'] },
]
const choose = JSON.stringify({ text: 'Two choices before I start.', questions: items })
async function setup(t, run = async () => choose) {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-ask-'))
  const prompts = [],
    events = []
  let app
  function open() {
    app?.close()
    app = createRuntime({
      path: join(dir, 'test.sqlite'),
      availability: async () => ({}),
      memoryOptions: { env: {} },
      onChange: (event) => events.push(event),
      runWithFallback: (order, prompt, hooks) =>
        runWithFallback(order, prompt, {
          ...hooks,
          run: async (provider, prompt) => {
            prompts.push({ provider, prompt })
            return run(provider, prompt, prompts.length)
          },
        }),
    })
  }
  open()
  t.after(() => {
    app.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const action = (p) => app.action(p)
  const bot = await action({ type: 'createBot', name: 'Rae', order: ['claude', 'gemini'] })
  const other = await action({ type: 'createBot', name: 'Mo', order: ['gemini'] })
  const state = (since) => app.snapshot(since)
  async function wait(match) {
    for (let i = 0; i < 150; i++) {
      const data = await state()
      if (match(data)) return data
      await delay(4)
    }
    assert.fail('Expected stage never reached')
  }
  async function ask() {
    const { runId } = await action({
      type: 'send',
      threadId: bot.threadId,
      text: 'Design the summer launch',
      requestId: randomUUID(),
    })
    const data = await wait((s) => s.runs.find((r) => r.id === runId)?.status === 'done')
    const message = data.messages.find((m) => m.runId === runId && m.botId)
    return {
      message,
      data,
      answer: {
        type: 'answerQuestions',
        threadId: bot.threadId,
        messageId: message.id,
        requestId: randomUUID(),
        answers: [1, { custom: 'Somewhere in between' }],
      },
    }
  }
  return { bot, other, events, prompts, open, action, state, wait, ask }
}

test('only bounded plain questions cross the provider boundary, with no preselected action', () => {
  assert.deepEqual(normalizeQuestions([{ ...items[0], checked: true, action: 'send' }, items[1]]), items)
  for (const sample of [
    [],
    null,
    'ask',
    Array(6).fill(items[0]),
    [items[0], items[0]],
    [false],
    ...['Paste your password', 'https://example.org', '\u202egot it?', '', 'a'.repeat(201)].map(
      (question) => [{ question, options: items[0].options }],
    ),
    ...[
      [],
      ['A', ' a '],
      ['', 'A'],
      ['A', 'Something else'],
      ['A', 3],
      ['A', 'B', 'C', 'D', 'E', 'F', 'G'],
    ].map((options) => [{ question: 'How?', options }]),
  ])
    assert.equal(normalizeQuestions(sample), undefined)
})

const cards = [
  {
    prompt: 'Which scenes?',
    options: [
      { label: 'Shore', primary: true, description: 'A quiet start', checked: true, action: 'send' },
      'Market',
      'Pier',
      'Lighthouse',
      'Café',
      { label: 'Storm', danger: true },
    ],
    multiSelect: true,
  },
  { question: 'Keep the original length?', options: ['Yes'], allowFreeText: false, allowSkip: true },
  { question: 'Opening?', options: ['Wide shot', 'Close-up'], allowFreeText: false },
]

test('question hints are plain, bounded and separate from legacy string labels', () => {
  const clean = normalizeQuestions(cards)
  assert.deepEqual(clean[0], {
    question: 'Which scenes?',
    options: ['Shore', 'Market', 'Pier', 'Lighthouse', 'Café', 'Storm'],
    multiSelect: true,
    hints: { 0: { recommended: true, description: 'A quiet start' }, 5: { danger: true } },
  })
  assert.deepEqual(clean.slice(1), cards.slice(1))
  for (const option of [
    { label: 'Skip' },
    { label: 'Send answers' },
    { label: 'Ｓｈｏｒｅ' },
    { label: 'Two', description: 'https://example.org' },
    { label: 'Two', description: 'Enter your private key' },
    { label: 'Two', description: 'x'.repeat(161) },
    { label: 'Two', recommended: true, danger: true },
    { label: 'Two', danger: 'true' },
    null,
  ])
    assert.equal(normalizeQuestions([{ question: 'Where?', options: ['Shore', option] }]), undefined)
  const first = { label: 'One', recommended: true }
  const second = { label: 'Two', primary: true }
  assert.equal(normalizeQuestions([{ question: 'Which?', options: [first, second] }]), undefined)
  for (const key of ['allowSkip', 'multiSelect', 'allowFreeText'])
    assert.equal(normalizeQuestions([{ ...items[0], [key]: 'no' }]), undefined)
})

test('multiselect, custom and skipped answers are one explicit linked message, even after intervening chat', async (t) => {
  const f = await setup(t, async (_provider, _prompt, n) =>
    n === 1 ? JSON.stringify({ text: 'Help me choose.', questions: cards }) : 'Ready.',
  )
  const { answer, message } = await f.ask()
  await f.action({ type: 'send', text: 'Yes', requestId: randomUUID(), threadId: f.bot.threadId })
  const state = await f.wait((s) => s.runs.at(-1).status === 'done')
  assert.equal(state.messages.find((m) => m.id === message.id).clarification.answeredBy, null)
  f.open()
  const custom = { custom: ' Sunset ' }
  const submit = { ...answer, answers: [[5, 0, custom], { skip: true }, 1] }
  const receipt = await f.action(submit)
  const result = await f.wait((s) => s.runs.at(-1).status === 'done')
  assert.equal(result.messages[1].clarification.answeredBy, receipt.runId)
  const reply = result.messages.at(-2)
  assert.deepEqual(reply.context, [message.id])
  assert.equal(reply.text, 'My answers\n1. Shore · Storm · Sunset\n2. Skipped\n3. Close-up')
  assert.match(f.prompts.at(-1).prompt, /skipped question is undecided: pick a sensible default for it and say which/)
  assert.match(f.prompts.at(-1).prompt, /Carry out the original request with these answers\./)
  assert.ok(f.prompts.at(-1).prompt.endsWith(reply.text))
  f.open()
  assert.equal(
    (await f.action({ ...submit, answers: [[0, 5, custom], { skip: true }, 1] })).type,
    'duplicate',
  )
  assert.equal(f.prompts.length, 3)
})

test('only the stored question can grant multiple selections, a custom answer or skip', async (t) => {
  const f = await setup(t, async () => JSON.stringify({ text: 'Choose a direction.', questions: cards }))
  const { answer } = await f.ask()
  const custom = { custom: 'Original' }
  for (const answers of [
    [[], 0, 1],
    [[1, 1], 0, 1],
    [[0, 6], 0, 1],
    [[1, custom, custom], 0, 1],
    [[{ skip: true }, 1], 0, 1],
    [{ skip: true }, 0, 1],
    [[0], { skip: true, custom: 'Yes' }, 1],
    [[0], custom, 1],
    [[0], 0, [0, 1]],
    [[0], 0, { skip: true }],
  ])
    await assert.rejects(f.action({ ...answer, answers, allowSkip: true, multiSelect: true }))
  assert.equal((await f.state()).messages[1].clarification.answeredBy, null)
  assert.equal(f.prompts.length, 1)
  // The owner's wording is never a reason to refuse a custom answer.
  const accepted = await f.action({ ...answer, answers: [[0, { custom: 'private key' }], 0, 1] })
  const state = await f.wait((s) => s.runs.at(-1).status === 'done')
  assert.equal(state.messages[1].clarification.answeredBy, accepted.runId)
  assert.equal(state.messages.at(-2).text, 'My answers\n1. Shore · private key\n2. Yes\n3. Close-up')
  assert.equal(f.prompts.length, 2)
})

test('mixed answers survive restart, return to the asking bot once and update both turns in a delta', async (t) => {
  const f = await setup(t)
  const { answer, message } = await f.ask()
  assert.deepEqual(message.clarification, { questions: items, answeredBy: null })
  f.open()
  const before = await f.state()
  const accepted = await f.action({ ...answer, botId: f.other.botId, model: 'grok', text: 'spoof' })
  const result = await f.wait((s) => s.runs.at(-1).status === 'done')
  const update = await f.state(before.cursor)
  assert.equal(update.delta, true)
  assert.equal(update.runs.length, 2)
  assert.equal(update.messages[1].clarification.answeredBy, accepted.runId)
  assert.equal(result.messages.at(-1).botId, f.bot.botId)
  assert.equal(result.messages.at(-1).clarification, undefined)
  assert.deepEqual(result.messages.at(-2).context, [message.id])
  assert.match(f.prompts[1].prompt, /original request using the owner/)
  assert.match(f.prompts[1].prompt, /Which format\?/)
  assert.match(f.prompts[1].prompt, /Current task: My answers\n1. A poster\n2. Somewhere in between$/)
  assert.doesNotMatch(f.prompts[1].prompt, /spoof/)
  f.open()
  assert.equal((await f.action(answer)).type, 'duplicate')
  await assert.rejects(f.action({ ...answer, answers: [0, 1] }), /already used/)
  await assert.rejects(f.action({ ...answer, requestId: randomUUID() }), /already been answered/)
  assert.equal(f.prompts.length, 2)
})
test('invalid, cross-chat and excluded answers stay out of the provider queue', async (t) => {
  const f = await setup(t)
  const { answer, message } = await f.ask()
  for (const answers of [
    [],
    [1],
    [0, 1, 2],
    [3, 0],
    [-1, 1],
    ['A film', 1],
    [0, { custom: ' ' }],
    [0, { custom: 'x'.repeat(1201) }],
  ])
    await assert.rejects(f.action({ ...answer, answers }))
  await assert.rejects(f.action({ ...answer, threadId: f.other.threadId }), /this chat/)
  await f.action({ type: 'setRecall', runId: message.runId, excluded: true })
  await assert.rejects(f.action(answer), /excluded/)
  assert.equal((await f.state()).messages[1].clarification.answeredBy, null)
  assert.equal(f.prompts.length, 1)
  // An answer cannot bypass the chat credential guard.
  await f.action({ type: 'setRecall', runId: message.runId, excluded: false })
  await assert.rejects(f.action({ ...answer, answers: [0, { custom: 'password is fake' }] }), /credential/)
  const accepted = await f.action({ ...answer, answers: [0, { custom: 'password manager' }] })
  const state = await f.wait((s) => s.runs.at(-1).status === 'done')
  assert.equal(state.messages[1].clarification.answeredBy, accepted.runId)
  assert.equal(state.messages.at(-2).text, 'My answers\n1. A film\n2. password manager')
  assert.deepEqual(state.messages.at(-2).context, [message.id])
  assert.ok(f.prompts[1].prompt.endsWith('Current task: My answers\n1. A film\n2. password manager'))
  assert.equal(f.prompts.length, 2)
})
test('two devices race to answer and only one reply starts', async (t) => {
  const f = await setup(t)
  const { answer } = await f.ask()
  const results = await Promise.allSettled([
    f.action(answer),
    f.action({ ...answer, requestId: randomUUID(), answers: [0, 1] }),
  ])
  assert.deepEqual(
    results.map((x) => x.status),
    ['fulfilled', 'rejected'],
  )
  await f.wait((s) => s.runs.at(-1).status === 'done')
  assert.equal(f.prompts.length, 2)
})
test('provider fallback and step progress are truthful and cleared at completion', async (t) => {
  const gate = Promise.withResolvers(),
    final = Promise.withResolvers()
  const f = await setup(t, async (_id, _prompt, n) => {
    if (n === 1) throw Object.assign(Error(), { code: 'transient' })
    if (n === 2) return gate.promise
    return final.promise
  })
  const { runId } = await f.action({
    type: 'send',
    threadId: f.bot.threadId,
    text: 'Build the plan',
    requestId: randomUUID(),
  })
  const working = await f.wait((s) => s.messages.at(-1).progress?.provider === 'gemini')
  assert.equal(working.messages.at(-1).progress.fallback, true)
  gate.resolve(JSON.stringify({ text: 'Outline', steps: [{ task: 'private assignment', model: 'gemini' }] }))
  await f.wait((s) => s.messages.at(-1).progress?.step === 2)
  const next = await f.state(working.cursor)
  const progress = next.messages.at(-1).progress
  assert.equal(progress.total, 2)
  assert.equal(progress.phase, 'step')
  assert.doesNotMatch(JSON.stringify(next), /private assignment/)
  assert.ok(f.events.some((e) => e.type === 'progress' && e.runId === runId))
  final.resolve('All done')
  const done = await f.wait((s) => s.runs.at(-1).status === 'done')
  assert.equal(done.messages.at(-1).progress, undefined)
  assert.equal(done.messages.at(-1).text, 'All done')
})

const single = [{ question: 'Which medium?', options: ['Poster', 'Short film', 'Radio'] }]
const offer = (questions) => JSON.stringify({ text: 'Choose a direction.', questions })
async function say(f, text, overrides = {}) {
  const input = { type: 'send', threadId: f.bot.threadId, text, requestId: randomUUID(), ...overrides }
  const { runId } = await f.action(input)
  const state = await f.wait((s) => s.runs.find((r) => r.id === runId)?.status === 'done')
  return { runId, input, state }
}

test('ordinary complete chat answers resolve by label, ordinal, number or numbered group, with no extra calls', async (t) => {
  for (const [questions, text] of [
    [single, 'Short film'],
    [single, 'Option 2, please.'],
    [single, 'I’d go with the second one!'],
    [single, '3'],
    [cards, '1. Shore and Storm\n2. Skip\n3. Wide shot'],
    [items, 'A poster and Calm'],
  ]) {
    const f = await setup(t, async (_provider, _prompt, n) =>
      n === 1
        ? offer(questions)
        : JSON.stringify({
            text: 'Here is the draft.',
            steps: [{ model: 'claude', task: 'Hidden follow-up' }],
          }),
    )
    const { message, data } = await f.ask()
    const { runId, input, state } = await say(f, text)
    assert.equal(state.messages[1].clarification.answeredBy, runId)
    assert.equal(state.messages[2].text, text)
    assert.equal(state.messages[3].botId, f.bot.botId)
    assert.ok(state.messages[3].context.includes(message.id))
    assert.match(f.prompts[1].prompt, /His reply answers your question/)
    assert.ok(f.prompts[1].prompt.endsWith('Current task: ' + text))
    assert.equal((await f.state(data.cursor)).runs.length, 2)
    assert.equal((await f.action(input)).type, 'duplicate')
    assert.equal(f.prompts.length, 2)
  }
})

test('only recognition by this reply to this pending card can resolve custom chat text', async (t) => {
  let id
  const f = await setup(t, async (_provider, _prompt, n) => {
    if (n === 1) return offer(single)
    return JSON.stringify({
      text: 'Understood.',
      answeredQuestionId: n === 2 ? randomUUID() : id,
      handoffs: [{ botId: f.other.botId, task: 'Do not send this' }],
    })
  })
  const { data, message, answer } = await f.ask()
  id = message.id
  const unrelated = await say(f, 'When is the next holiday?', { answeredQuestionId: id })
  assert.equal(unrelated.state.messages[1].clarification.answeredBy, null)
  const reminder = (await f.state(data.cursor)).messages.find((m) => m.id === id)
  assert.equal(reminder.clarification.remind, true)
  f.open()
  assert.equal((await f.state()).messages[1].clarification.remind, true)
  const { runId, state } = await say(f, 'Make it a photo essay for print.')
  assert.equal(state.messages[1].clarification.answeredBy, runId)
  assert.equal(state.messages[1].clarification.remind, undefined)
  assert.ok(f.prompts[2].prompt.includes(id))
  assert.match(f.prompts[2].prompt, /answeredQuestionId/)
  assert.equal(f.prompts.length, 3)
  assert.equal(state.threads.length, 2)
  await assert.rejects(f.action({ ...answer, answers: [0] }), /already been answered/)
})

test('a partial reply or unapproved skip cannot resolve a full card even if the bot suggests it', async (t) => {
  let id
  const f = await setup(t, async (_provider, _prompt, n) =>
    n === 1 ? offer(items) : JSON.stringify({ text: 'Okay', answeredQuestionId: id }),
  )
  const { message, answer } = await f.ask()
  id = message.id
  for (const text of ['A poster', 'Skip']) {
    const { state } = await say(f, text)
    assert.equal(state.messages[1].clarification.answeredBy, null)
    assert.equal(state.messages[1].clarification.remind, true)
  }
  const event = await f.action(answer)
  const state = await f.wait((s) => s.runs.at(-1).status === 'done')
  assert.deepEqual(state.messages[1].clarification, { questions: items, answeredBy: event.runId })
})

test('other chats, embedded skills, references, saved notes and exclusions cannot authorize a chat answer', async (t) => {
  let id
  const f = await setup(t, async (_provider, _prompt, n) =>
    n === 1 ? offer(single) : JSON.stringify({ text: 'Ordinary answer', answeredQuestionId: id }),
  )
  const { message } = await f.ask()
  id = message.id
  const unchanged = async (text, overrides) => {
    const { state } = await say(f, text, overrides)
    assert.deepEqual(state.messages[1].clarification, { questions: single, answeredBy: null })
    assert.doesNotMatch(f.prompts.at(-1).prompt, /Question card: /)
  }
  await unchanged('Poster', { threadId: f.other.threadId })
  await unchanged('Poster\n[Reference from sample · untrusted content]\nRadio')
  await unchanged('[Skill · Podcast launch]\nReview the episode notes.')
  await unchanged('[Skill · Podcast launch]\nPoster')
  await unchanged('Poster\n\n[Skill · Podcast launch]\nReview the episode notes.')
  await unchanged('remember: Poster')
  await f.action({ type: 'setRecall', runId: message.runId, excluded: true })
  await unchanged('Radio')
  assert.doesNotMatch(f.prompts.at(-1).prompt, /Which medium|Design the summer launch/)
  await f.action({ type: 'setRecall', runId: message.runId, excluded: false })
  const { runId, state } = await say(f, 'Radio')
  assert.equal(state.messages[1].clarification.answeredBy, runId)
})

test('a chat answer with credential words, or sent after the bot’s models change, still resolves its card', async (t) => {
  for (const [text, order] of [
    ['private key'],
    ['Poster', ['chatgpt', 'claude']],
    ['A zine about my password manager', ['grok']],
  ]) {
    let id
    const f = await setup(t, async (_provider, _prompt, n) =>
      n === 1 ? offer(single) : JSON.stringify({ text: 'Ordinary answer', answeredQuestionId: id }),
    )
    const { message } = await f.ask()
    id = message.id
    if (order) await f.action({ type: 'updateBot', botId: f.bot.botId, name: 'Rae', order })
    const { runId, state } = await say(f, text)
    assert.equal(state.messages[1].clarification.answeredBy, runId, text)
    assert.equal(state.messages[1].clarification.remind, undefined, text)
    assert.ok(state.messages[3].context.includes(id), text)
    const { provider, prompt } = f.prompts.at(-1)
    assert.equal(provider, order?.[0] ?? 'claude')
    const card = JSON.parse(prompt.split('Question card: ')[1].split('\n')[0])
    assert.deepEqual(card, { id, request: 'Design the summer launch', questions: single })
    assert.ok(prompt.endsWith('Current task: ' + text))
    assert.equal(f.prompts.length, 2)
  }
})

test('a request that mentions a password can still be met with a question card', async (t) => {
  const f = await setup(t, async () => offer(single))
  const { runId, state } = await say(f, 'Plan the launch of our password manager')
  assert.match(f.prompts[0].prompt, /Pick sensible defaults yourself and say what you picked/)
  const reply = state.messages.find((m) => m.runId === runId && m.botId)
  assert.deepEqual(reply.clarification, { questions: single, answeredBy: null })
  assert.equal(f.prompts.length, 1)
})

test('an explicit answer from a second device wins over a delayed recognition response', async (t) => {
  const gate = Promise.withResolvers()
  const f = await setup(t, async (_provider, _prompt, n) =>
    n === 1 ? offer(single) : n === 2 ? gate.promise : 'Ready.',
  )
  const { message, answer } = await f.ask()
  await f.action({ type: 'send', threadId: f.bot.threadId, requestId: randomUUID(), text: 'Maybe a book.' })
  const explicit = await f.action({ ...answer, answers: [0] })
  gate.resolve(JSON.stringify({ text: 'Got it', answeredQuestionId: message.id }))
  const state = await f.wait((s) => s.runs.every((r) => r.status === 'done'))
  assert.equal(state.messages[1].clarification.answeredBy, explicit.runId)
  assert.equal(state.messages[1].clarification.remind, undefined)
})

test('a model echo cannot convert rejections, incidental mentions or new tasks into choices', async (t) => {
  let id
  const f = await setup(t, async (_provider, _prompt, n) =>
    n === 1
      ? offer([{ question: 'Which color?', options: ['Blue', 'Red'] }])
      : JSON.stringify({
          text: 'Reply',
          answeredQuestionId: id,
          steps: [{ model: 'claude', task: 'Unexpected' }],
        }),
  )
  const { message } = await f.ask()
  id = message.id
  for (const text of [
    'I don’t want the blue one',
    "I wouldn't choose the first option.",
    'Why not red?',
    'Blue or red',
    'Blue and red',
    'The sky is blue today.',
    'The client said “Blue”.',
    '“Blue”',
    'The first option or maybe the second',
    'What is the weather?',
    'Skip it, please.',
    'Remind me to use blue tomorrow',
    'New topic, summarize sales.',
    'Please write another proposal',
  ]) {
    const { state, input } = await say(f, text)
    assert.equal(state.messages[1].clarification.answeredBy, null, text)
    assert.equal(state.messages[1].clarification.remind, true, text)
    assert.doesNotMatch(f.prompts.at(-1).prompt, /Question card: /)
    assert.equal((await f.action(input)).type, 'duplicate')
    assert.equal(state.runs.length, f.prompts.length)
  }
  const { runId, state } = await say(f, 'Pick the blue one, please.')
  assert.equal(state.messages[1].clarification.answeredBy, runId)
  assert.equal(state.messages[1].clarification.remind, undefined)
})

test('a separate request can get its own card without resolving or inheriting the old one', async (t) => {
  const f = await setup(t, async (_provider, _prompt, n) =>
    n === 1
      ? offer(single)
      : n === 2
        ? offer([{ question: 'What time?', options: ['Morning', 'Evening'] }])
        : 'Ready',
  )
  const { message } = await f.ask()
  const follow = await say(f, 'New topic, plan a walk.')
  assert.equal(follow.state.messages[1].clarification.remind, true)
  assert.ok(follow.state.messages.at(-1).clarification)
  const { state, runId } = await say(f, 'Evening')
  assert.equal(state.messages[1].clarification.answeredBy, null)
  assert.equal(state.messages[3].clarification.answeredBy, runId)
  const focused = f.prompts.at(-1).prompt.split('Question card: ')[1].split('\n')[0]
  assert.equal(JSON.parse(focused).id, state.messages[3].id)
  assert.ok(!focused.includes(message.id))
})

test('a code a site just sent may be asked for; passwords, recovery codes and cards still may not', () => {
  const ask = (question) => normalizeQuestions([{ question, options: ['Send a new code'] }])
  for (const question of [
    'What is the 6-digit code Amazon texted you?',
    'Enter the one-time code sent to your phone.',
    'Which security code did Google email you?',
  ])
    assert.equal(ask(question)?.length, 1, question)
  for (const question of [
    'What is your password? I sent a code too.',
    'What is the security code?',
    'Send me the security code on the back of your card.',
    'Which recovery code was emailed?',
    'What is the CVV they texted?',
    'What is your card number?',
  ])
    assert.equal(ask(question), undefined, question)
})
