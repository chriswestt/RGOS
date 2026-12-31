import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { setTimeout as wait } from 'node:timers/promises'
import { buildLibrary, openLibrary } from './library.mjs'
import { pageReader, publicAddress, publicPage } from './browse.mjs'
import { createRuntime } from './runtime.mjs'

test('page reader limits addresses, credentials, ports and follow destinations', async () => {
  for (const addr of [
    '::1',
    '127.0.0.1',
    '10.0.0.1',
    '192.168.1.1',
    '100.69.1.1',
    '169.254.169.254',
    '224.0.0.1',
  ])
    assert.equal(publicAddress(addr), false)
  for (const raw of [
    'https://0x7f000001',
    'http://example.org',
    'https://[::1]',
    'https://x.local',
    'https://a:b@example.org',
    'https://example.org:9000',
    'https://example.org/?secret=123',
  ])
    assert.throws(() => publicPage(raw))
  const seen = []
  const reader = pageReader(
    'test',
    async (url) => {
      seen.push(url.href)
      return { url, html: url.pathname }
    },
    async (_socket, text) => ({
      text,
      links: [
        ['Next', '/news'],
        ['Other', '//other.org/'],
      ],
    }),
  )
  const read = (label) =>
    reader('/browse https://example.org\nfollow: ' + label, new AbortController().signal)
  assert.equal(JSON.parse(await read('Next')).excerpt, '/news')
  assert.match(await read('Other'), /No page/)
  assert.deepEqual(seen, ['https://example.org/', 'https://example.org/news', 'https://example.org/'])
})

test('private library scopes use identity and model ceiling and reject overwrite', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'library-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'test.sqlite')
  buildLibrary(file, {
    readers: [
      { id: 'A', models: ['chatgpt'], scopes: ['A'], isolated: true },
      { id: 'B', models: ['chatgpt'], scopes: ['B'] },
    ],
    documents: [
      { scope: 'A', source: 'internal', body: 'blueberries' },
      { scope: 'B', source: 'notes', body: 'oranges' },
    ],
  })
  assert.throws(() => buildLibrary(file, { readers: [], documents: [] }))
  const lib = openLibrary(file)
  t.after(() => lib.close())
  assert.equal(lib.isolated('A'), true)
  assert.equal(lib.find('A', ['chatgpt'], 'blueberries')[0].body, 'blueberries')
  assert.deepEqual(lib.find('B', ['chatgpt'], 'blueberries'), [])
  assert.deepEqual(lib.find('A', ['chatgpt', 'claude'], 'blueberries'), [])
  assert.deepEqual(lib.find('other', ['chatgpt'], 'blueberries'), [])
})

test('direct reading, isolated references and briefings cannot launch actions or pass private prompts', async (t) => {
  const prompts = []
  let views = 0,
    vault = 0,
    privateId,
    helper
  const app = createRuntime({
    path: ':memory:',
    availability: async () => ({}),
    browse: async () => {
      views++
      return 'PUBLIC_EXCERPT'
    },
    vaultContext: async () => {
      vault++
      return 'VAULT_DATA'
    },
    library: {
      allows: () => true,
      isolated: (id) => id === privateId,
      find: (id) => (id === privateId ? ['PRIVATE_EXCERPT'] : []),
      close() {},
    },
    runWithFallback: async (_order, prompt) => {
      prompts.push(prompt)
      const text = JSON.stringify({
        text: 'OK',
        handoffs: [{ botId: helper, task: '/browse https://example.org' }],
      })
      return { provider: 'claude', text, attempts: [] }
    },
  })
  t.after(() => app.close())
  const add = (name) => app.action({ type: 'createBot', name, order: ['claude'] })
  const a = await add('First'),
    b = await add('Second')
  privateId = a.botId
  helper = b.botId
  for (const [threadId, text] of [
    [a.threadId, 'internal topic'],
    [b.threadId, '/browse https://example.org'],
    [b.threadId, '/brief day'],
  ]) {
    const { runId } = await app.action({ type: 'send', threadId, text, requestId: crypto.randomUUID() })
    for (let i = 0; i < 100; i++) {
      if ((await app.snapshot()).runs.find((r) => r.id === runId).status === 'done') break
      await wait(5)
    }
    assert.equal((await app.snapshot()).runs.find((r) => r.id === runId).status, 'done')
  }
  assert.equal(views, 1)
  assert.equal(vault, 1)
  assert.equal(prompts.length, 3)
  assert.match(prompts[0], /PRIVATE_EXCERPT/)
  assert.match(prompts[1], /PUBLIC_EXCERPT/)
  assert.match(prompts[2], /"replies":1/)
  assert.doesNotMatch(prompts.slice(1).join(''), /PRIVATE_EXCERPT|VAULT_DATA|internal topic/)
  assert.doesNotMatch(prompts[2], /example.org|PUBLIC_EXCERPT/)
})
