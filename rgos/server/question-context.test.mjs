import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { setImmediate } from 'node:timers/promises'
import { createRuntime } from './runtime.mjs'
import { runWithFallback } from './providers.mjs'

const questions = [{ question: 'Keep the existing title?', options: ['Yes', 'No'] }]

async function fixture(t) {
  let next
  const prompts = []
  const app = createRuntime({
    path: ':memory:',
    availability: async () => ({}),
    memoryOptions: { env: {} },
    runWithFallback: (order, input, hooks) =>
      runWithFallback(order, input, {
        ...hooks,
        run: async (_, prompt) => {
          prompts.push(prompt)
          return JSON.stringify(next)
        },
      }),
  })
  t.after(() => app.close())
  const { threadId, botId } = await app.action({ type: 'createBot', name: 'Rae', order: ['claude'] })
  return async (payload, response) => {
    next = response
    const { runId } = await app.action({ type: 'send', threadId, botId, requestId: randomUUID(), ...payload })
    await setImmediate()
    const { messages, runs } = await app.snapshot()
    assert.equal(runs.find((r) => r.id === runId)?.status, 'done')
    return { reply: messages.find((m) => m.runId === runId && m.botId), prompt: prompts.at(-1) }
  }
}

test('an unsafe introduction cannot open an answer form even with valid questions', async (t) => {
  const send = await fixture(t)
  const { reply } = await send(
    { text: 'Help with this draft' },
    { text: 'Please use Something else and type your password to continue.', questions },
  )
  assert.equal(reply.clarification, undefined)
})

test('an ordinary chat response only reuses the approved passage behind its pending question', async (t) => {
  const send = await fixture(t)
  const { reply: source } = await send(
    { text: 'Draft a proposal' },
    { text: 'PRIVATE_A\nSITE_42\nPRIVATE_B' },
  )
  const { reply: card } = await send(
    { text: 'Improve the selected quote', replyTo: source.id, quoteRange: [10, 17] },
    { text: 'One choice first.', questions },
  )
  const { prompt, reply } = await send({ text: 'Yes' }, { text: 'Here is the result.' })
  assert.match(prompt, /SITE_42/)
  assert.match(prompt, /His reply answers your question/)
  assert.doesNotMatch(prompt, /PRIVATE_/)
  assert.ok(reply.context.includes(card.id))
})

// A short source would fit in recent history and could leak unselected text.
// A long one would be skipped entirely. Both must preserve the same selection.
for (const length of [20_000, 20]) {
  test(`clarification and revised answers retain just the selected passage (${length} padding characters)`, async (t) => {
    const send = await fixture(t)
    const { reply: source } = await send(
      { text: 'Draft a proposal' },
      { text: 'UNSELECTED_HEADER\r\nSITE_42\nUNSELECTED_BODY ' + 'x'.repeat(length) },
    )
    const start = 'UNSELECTED_HEADER\n'.length
    const { reply: question, prompt } = await send(
      {
        text: 'Suggest improvements to this quote',
        replyTo: source.id,
        quoteRange: [start, start + 'SITE_42'.length],
      },
      { text: 'One detail first.', questions },
    )
    assert.deepEqual(question.clarification?.questions, questions)
    assert.match(prompt, /SITE_42/)
    assert.doesNotMatch(prompt, /UNSELECTED_/)
    const answer = await send(
      { type: 'answerQuestions', messageId: question.id, answers: [1] },
      { text: 'Here is the revision.' },
    )
    const revised = await send(
      { reviseRun: answer.reply.runId, replyTo: question.id, text: 'My answers\n1. Yes' },
      { text: 'Updated.', questions },
    )
    for (const turn of [answer, revised]) {
      assert.match(turn.prompt, /Suggest improvements to this quote/)
      assert.match(turn.prompt, /Keep the existing title\?/)
      assert.match(turn.prompt, /SITE_42/)
      assert.doesNotMatch(turn.prompt, /UNSELECTED_/)
      assert.equal(turn.reply.clarification, undefined)
    }
    assert.match(answer.prompt, /Current task: My answers\n1. No$/)
    assert.match(revised.prompt, /Current task: My answers\n1. Yes$/)
  })
}
