import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, truncate, writeFile } from 'node:fs/promises'
import { request } from 'node:http'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { createComputer, leftoverPids, linuxProcesses } from './server.mjs'

let base, workspace, outside, main, plain

async function start(options, name) {
  const server = createComputer({ workspace, processes: false, ...options })
  const socketPath = join(base, name)
  server.listen(socketPath)
  await once(server, 'listening')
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

test('the workspace itself cannot be a link', () => {
  assert.throws(() => createComputer({ workspace: join(workspace, 'out') }), /symbolic link/)
})

test('commands skip startup files and keep the fixed tool path', async () => {
  const { tools } = await send('/health', {})
  const files = ['.bash_profile', '.bash_login', '.profile', '.bashrc']
  for (const file of files) await writeFile(join(workspace, file), 'echo "$KEY"; PATH=/bad\n')
  try {
    const reply = await send('/run', { command: 'echo "$PATH"', env: { KEY: 'private' } })
    assert.equal(reply.stdout, '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin\n')
    assert.deepEqual((await send('/health', {})).tools, tools)
    assert.equal((await send('/run', { command: 'true', env: { LISTEN_FDS: '1' } })).status, 400)
  } finally {
    for (const file of files) await rm(join(workspace, file))
  }
})

test('cleanup keeps other users, the service and all generations of live commands', () => {
  const rows = [
    { pid: 10, ppid: 1, uid: 55 },
    { pid: 11, ppid: 10, uid: 55 },
    { pid: 12, ppid: 11, uid: 55 },
    { pid: 13, ppid: 12, uid: 55 },
    { pid: 14, ppid: 1, uid: 55 },
    { pid: 15, ppid: 14, uid: 55 },
    { pid: 16, ppid: 1, uid: 99 },
    { pid: 17, ppid: 10, uid: 55 },
    { pid: 18, ppid: 10, uid: 55 },
  ]
  assert.deepEqual(leftoverPids(rows, 55, 10, [11, 17]), [14, 15, 18])
  assert.deepEqual(leftoverPids(rows, 55, 10, []), [11, 12, 13, 14, 15, 17, 18])
})

test('Linux cleanup stops a job that started a new session', { skip: process.platform !== 'linux' }, async () => {
  const file = join(workspace, 'session.pid')
  // Limit real signals to this test's detached job, even on a shared test host.
  const processes = () => {
    const pid = Number(readFileSync(file, 'utf8'))
    return linuxProcesses().filter((row) => row.pid === pid)
  }
  const { server, socketPath } = await start({ processes }, 'session.sock')
  try {
    const command = `setsid sh -c 'echo $$ > session.pid; exec sleep 30' </dev/null >/dev/null 2>&1 &
      until test -s session.pid; do sleep 0.01; done`
    const reply = await send('/run', { command, timeoutMs: 3000 }, { socketPath })
    assert.equal(reply.code, 0)
    assert.deepEqual(processes(), [])
  } finally {
    server.killAll()
    server.close()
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

test('a ninth command is told to wait', async () => {
  const abort = new AbortController()
  const eight = [1, 2, 3, 4, 5, 6, 7, 8]
  const held = eight.map((n) => send('/run', { command: hang(`c${n}.pid`) }, { signal: abort.signal }))
  const settled = Promise.allSettled(held)
  const all = await Promise.all(eight.map((n) => until(() => pids(`c${n}.pid`))))
  const reply = await send('/run', { command: 'true' })
  assert.equal(reply.status, 429)
  assert.equal(reply.error, 'The computer is busy. Try again shortly.')
  abort.abort()
  await settled
  await until(() => all.flat().every((pid) => !alive(pid)))
  await until(async () => (await send('/run', { command: 'true' })).status === 200)
})

test('an exclusive command waits its turn, runs alone and leaves no home behind', async () => {
  const tmp = join(base, 'temp')
  await mkdir(tmp)
  let scans = 0
  const processes = () => {
    scans++
    return []
  }
  const { server, socketPath } = await start({ tmp, processes }, 'queue.sock')
  const run = (body) => send('/run', { timeoutMs: 5000, ...body }, { socketPath })
  const order = join(workspace, 'order')
  const readOrder = () => readFile(order, 'utf8').catch(() => '')
  try {
    const first = run({ command: 'echo first > order; until test -f ready; do sleep 0.02; done; echo end >> order' })
    await until(async () => (await readOrder()) === 'first\n')
    const queued = once(server, 'request')
    const second = run({
      exclusive: true,
      command: `test -z "$(ls -A "$HOME")" || exit 1
        echo "$HOME" > private-home; echo secret > "$HOME/key"
        echo alone >> order; until test -f release; do sleep 0.02; done; echo done >> order`,
    })
    await queued
    const third = run({ command: 'echo third >> order; echo "$HOME"' })
    await writeFile(join(workspace, 'ready'), '')
    assert.equal((await first).code, 0)
    await until(async () => (await readOrder()).includes('alone'))
    assert.equal(await readOrder(), 'first\nend\nalone\n')
    assert.equal(scans, 2)
    const home = (await readFile(join(workspace, 'private-home'), 'utf8')).trim()
    assert.ok(home.startsWith(tmp + '/'))
    assert.equal((await stat(home)).mode & 0o777, 0o700)
    const search = send('/search', { path: 'order', query: 'done' }, { socketPath })
    const blocked = await run({ command: 'echo early >> order', timeoutMs: 60 })
    assert.equal(blocked.status, 429)
    assert.match(blocked.error, /could not start in time/)
    await writeFile(join(workspace, 'release'), '')
    assert.equal((await second).code, 0)
    await assert.rejects(stat(home), { code: 'ENOENT' })
    assert.equal((await search).matches[0].text, 'done')
    assert.equal((await third).stdout, workspace + '\n')
    // The last sweep is skipped when the search is still running beside it.
    assert.ok(scans === 3 || scans === 4, String(scans))
    assert.equal(await readOrder(), 'first\nend\nalone\ndone\nthird\n')
  } finally {
    server.killAll()
    server.close()
  }
})

test('timeout and disconnect both clean up the private home and release the line', async () => {
  const timed = await send('/run', { command: 'echo "$HOME"; sleep 30', timeoutMs: 300, exclusive: true })
  assert.equal(timed.timedOut, true)
  assert.ok(timed.stdout.trim())
  await assert.rejects(stat(timed.stdout.trim()), { code: 'ENOENT' })

  const stop = new AbortController()
  const command = 'echo "$HOME" > abort-home; sleep 30'
  const pending = send('/run', { command, exclusive: true }, { signal: stop.signal })
  const home = await until(() => readFile(join(workspace, 'abort-home'), 'utf8').catch(() => ''))
  stop.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.equal((await send('/run', { command: 'true', timeoutMs: 2000 })).code, 0)
  await assert.rejects(stat(home.trim()), { code: 'ENOENT' })
})

test('an expired or cancelled exclusive request leaves the line without running', async () => {
  const stop = new AbortController()
  const held = send('/run', { command: hang('held.pid') }, { signal: stop.signal })
  const settled = Promise.allSettled([held])
  try {
    await until(() => pids('held.pid'))
    const body = { command: 'touch should-not-run', exclusive: true }
    const expired = await send('/run', { ...body, timeoutMs: 60 })
    assert.equal(expired.status, 429)
    assert.match(expired.error, /could not start in time/)
    const queued = once(main.server, 'request')
    const cancel = new AbortController()
    const waiting = send('/run', body, { signal: cancel.signal })
    await queued
    cancel.abort()
    await assert.rejects(waiting, { name: 'AbortError' })
    assert.equal((await send('/run', { command: 'true', timeoutMs: 1000 })).code, 0)
  } finally {
    stop.abort()
    await settled
  }
  assert.equal((await send('/run', { command: 'true', exclusive: true })).code, 0)
  await assert.rejects(stat(join(workspace, 'should-not-run')), { code: 'ENOENT' })
  assert.equal((await send('/run', { command: 'true', exclusive: 'yes' })).status, 400)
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

test('put and take move bytes in pieces', async () => {
  const first = Buffer.alloc(1024 * 1024, 7)
  const second = Buffer.from([0, 255, 1, 0])
  const written = await send('/put', { path: 'bytes/deep/f.bin', base64: first.toString('base64') })
  assert.deepEqual(written, { status: 200, path: 'bytes/deep/f.bin', bytes: first.length })
  await send('/put', { path: 'bytes/deep/f.bin', base64: second.toString('base64'), append: true })
  assert.deepEqual(await readFile(join(workspace, 'bytes/deep/f.bin')), Buffer.concat([first, second]))

  const head = await send('/take', { path: 'bytes/deep/f.bin' })
  assert.equal(head.size, first.length + 4)
  assert.equal(head.done, false)
  assert.deepEqual(Buffer.from(head.base64, 'base64'), first)
  const tail = await send('/take', { path: 'bytes/deep/f.bin', offset: first.length, length: 5_000_000 })
  assert.equal(tail.done, true)
  assert.deepEqual(Buffer.from(tail.base64, 'base64'), second)
  const part = await send('/take', { path: 'bytes/deep/f.bin', offset: first.length + 1, length: 2 })
  assert.deepEqual([...Buffer.from(part.base64, 'base64')], [255, 1])
  assert.equal(part.done, false)
  const past = await send('/take', { path: 'bytes/deep/f.bin', offset: first.length * 3 })
  assert.deepEqual([past.base64, past.done], ['', true])

  await send('/put', { path: 'bytes/deep/f.bin', base64: '' })
  assert.deepEqual(await send('/take', { path: 'bytes/deep/f.bin' }), { status: 200, base64: '', size: 0, done: true })
})

test('put and take refuse what they should', async () => {
  const over = Buffer.alloc(1024 * 1024 + 1).toString('base64')
  assert.match((await send('/put', { path: 'r.bin', base64: over })).error, /over 1 MB/)
  for (const base64 of ['a', 'ab!=', 'YQ==YQ==', 5, undefined])
    assert.equal((await send('/put', { path: 'r.bin', base64 })).status, 400, String(base64))
  await assert.rejects(stat(join(workspace, 'r.bin')), { code: 'ENOENT' })

  await writeFile(join(workspace, 'full.bin'), '')
  await truncate(join(workspace, 'full.bin'), 100 * 1024 * 1024 - 1)
  assert.equal((await send('/put', { path: 'full.bin', base64: 'YQ==', append: true })).status, 200)
  const full = await send('/put', { path: 'full.bin', base64: 'YQ==', append: true })
  assert.match(full.error, /over 100 MB/)
  assert.equal((await stat(join(workspace, 'full.bin'))).size, 100 * 1024 * 1024)
  await rm(join(workspace, 'full.bin'))

  assert.equal((await send('/take', { path: 'bytes' })).error, 'That is not a file.')
  assert.equal((await send('/take', { path: 'nothing.bin' })).error, 'That file or folder does not exist.')
  assert.equal((await send('/take', { path: 'bytes/deep/f.bin', offset: -1 })).status, 400)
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
      ['/put', { path, base64: 'YmFk' }],
      ['/take', { path }],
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

test('the installer detects a reachable loopback listener', async () => {
  // Run just the probe against the local service, outside systemd's IP filter.
  const script = await readFile(new URL('./install.sh', import.meta.url), 'utf8')
  const probe = /<<'NODE'\n([\s\S]+?)\nNODE\n/.exec(script)[1]
  const child = spawn(process.execPath, ['--input-type=module', '-', main.socketPath])
  let message = ''
  child.stderr.setEncoding('utf8').on('data', (text) => (message += text))
  child.stdin.end(probe)
  const [code] = await once(child, 'close')
  assert.equal(code, 1)
  assert.match(message, /could reach this server on 127\.0\.0\.1/)
})

test('running the file listens with a group-writable socket', async () => {
  const socketPath = join(base, 'm.sock')
  await writeFile(socketPath, 'stale')
  const child = spawn(process.execPath, [fileURLToPath(new URL('./server.mjs', import.meta.url))], {
    env: { ...process.env, RGOS_COMPUTER_SOCKET_PATH: socketPath, RGOS_WORKSPACE: workspace, LISTEN_PID: '0', LISTEN_FDS: '1' },
  })
  try {
    // The stale file is removed a moment before the socket appears.
    const ready = await until(() =>
      stat(socketPath).then(
        (found) => found.isSocket() && found.mode % 0o1000 === 0o660,
        () => false,
      ),
    )
    assert.equal(ready, true)
    assert.equal((await send('/health', {}, { socketPath })).ok, true)
  } finally {
    child.kill()
  }
})

test('an inherited listener stays with the service and never reaches commands', async () => {
  const socketPath = join(base, 'inherited.sock')
  const unused = join(base, 'unused.sock')
  const listener = createServer().listen(join(base, 'original.sock'))
  await once(listener, 'listening')
  // Closing our copy will unlink its original name.
  await rename(listener.address(), socketPath)
  const file = fileURLToPath(new URL('./server.mjs', import.meta.url))
  const child = spawn('/bin/bash', ['-c', 'export LISTEN_PID=$$; exec "$@"', 'bash', process.execPath, file], {
    env: { ...process.env, RGOS_WORKSPACE: workspace, RGOS_COMPUTER_SOCKET_PATH: unused, LISTEN_FDS: '1', LISTEN_FDNAMES: 'test' },
    stdio: ['ignore', 'ignore', 'inherit', listener._handle.fd],
  })
  listener.close()
  try {
    const command = 'env | grep "^LISTEN_"; if test -e /dev/fd/3; then echo inherited; fi; echo ok'
    const reply = await send('/run', { command }, { socketPath, signal: AbortSignal.timeout(5000) })
    assert.equal(reply.stdout, 'ok\n')
    await assert.rejects(stat(unused), { code: 'ENOENT' })
  } finally {
    child.kill()
  }
})
