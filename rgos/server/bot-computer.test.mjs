import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createBotComputer } from './bot-computer.mjs'

const api = 'post/iz key+value=0123456789'
const stripe = 'sk_live_exampleOnly123'
const values = { POSTIZ_API_KEY: api, STRIPE_API_KEY: stripe, PIN: 'q7x', INNER: api.slice(0, 10) }
const vault = {
  secret: (name) => (Object.hasOwn(values, name) ? { value: values[name] } : undefined),
  gated: (name) => name.startsWith('STRIPE_'),
}
const done = { code: 0, signal: null, stdout: '', stderr: '', truncated: false, timedOut: false, ms: 1 }

function setup(reply = () => done, options = {}) {
  const calls = []
  const computer = createBotComputer({
    socketPath: '/unused',
    vault,
    request: async (path, body, signal) => {
      calls.push({ path, body, signal })
      return reply(body)
    },
    ...options,
  })
  return { computer, calls }
}
const leaks = (text) =>
  [api, stripe].some((value) =>
    [value, Buffer.from(value).toString('base64').replace(/=+$/, ''), encodeURIComponent(value)].some((form) =>
      text.includes(form),
    ),
  )

test('no socket path means no computer', () => {
  assert.equal(createBotComputer({ socketPath: '', vault }), undefined)
  assert.equal(createBotComputer({ vault }), undefined)
})

test('requested keys become env variables and are never handed back', async () => {
  const { computer, calls } = setup((body) => ({ ...done, env: body.env }))
  const result = await computer.run({
    command: 'true',
    cwd: 'agents/eva',
    timeoutMs: 5000,
    stdin: 'in',
    keys: ['POSTIZ_API_KEY', 'POSTIZ_API_KEY'],
  })
  assert.equal(calls[0].path, '/run')
  assert.deepEqual(calls[0].body, {
    command: 'true',
    cwd: 'agents/eva',
    timeoutMs: 5000,
    stdin: 'in',
    env: { POSTIZ_API_KEY: api },
  })
  assert.equal(result.env, undefined)
  await computer.run({ command: 'true' })
  assert.ok(!('env' in calls[1].body))
  assert.ok(!('exclusive' in calls[1].body))
})

test('bad, unknown and vault-less keys never reach the computer', async () => {
  const { computer, calls } = setup()
  await assert.rejects(computer.run({ command: 'x', keys: ['MISSING'] }), { message: 'No Vault key named MISSING.' })
  for (const keys of ['PIN', ['BAD-NAME'], [1], Array(21).fill('PIN')])
    await assert.rejects(computer.run({ command: 'x', keys }), /at most 20/)
  assert.equal(calls.length, 0)
  const bare = setup(undefined, { vault: undefined })
  await bare.computer.run({ command: 'x' })
  await assert.rejects(bare.computer.run({ command: 'x', keys: ['PIN'] }), /Vault is off/)
  assert.equal(bare.calls.length, 1)
})

test('spending keys wait for approval and run alone even when mixed with other keys', async () => {
  const { computer, calls } = setup()
  const input = { command: 'x', keys: ['POSTIZ_API_KEY', 'STRIPE_API_KEY'] }
  for (const approved of [undefined, new Set(), new Set(['POSTIZ_API_KEY'])])
    await assert.rejects(computer.run(input, { approved }), (error) => {
      assert.equal(error.message, 'These keys need the owner’s approval first: STRIPE_API_KEY.')
      assert.deepEqual(error.needsApproval, ['STRIPE_API_KEY'])
      assert.ok(!leaks(error.message + JSON.stringify(error)))
      return true
    })
  assert.equal(calls.length, 0)
  await computer.run(input, { approved: new Set(['STRIPE_API_KEY']) })
  assert.equal(calls[0].body.env.STRIPE_API_KEY, stripe)
  assert.equal(calls[0].body.exclusive, true)
})

test('output is scrubbed of plain, base64 and URL-encoded values', async () => {
  const printed = [
    api,
    Buffer.from(api).toString('base64'),
    Buffer.from(api).toString('base64').replace(/=+$/, ''),
    Buffer.from(api + '\n').toString('base64'),
    encodeURIComponent(api),
    stripe,
  ].join(' | ')
  const { computer } = setup(() => ({ ...done, stdout: printed, stderr: 'err ' + printed + ' pin q7x' }))
  const result = await computer.run(
    { command: 'x', keys: ['INNER', 'POSTIZ_API_KEY', 'STRIPE_API_KEY', 'PIN'] },
    { approved: new Set(['STRIPE_API_KEY']) },
  )
  assert.ok(!leaks(result.stdout + result.stderr))
  assert.match(result.stdout, /^\[POSTIZ_API_KEY\] \| \[POSTIZ_API_KEY\]/)
  // The shorter value inside the longer one did not split it.
  assert.ok(!result.stdout.includes('[INNER]'))
  assert.match(result.stderr, /\[STRIPE_API_KEY\] pin \[PIN\]$/)
})

test('a value cut in half by truncation is scrubbed too', async () => {
  const stdout = 'head ' + api.slice(0, 15) + '\n[cut]\n' + api.slice(-12) + ' tail'
  const { computer } = setup(() => ({ ...done, stdout, truncated: true }))
  const result = await computer.run({ command: 'x', keys: ['POSTIZ_API_KEY'] })
  assert.equal(result.stdout, 'head [POSTIZ_API_KEY]\n[cut]\n[POSTIZ_API_KEY] tail')
})

test('errors carry the service sentence without values, and Stop stays an abort', async () => {
  const { computer } = setup((body) => {
    throw Object.assign(Error('Could not run with ' + body.env.POSTIZ_API_KEY), { body })
  })
  const input = { command: 'x', keys: ['POSTIZ_API_KEY'] }
  await assert.rejects(computer.run(input), (error) => {
    assert.equal(error.message, 'Could not run with [POSTIZ_API_KEY]')
    assert.equal(error.body, undefined)
    return true
  })
  const stop = new AbortController()
  stop.abort()
  await assert.rejects(computer.run(input, { signal: stop.signal }), (error) => !!error.body)
})

test('health and file calls pass straight through', async () => {
  const { computer, calls } = setup((body) => ({ echo: body }))
  const signal = new AbortController().signal
  assert.deepEqual(await computer.health(signal), { echo: {} })
  for (const name of ['read', 'write', 'list', 'search'])
    assert.deepEqual(await computer[name]({ path: name }, signal), { echo: { path: name } })
  assert.deepEqual(
    calls.map((c) => c.path),
    ['/health', '/read', '/write', '/list', '/search'],
  )
  assert.ok(calls.every((c) => c.signal === signal))
})

// Stands in for the service's /put and /take over one file held in memory.
function disk(start) {
  const state = { file: start }
  const { computer, calls } = setup((body) => {
    if ('base64' in body) {
      const piece = Buffer.from(body.base64, 'base64')
      state.file = body.append ? Buffer.concat([state.file, piece]) : piece
      return { path: body.path, bytes: piece.length }
    }
    const piece = state.file.subarray(body.offset, body.offset + body.length)
    return {
      base64: piece.toString('base64'),
      size: state.file.length,
      done: body.offset + piece.length >= state.file.length,
    }
  })
  return { computer, calls, state }
}

test('files travel in pieces of at most 1 MiB', async () => {
  const data = Buffer.alloc(2 * 1024 * 1024 + 3, 9)
  data[data.length - 1] = 0
  const { computer, calls, state } = disk(Buffer.from('old'))
  assert.deepEqual(await computer.put({ path: 'f.bin', data }), { bytes: data.length })
  assert.deepEqual(state.file, data)
  assert.deepEqual(
    calls.map((c) => [c.path, !!c.body.append]),
    [['/put', false], ['/put', true], ['/put', true]],
  )
  assert.deepEqual((await computer.take({ path: 'f.bin' })).data, data)
  assert.equal(calls.length, 6)
  assert.deepEqual(await computer.put({ path: 'f.bin', data: Buffer.alloc(0) }), { bytes: 0 })
  assert.deepEqual((await computer.take({ path: 'f.bin' })).data, Buffer.alloc(0))
})

test('take and put refuse oversized files with a message the owner may see', async () => {
  const { computer, calls } = disk(Buffer.alloc(3 * 1024 * 1024))
  await assert.rejects(computer.take({ path: 'f', max: 2 * 1024 * 1024 }), {
    expose: true,
    message: 'That file is too large to move. The limit is 2 MB.',
  })
  // Refused on the first reply, not after fetching it all.
  assert.equal(calls.length, 1)
  await assert.rejects(computer.put({ path: 'f', data: Buffer.alloc(100 * 1024 * 1024 + 1) }), { expose: true })
  await assert.rejects(computer.put({ path: 'f', data: 'text' }), /Buffer/)
  assert.equal(calls.length, 1)
})

test('a missing file and an old service are explained, and a lost connection is not exposed', async () => {
  const failing = (status, message) =>
    setup(() => {
      throw Object.assign(Error(message), status && { status })
    }).computer
  await assert.rejects(failing(400, 'That file or folder does not exist.').take({ path: 'f' }), {
    expose: true,
    message: 'That file or folder does not exist.',
  })
  const old = failing(404, 'There is no such action.')
  const update = { expose: true, message: 'The team computer needs its update before it can move files.' }
  await assert.rejects(old.take({ path: 'f' }), update)
  await assert.rejects(old.put({ path: 'f', data: Buffer.from('x') }), update)
  await assert.rejects(failing(0, 'The computer could not be reached.').take({ path: 'f' }), (error) => !error.expose)
})

test('a file holding a saved key is not handed back', async () => {
  const withVault = { ...vault, values: () => [{ variable: 'POSTIZ_API_KEY', value: api }] }
  for (const form of [api, Buffer.from(api).toString('base64')]) {
    const { computer } = setup(
      () => ({ base64: Buffer.from('\0 ' + form).toString('base64'), size: form.length + 2, done: true }),
      { vault: withVault },
    )
    await assert.rejects(computer.take({ path: 'f' }), (error) => error.expose && !leaks(error.message))
  }
})

test('a file that changes on the way is refused', async () => {
  let calls = 0
  const { computer } = setup(() => ({ base64: 'YWI=', size: 4 + calls++, done: false }))
  await assert.rejects(computer.take({ path: 'f' }), /changed while/)
})

test('bot names become folder names', () => {
  const { slug } = setup().computer
  assert.equal(slug('Finance & Legal'), 'finance-legal')
  assert.equal(slug('Engineer 2'), 'engineer-2')
  assert.equal(slug('  --EVA--  '), 'eva')
  assert.equal(slug('../..'), 'bot')
  assert.equal(slug(''), 'bot')
})

test('the default transport posts JSON over a unix socket and maps errors', async (t) => {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-bc-'))
  const socketPath = join(directory, 's')
  const server = createServer((req, res) => {
    let text = ''
    req.on('data', (chunk) => (text += chunk))
    req.on('end', () => {
      if (req.url === '/run') return res.end(JSON.stringify({ ...done, stdout: text }))
      if (req.url === '/read') return res.writeHead(400).end('{"error":"That file is not text."}')
      if (req.url === '/write') return res.writeHead(500).end('oops')
      if (req.url === '/list') return res.end('not json')
      // How a service from before /take and the streams answers.
      if (req.url === '/take' || req.url === '/streams') return res.writeHead(404).end('{"error":"There is no such action."}')
      if (req.url === '/search') return res.end('"' + 'a'.repeat(2 * 1024 * 1024) + '"')
      // /health never answers, so the caller has to stop it.
    })
  })
  await new Promise((resolve) => server.listen(socketPath, resolve))
  t.after(() => {
    server.closeAllConnections()
    server.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const computer = createBotComputer({ socketPath, vault })
  const result = await computer.run({ command: 'héllo', keys: ['POSTIZ_API_KEY'] })
  assert.deepEqual(JSON.parse(result.stdout), { command: 'héllo', env: { POSTIZ_API_KEY: '[POSTIZ_API_KEY]' } })
  await assert.rejects(computer.read({}), { message: 'That file is not text.' })
  await assert.rejects(computer.write({}), /error \(500\)/)
  await assert.rejects(computer.take({ path: 'f' }), { expose: true, message: /needs its update/ })
  await assert.rejects(computer.list({}), /unreadable/)
  await assert.rejects(computer.search({}), /too large/)
  await assert.rejects(computer.health(AbortSignal.timeout(50)), { name: 'AbortError' })
  await assert.rejects(createBotComputer({ socketPath: socketPath + 'x' }).health(), /could not be reached/)
})
