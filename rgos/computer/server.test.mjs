import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createComputer } from './server.mjs'

let base, workspace, outside, main, plain

async function start(options, name) {
  const server = createComputer({ workspace, ...options })
  const socketPath = join(base, name)
  await new Promise((done) => server.listen(socketPath, done))
  return { server, socketPath }
}

function send(path, body, { socketPath = main.socketPath, signal, method = 'POST' } = {}) {
  return new Promise((done, fail) => {
    const req = request({ socketPath, path, method, signal, agent: false }, (res) => {
      let text = ''
      res.setEncoding('utf8').on('data', (chunk) => (text += chunk))
      res.on('end', () => done({ status: res.statusCode, ...JSON.parse(text) }))
    })
    req.on('error', fail)
    req.end(typeof body === 'string' ? body : JSON.stringify(body))
  })
}

const alive = (pid) => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}
async function until(check) {
  for (let i = 0; i < 200; i++) {
    const value = await check()
    if (value) return value
    await sleep(20)
  }
  throw Error('Timed out waiting.')
}
const pids = (file) =>
  readFile(join(workspace, file), 'utf8')
    .then((text) => (text.endsWith('done\n') ? text.split('\n').slice(0, -2).map(Number) : null))
    .catch(() => null)
// Records the shell and a grandchild, then waits.
const hang = (file) => `sleep 30 & echo $$ > ${file}; echo $! >> ${file}; echo done >> ${file}; wait`

before(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), 'rc-')))
  workspace = join(base, 'w')
  outside = join(base, 'o')
  await mkdir(workspace)
  await mkdir(outside)
  await writeFile(join(outside, 'secret.txt'), 'needle outside\n')
  await symlink(outside, join(workspace, 'out'))
  await symlink(join(outside, 'new.txt'), join(workspace, 'dangling'))
  main = await start({}, 'a.sock')
  plain = await start({ rg: false }, 'b.sock')
})

after(async () => {
  for (const { server } of [main, plain]) {
    server.killAll()
    server.close()
  }
  await rm(base, { recursive: true, force: true })
})

test('run returns output and exit code', async () => {
  const reply = await send('/run', { command: 'echo out; echo err >&2; cat; exit 3', stdin: 'in' })
  assert.equal(reply.status, 200)
  assert.equal(reply.code, 3)
  assert.equal(reply.signal, null)
  assert.equal(reply.stdout, 'out\nin')
  assert.match(reply.stderr, /err\n/)
  assert.equal(reply.timedOut, false)
  assert.equal(reply.truncated, false)
  assert.equal(typeof reply.ms, 'number')
})

test('run passes env on top of a minimal base', async () => {
  process.env.RGOS_TEST_LEAK = 'leak'
  const reply = await send('/run', {
    command: 'echo "$MY_KEY|$TERM|$WORKSPACE|$HOME|${RGOS_TEST_LEAK:-none}"',
    env: { MY_KEY: 'value' },
  })
  delete process.env.RGOS_TEST_LEAK
  assert.equal(reply.stdout, `value|dumb|${workspace}|${workspace}|none\n`)
  // Vault key names may be lower case. A shell setting is never one.
  assert.equal((await send('/run', { command: 'echo "$stripe_key"', env: { stripe_key: 'low' } })).stdout, 'low\n')
  for (const env of [{ 'a-b': 'x' }, { '1A': 'x' }, { PATH: '/x' }, { HOME: '/x' }, { LD_PRELOAD: 'x' }, { bash_env: 'x' }, { A: 1 }, { A: 'x'.repeat(8193) }, [], Object.fromEntries(Array.from({ length: 41 }, (_, i) => [`K${i}`, '']))])
    assert.equal((await send('/run', { command: 'true', env })).status, 400)
})

test('run keeps cwd inside the workspace or tmp', async () => {
  await mkdir(join(workspace, 'agents'), { recursive: true })
  assert.equal((await send('/run', { command: 'pwd -P', cwd: 'agents' })).stdout, `${workspace}/agents\n`)
  assert.equal((await send('/run', { command: 'pwd -P', cwd: '/tmp' })).stdout, `${await realpath('/tmp')}\n`)
  for (const cwd of ['/etc', '..', 'out', 'missing']) {
    const reply = await send('/run', { command: 'true', cwd })
    assert.equal(reply.status, 400, cwd)
    assert.equal(typeof reply.error, 'string')
  }
})

test('timeout kills the command and its children', async () => {
  const reply = await send('/run', { command: hang('t.pid'), timeoutMs: 1000 })
  assert.equal(reply.timedOut, true)
  assert.equal(reply.signal, 'SIGKILL')
  const [shell, child] = await pids('t.pid')
  await until(() => !alive(shell) && !alive(child))
})

test('a background job does not outlive its command', async () => {
  const reply = await send('/run', { command: 'sleep 30 & echo $!' })
  assert.equal(reply.code, 0)
  assert.ok(reply.ms < 5000)
  await until(() => !alive(Number(reply.stdout)))
})

test('client disconnect kills the process', async () => {
  const abort = new AbortController()
  const pending = send('/run', { command: hang('d.pid') }, { signal: abort.signal })
  const [shell, child] = await until(() => pids('d.pid'))
  abort.abort()
  await assert.rejects(pending)
  await until(() => !alive(shell) && !alive(child))
})

test('long output keeps the start and the end', async () => {
  const reply = await send('/run', { command: "printf 'START'; head -c 100000 /dev/zero | tr '\\0' x; printf 'END'" })
  assert.equal(reply.truncated, true)
  assert.match(reply.stdout, /^STARTx/)
  assert.match(reply.stdout, /\n\[\.\.\. 40008 characters cut \.\.\.\]\n/)
  assert.match(reply.stdout, /xEND$/)
  assert.ok(reply.stdout.length < 60100)
})

test('a fifth command is told to wait', async () => {
  const abort = new AbortController()
  const held = [1, 2, 3, 4].map((n) => send('/run', { command: hang(`c${n}.pid`) }, { signal: abort.signal }))
  const settled = Promise.allSettled(held)
  const all = await Promise.all([1, 2, 3, 4].map((n) => until(() => pids(`c${n}.pid`))))
  const reply = await send('/run', { command: 'true' })
  assert.equal(reply.status, 429)
  assert.equal(reply.error, 'The computer is busy. Try again shortly.')
  abort.abort()
  await settled
  await until(() => all.flat().every((pid) => !alive(pid)))
  await until(async () => (await send('/run', { command: 'true' })).status === 200)
})

test('write and read', async () => {
  const written = await send('/write', { path: 'a/b/note.txt', content: 'one\ntwo\n' })
  assert.deepEqual(written, { status: 200, path: 'a/b/note.txt', bytes: 8 })
  await send('/write', { path: join(workspace, 'a/b/note.txt'), content: 'three\nfour\n', append: true })
  assert.deepEqual(await send('/read', { path: 'a/b/note.txt', offset: 2, limit: 2 }), {
    status: 200,
    path: 'a/b/note.txt',
    text: 'two\nthree',
    lines: 4,
    truncated: true,
  })
  assert.equal((await send('/read', { path: 'a/b/note.txt' })).truncated, false)
  await writeFile(join(workspace, 'big.txt'), 'x'.repeat(5 * 1024 * 1024 + 1))
  await writeFile(join(workspace, 'bin.dat'), Buffer.from([1, 0, 2]))
  assert.match((await send('/read', { path: 'big.txt' })).error, /5 MB/)
  assert.match((await send('/read', { path: 'bin.dat' })).error, /binary/)
  assert.equal((await send('/read', { path: 'a' })).status, 400)
  assert.equal((await send('/write', { path: 'a', content: 'x' })).status, 400)
  assert.equal((await send('/write', { path: 'huge', content: 'x'.repeat(1024 * 1024 + 1) })).status, 400)
  await rm(join(workspace, 'big.txt'))
})

test('list honours depth and the entry cap', async () => {
  await send('/write', { path: 'tree/one/two/three/deep.txt', content: 'x' })
  const names = async (depth) => (await send('/list', { path: 'tree', depth })).entries.map((e) => e.path)
  assert.deepEqual(await names(1), ['tree/one'])
  assert.deepEqual(await names(3), ['tree/one', 'tree/one/two', 'tree/one/two/three'])
  assert.deepEqual((await send('/list', { path: 'a/b' })).entries, [{ path: 'a/b/note.txt', type: 'file', size: 19 }])
  assert.ok(!(await send('/list', {})).entries.some((e) => e.path === 'out'))
  await mkdir(join(workspace, 'many'))
  await Promise.all(Array.from({ length: 501 }, (_, i) => writeFile(join(workspace, 'many', `f${i}`), '')))
  const reply = await send('/list', { path: 'many' })
  assert.equal(reply.entries.length, 500)
  assert.equal(reply.truncated, true)
})

for (const [label, server] of [['default', () => main], ['grep fallback', () => plain]]) {
  test(`search (${label})`, async () => {
    const options = { socketPath: server().socketPath }
    await send('/write', { path: 'find/x:1.txt', content: `alpha\nneedle a.c\nneedle abc ${'y'.repeat(400)}\n` })
    const literal = await send('/search', { query: 'a.c', path: 'find' }, options)
    assert.deepEqual(literal.matches, [{ path: 'find/x:1.txt', line: 2, text: 'needle a.c' }])
    const pattern = await send('/search', { query: 'a.c$|abc', path: 'find', regex: true }, options)
    assert.deepEqual(pattern.matches.map((m) => m.line), [2, 3])
    assert.equal(pattern.matches[1].text.length, 300)
    const capped = await send('/search', { query: 'needle', path: 'find', max: 1 }, options)
    assert.equal(capped.matches.length, 1)
    assert.equal(capped.truncated, true)
    const everything = await send('/search', { query: 'needle outside' }, options)
    assert.deepEqual(everything.matches, [])
    assert.equal((await send('/search', { query: '(', regex: true }, options)).status, 400)
  })
}

test('paths cannot leave the workspace', async () => {
  for (const path of ['../o/secret.txt', 'out/secret.txt', join(outside, 'secret.txt'), 'dangling', 'a/../../o/secret.txt']) {
    for (const [route, body] of [
      ['/read', { path }],
      ['/write', { path, content: 'bad' }],
      ['/list', { path }],
      ['/search', { path, query: 'needle' }],
    ]) {
      const reply = await send(route, body)
      assert.equal(reply.status, 400, `${route} ${path}`)
    }
  }
  assert.equal(await readFile(join(outside, 'secret.txt'), 'utf8'), 'needle outside\n')
  await assert.rejects(stat(join(outside, 'new.txt')))
  assert.equal((await send('/write', { path: 'out/sub/new.txt', content: 'bad' })).status, 400)
  await assert.rejects(stat(join(outside, 'sub')))
})

test('bad requests get an error, not a crash', async () => {
  for (const body of ['{', '', 'null', '[]', `{"command":"${'x'.repeat(2 * 1024 * 1024)}"}`])
    assert.equal((await send('/run', body)).status, 400, body.slice(0, 10))
  assert.equal((await send('/run', {})).status, 400)
  assert.equal((await send('/constructor', {})).status, 404)
  assert.equal((await send('/health', {}, { method: 'PUT' })).status, 405)
})

test('health reports the tools', async () => {
  const reply = await send('/health', {})
  assert.equal(reply.ok, true)
  assert.equal(reply.workspace, workspace)
  assert.deepEqual(Object.keys(reply.tools), ['rg', 'ffmpeg', 'python3', 'node', 'git', 'jq'])
  assert.ok(Object.values(reply.tools).every((value) => typeof value === 'boolean'))
})

test('running the file listens with a group-writable socket', async () => {
  const socketPath = join(base, 'm.sock')
  await writeFile(socketPath, 'stale')
  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: { ...process.env, RGOS_COMPUTER_SOCKET_PATH: socketPath, RGOS_WORKSPACE: workspace },
  })
  try {
    await until(async () => (await stat(socketPath)).isSocket() && (await stat(socketPath)).mode % 0o1000 === 0o660)
    assert.equal((await send('/health', {}, { socketPath })).ok, true)
  } finally {
    child.kill()
  }
})
