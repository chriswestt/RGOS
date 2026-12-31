import test from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { createServer } from 'node:http'
import { randomUUID } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

// The first assignment waits until its worker disappears. Even a failed test
// or SIGKILL of the worker must not leave the detached fixture running.
const client = String.raw`
const fs = require('node:fs')
const root = require('node:path').dirname(process.argv[1])
if (process.argv[2] === 'login' && process.argv.includes('status')) {
  if (fs.existsSync(root+'/hold-probe')) {
    fs.writeFileSync(root+'/verifying', '')
    const timer = setInterval(() => {
      if (!fs.existsSync(root+'/hold-probe')) {
        clearInterval(timer)
        console.error('Logged in using ChatGPT')
      }
    }, 25)
    setTimeout(() => process.exit(1), 8000).unref()
  } else console.error('Logged in using ChatGPT')
} else if (process.argv[2] === 'exec') {
  const worker = process.ppid
  const prompt = fs.readFileSync(0, 'utf8')
  if (!prompt.includes('Synthetic task')) process.exit(1)
  if (prompt.includes('Second local review') && !prompt.includes('Completed once')) process.exit(1)
  if (process.env.RGOS_OE_TEAM || process.env.RGOS_WORK_BOARD) process.exit(1)
  fs.appendFileSync(root+'/attempts', process.pid+'\n')
  if (fs.existsSync(root+'/resume')) {
    console.log(JSON.stringify({type:'item.completed',item:{type:'agent_message',text:'Completed once'}}))
    console.log(JSON.stringify({type:'turn.completed'}))
  } else {
    setInterval(() => {
      if (!fs.existsSync(root)) process.exit(0)
      if (process.ppid !== worker) {
        // Some container init processes leave dead children as zombies.
        fs.writeFileSync(root+'/exited', '')
        process.exit(0)
      }
    }, 25)
    setTimeout(() => process.exit(1), 15000)
  }
} else process.exit(1)
`

function fixture(t, legacy = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-process-'))
  const workers = []
  t.after(async () => {
    for (const { child, closed } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    }
    rmSync(dir, { recursive: true, force: true })
  })
  // Resolve the actual entry point beside a disposable app shell so this
  // test can run before the first web build.
  symlinkSync(new URL('.', import.meta.url), join(dir, 'server'), 'dir')
  mkdirSync(join(dir, 'dist'))
  writeFileSync(join(dir, 'dist/index.html'), '<title>Fixture</title>')
  const bin = join(dir, 'fake-codex')
  writeFileSync(bin, '#!' + process.execPath + '\n' + client, { mode: 0o700 })

  function start() {
    const child = spawn(process.execPath, ['--preserve-symlinks-main', 'server/index.mjs'], {
      cwd: dir,
      env: {
        ...legacy,
        HOME: dir,
        TMPDIR: dir,
        RGOS_PORT: '0',
        RGOS_DATA_DIR: join(dir, 'data'),
        RGOS_CHATGPT_BIN: bin,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
      killSignal: 'SIGKILL',
    })
    let log = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (log += chunk))
    const closed = once(child, 'close')
    workers.push({ child, closed })
    return { child, closed, log: () => log }
  }

  async function launch() {
    const worker = start()
    const origin = await t.waitFor(
      () => {
        const ready = worker.log().match(/RGOS is ready at (http:\/\/127\.0\.0\.1:\d+)\n/)
        assert.ok(ready, worker.log())
        return ready[1]
      },
      { timeout: 5000 },
    )
    const { csrf_token } = await (await fetch(origin + '/api/v1/auth/csrf')).json()
    const request = async (path, payload) => {
      const res = await fetch(origin + path, {
        method: payload ? 'POST' : 'GET',
        headers: { origin, 'content-type': 'application/json', 'x-csrf-token': csrf_token },
        body: JSON.stringify(payload),
        signal: AbortSignal.timeout(5000),
      })
      const data = await res.json()
      assert.equal(res.status, 200, data.error)
      return data
    }
    return {
      ...worker,
      board: (payload) => request('/api/team-tasks', payload),
      state: () => request('/api/state'),
      action: (data) => request('/api/action', data),
      enable: () => request('/api/subscriptions', { provider: 'chatgpt', action: 'enable', confirmed: true }),
    }
  }
  return {
    dir,
    start,
    launch,
    attempts: () => {
      // appendFileSync can create the file before the first write is visible.
      // waitFor must retry until the entire last PID and newline have arrived.
      const lines = readFileSync(join(dir, 'attempts'), 'utf8')
      assert.match(lines, /^(?:[1-9]\d*\n)+$/)
      return lines.trim().split('\n').map(Number)
    },
    allowCompletion: () => writeFileSync(join(dir, 'resume'), ''),
  }
}

test('the process fixture waits for complete PID lines before interrupting an attempt', (t) => {
  const f = fixture(t)
  const file = join(f.dir, 'attempts')
  for (const pending of ['', '12', '123\n4', '0\n', 'invalid\n']) {
    writeFileSync(file, pending)
    assert.throws(f.attempts)
  }
  writeFileSync(file, '123\n456\n')
  assert.deepEqual(f.attempts(), [123, 456])
})

test('an in-flight sign-in cannot write another worker’s settings after SIGTERM', async (t) => {
  const f = fixture(t)
  const first = await f.launch()
  const gate = join(f.dir, 'hold-probe')
  writeFileSync(gate, '')
  const pending = assert.rejects(first.enable(), /fetch failed|terminated/)
  await t.waitFor(() => readFileSync(join(f.dir, 'verifying')), { timeout: 5000 })
  first.child.kill('SIGTERM')
  await pending
  const other = f.start()
  await t.waitFor(() => assert.match(other.log(), /Another RGOS worker|RGOS is ready/), { timeout: 5000 })
  assert.match(other.log(), /Another RGOS worker/)
  assert.deepEqual(await other.closed, [1, null])
  rmSync(gate)
  assert.deepEqual(await first.closed, [0, null])
  const next = await f.launch()
  assert.equal((await next.state()).providers.chatgpt.ready, true)
})

for (const signal of ['SIGKILL', 'SIGTERM']) {
  test(`one worker owns in-flight work and resumes it once after ${signal}`, async (t) => {
    const f = fixture(t)
    const first = await f.launch()
    await first.enable()
    const { threadId } = await first.action({ type: 'createBot', name: 'Test', order: ['chatgpt'] })
    const send = { type: 'send', threadId, text: 'Synthetic task', requestId: 'retry-1' }
    const { runId } = await first.action(send)
    const [pid] = await t.waitFor(f.attempts, { timeout: 5000 })
    assert.ok(pid > 0)

    const other = f.start()
    assert.deepEqual(await other.closed, [1, null], other.log())
    assert.match(other.log(), /Another RGOS worker/)
    assert.equal((await first.state()).runs[0].status, 'working')
    first.child.kill(signal)
    assert.deepEqual(await first.closed, signal === 'SIGKILL' ? [null, signal] : [0, null])
    if (signal === 'SIGKILL') await t.waitFor(() => readFileSync(join(f.dir, 'exited')), { timeout: 5000 })
    else
      await t.waitFor(() => assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }), { timeout: 5000 })

    const next = await f.launch()
    const duplicate = { type: 'duplicate', threadId, runId }
    assert.deepEqual(await next.action(send), duplicate)
    const paused = await next.state()
    assert.equal(paused.runs.length, 1)
    assert.equal(paused.runs[0].status, 'paused')
    assert.equal(paused.messages[1].status, 'paused')
    assert.deepEqual(f.attempts(), [pid])

    f.allowCompletion()
    await next.action({ type: 'resume', runId })
    const done = await t.waitFor(
      async () => {
        const state = await next.state()
        assert.equal(state.runs[0].status, 'done')
        return state
      },
      { timeout: 5000 },
    )
    assert.deepEqual(await next.action(send), duplicate)
    assert.equal(done.messages[1].id, paused.messages[1].id)
    assert.deepEqual(
      done.messages.map((m) => m.text),
      [send.text, 'Completed once'],
    )
    assert.equal(f.attempts().length, 2)
    next.child.kill('SIGTERM')
    assert.deepEqual(await next.closed, [0, null])
  })
}

test('old sharing settings stay inert across two installations while local bots see group replies', async (t) => {
  // Both old configurations point to a loopback tripwire. No real profiles or upstreams.
  let hits = 0
  const previous = createServer((_req, res) => {
    hits++
    res.writeHead(410)
    res.end()
  })
  t.after(() => {
    previous.close()
    previous.closeAllConnections()
  })
  previous.listen(0, '127.0.0.1')
  await once(previous, 'listening')
  const origin = 'http://127.0.0.1:' + previous.address().port
  const workspace = 'previous:shared'
  const make = (author) =>
    fixture(t, {
      RGOS_OE_URL: origin,
      RGOS_OE_TEAM: JSON.stringify({ workspace, author, key: randomUUID() }),
      RGOS_WORK_BOARD: JSON.stringify({ origin, workspace, key: randomUUID() }),
    })
  const local = make('Alex')
  const other = make('Sam')
  local.allowCompletion()
  const [a, b] = await Promise.all([local.launch(), other.launch()])
  await a.enable()
  const botIds = []
  for (const name of ['Lou', 'River'])
    botIds.push((await a.action({ type: 'createBot', name, order: ['chatgpt'] })).botId)
  const { threadId } = await a.action({ type: 'createGroup', title: 'Private review', botIds })
  const request = async (text) => {
    const { runId } = await a.action({ type: 'send', text, threadId, requestId: randomUUID() })
    return t.waitFor(
      async () => {
        const state = await a.state()
        assert.equal(state.runs.find((run) => run.id === runId)?.status, 'done')
        return state
      },
      { timeout: 5000 },
    )
  }
  await request('@Lou Synthetic task')
  const state = await request('@River Synthetic task · Second local review')
  assert.deepEqual(
    state.messages.filter((m) => m.botId).map((m) => m.botId),
    botIds,
  )
  assert.equal(local.attempts().length, 2)
  assert.equal(state.teamSharing, undefined)
  const [first, second] = await Promise.all([a.board(), b.board()])
  assert.equal(first.mode, 'local')
  assert.equal(second.mode, 'local')
  assert.notEqual(first.scope, second.scope)
  await a.board({
    action: 'claim',
    project: 'Private production',
    title: 'Check captions',
    scope: first.scope,
    requestId: randomUUID(),
  })
  assert.equal((await a.board({ action: 'list', scope: first.scope })).tasks.length, 1)
  assert.deepEqual((await b.board({ action: 'list', scope: second.scope })).tasks, [])
  const isolated = await b.state()
  assert.deepEqual(isolated.messages, [])
  assert.deepEqual(isolated.runs, [])
  assert.deepEqual(isolated.bots, [])
  assert.equal(hits, 0)
})
