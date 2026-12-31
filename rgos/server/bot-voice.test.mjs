import assert from 'node:assert/strict'
import test from 'node:test'
import { createRuntime } from './runtime.mjs'
import { PROVIDERS } from './providers.mjs'

async function prompts(options, ask) {
  const seen = []
  const runtime = createRuntime({
    path: ':memory:',
    memoryOptions: { env: {} },
    availability: async () => Object.fromEntries(PROVIDERS.map((id) => [id, { ready: true }])),
    runWithFallback: async (_order, prompt) => {
      seen.push(prompt)
      return { provider: 'chatgpt', text: 'Okay', attempts: [] }
    },
    ...options,
  })
  try {
    const bot = await runtime.action({
      type: 'createBot',
      name: 'Social',
      instructions: 'Verify claims. Draft for review.',
      order: ['chatgpt'],
    })
    const { runId } = await runtime.action({ type: 'send', threadId: bot.threadId, text: ask, requestId: 'one' })
    for (let i = 0; i < 200 && runtime.taskDetails(runId).status !== 'done'; i++)
      await new Promise((resolve) => setTimeout(resolve, 10))
    return seen[0]
  } finally {
    runtime.close()
  }
}
const postiz = (connected) => ({ connected: () => connected, context: async () => undefined, plan() {} })

test('bots are told to act, after their pinned instructions and with approval kept', async () => {
  const prompt = await prompts({}, 'Are you connected to Postiz?')
  assert(prompt.indexOf('How to talk and work.') > prompt.indexOf('Your profile and pinned instructions'))
  assert.match(prompt, /Never stop at what you cannot do/)
  assert.match(prompt, /full auto\. Where RGOS gives you a way to act, act, then say what you did/)
  assert.match(prompt, /Only spending that is not ad spend waits for his approval/)
  assert.match(prompt, /Never say something is connected, sent, posted or done unless/)
  assert.doesNotMatch(prompt, /You have no app access/)
})

test('a bot hears only about what this installation has', async () => {
  const plain = await prompts({}, 'Hi')
  assert.doesNotMatch(plain, /POSTIZ_API_KEY|saved to Vault|\/browse/)
  const absorb = async (text) => ({ text })
  const off = await prompts({ absorb, postiz: postiz(false), browse: async () => '' }, 'Hi')
  assert.match(off, /connects as soon as the owner sends POSTIZ_API_KEY=/)
  assert.match(off, /pasted in this chat is saved to Vault/)
  assert.match(off, /\/browse/)
  const on = await prompts({ absorb, postiz: postiz(true) }, 'Hi')
  assert.match(on, /Postiz is connected/)
  assert.doesNotMatch(on, /POSTIZ_API_KEY/)
})
