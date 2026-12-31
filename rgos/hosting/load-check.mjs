// An offline launch exercise. Host headers model the private gateway, but all
// sockets are plain HTTP to listeners created in this process on IPv4 loopback.
// Never accept a target, profile path, key or load level from the command line.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createInterface } from 'node:readline'
import { DatabaseSync } from 'node:sqlite'
import { setImmediate } from 'node:timers/promises'
import { pathToFileURL } from 'node:url'
import { createApp } from '../server/http.mjs'
import { createRuntime } from '../server/runtime.mjs'

function worker(root, index) {
  const name = 'sample-' + index
  const origin = 'https://' + name + '.invalid'
  const secret = randomUUID()
  const listeners = new Set()
  const calls = []
  const path = join(root, name + '.sqlite')
  const runtime = createRuntime({
    path,
    memoryOptions: { env: {} },
    availability: async () => ({ claude: { ready: true } }),
    onChange() {
      owner.changes++
      for (const notify of listeners) notify()
    },
    async runWithFallback([provider], prompt) {
      const task = prompt.split('Current task: ').at(-1)
      calls.push(task)
      // Keep each batch active until every client has seen the pending work.
      await owner.release.promise
      return { provider, text: name + ' reviewed ' + task }
    },
  })
  const server = createApp({
    runtime,
    origin,
    secret,
    push: {},
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  })
  const owner = {
    name,
    origin,
    secret,
    server,
    calls,
    clients: [],
    history: new Map(),
    changes: 0,
    deliveries: 0,
    verifyJobs() {
      const db = new DatabaseSync(path, { readOnly: true })
      try {
        assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
        const jobs = db.prepare('SELECT runId, state FROM jobs').all()
        assert.equal(jobs.length, owner.history.size)
        assert.equal(new Set(jobs.map((job) => job.runId)).size, jobs.length)
        assert(jobs.every((job) => job.state === 'done' && owner.history.has(job.runId)))
      } finally {
        db.close()
      }
    },
    async close() {
      const closing = new Promise((resolve) => server.close(resolve))
      server.closeAllConnections()
      runtime.close()
      owner.release?.resolve()
      await closing
    },
  }
  return owner
}

function device(owner, index, timings) {
  const { server, origin } = owner
  const headers = { host: new URL(origin).host, origin }
  let stream, cursor
  async function open(path, data) {
    // No proxy, redirects, shared cookie jar or DNS lookups.
    const req = request({
      agent: false,
      hostname: '127.0.0.1',
      port: server.address().port,
      path,
      method: data ? 'POST' : 'GET',
      headers: { ...headers, ...(data && { 'content-type': 'application/json' }) },
      signal: AbortSignal.timeout(15000),
    })
    const response = once(req, 'response')
    req.end(data ? JSON.stringify(data) : undefined)
    const [res] = await response
    assert.equal(res.statusCode, 200)
    return res
  }
  async function json(path, data) {
    const start = performance.now()
    const res = await open(path, data)
    let body = ''
    res.setEncoding('utf8')
    for await (const chunk of res) body += chunk
    assert(res.complete)
    const value = JSON.parse(body)
    timings.push(performance.now() - start)
    if (path === '/api/login') {
      headers.cookie = res.headers['set-cookie'][0].split(';')[0]
      assert(/^__Host-rgos=[a-f0-9]{64}$/.test(headers.cookie))
    }
    return value
  }
  async function snapshot(incremental = false) {
    const state = await json('/api/state' + (incremental ? '?since=' + encodeURIComponent(cursor) : ''))
    assert(state.remote && state.csrf && state.cursor)
    if (incremental) assert(state.delta)
    if (headers['x-csrf-token']) assert(state.csrf === headers['x-csrf-token'])
    cursor = state.cursor
    return state
  }
  async function event(expected) {
    const item = await stream.lines.next()
    assert(!item.done && item.value === 'data: ' + expected)
    assert.equal((await stream.lines.next()).value, '')
  }
  const client = {
    async start() {
      await json('/api/login', { key: owner.secret })
      const state = await snapshot()
      assert.equal(state.messages.length, 0)
      headers['x-csrf-token'] = state.csrf
      client.bot = await json('/api/action', {
        type: 'createBot',
        name: owner.name + ' bot ' + index,
        order: ['claude'],
      })
      return state.csrf
    },
    async connect() {
      stream?.res.destroy()
      const res = await open('/api/events')
      assert.equal(res.headers['content-type'], 'text/event-stream')
      stream = { res, lines: createInterface({ input: res })[Symbol.asyncIterator](), cursor: owner.changes }
      await event('ready')
    },
    async send(round) {
      const { botId, threadId } = client.bot
      const text = owner.name + ' task ' + index + '-' + round
      const result = await json('/api/action', { type: 'send', threadId, text, requestId: randomUUID() })
      assert(result.type === 'message' && result.threadId === threadId && result.runId)
      assert(!owner.history.has(result.runId))
      const record = { botId, threadId, text }
      owner.history.set(result.runId, record)
      return [result.runId, record]
    },
    async review(batch, status) {
      if (batch) {
        // Consume every change before the next batch. An old, queued event
        // cannot stand in for a missing update after the mid-run reconnect.
        assert(owner.changes > stream.cursor)
        while (stream.cursor < owner.changes) {
          await event('changed')
          stream.cursor++
          owner.deliveries++
        }
      }
      const state = await snapshot(!!batch)
      const expected = batch ?? owner.history
      const botIds = new Set(owner.clients.map((c) => c.bot.botId))
      assert.equal(state.bots.length, botIds.size)
      assert(state.bots.every((b) => botIds.has(b.id)))
      assert.equal(state.runs.length, expected.size)
      assert.equal(new Set(state.runs.map((r) => r.id)).size, expected.size)
      assert.equal(state.messages.length, 2 * expected.size)
      for (const run of state.runs) {
        const record = expected.get(run.id)
        assert(record && run.threadId === record.threadId && run.status === status)
        const [question, reply] = state.messages.filter((m) => m.runId === run.id)
        assert(question?.text === record.text && !question.botId && reply?.botId === record.botId)
        assert(question.threadId === record.threadId && reply.threadId === record.threadId)
        assert(reply.status === status)
        if (status === 'done') assert(reply.text === owner.name + ' reviewed ' + record.text)
      }
    },
    async devices(expected) {
      const { sessions } = await json('/api/sessions')
      assert.equal(sessions.length, expected)
      assert.equal(new Set(sessions.map((s) => s.id)).size, expected)
      assert.equal(sessions.filter((s) => s.current).length, 1)
      if (!owner.sessions) owner.sessions = sessions
      for (const { id, current } of sessions)
        assert(owner.sessions.some((s) => s.id === id && s.current === current))
    },
    async revokeOthers() {
      const ids = owner.sessions.filter((s) => !s.current).map((s) => s.id)
      const result = await json('/api/sessions/revoke', { ids, confirmed: true })
      assert.equal(result.removed, ids.length)
    },
    async disconnected() {
      assert((await stream.lines.next()).done && stream.res.complete)
    },
    async finish() {
      stream.res.destroy()
      await json('/api/logout', {})
    },
  }
  return client
}

async function exercise(owner, devices, rounds, timings) {
  owner.server.listen(0, '127.0.0.1')
  await once(owner.server, 'listening')
  const clients = Array.from({ length: devices }, (_, i) => device(owner, i, timings))
  owner.clients = clients
  const together = (fn) => Promise.all(clients.map(fn))
  const tokens = await together((client) => client.start())
  assert.equal(new Set(tokens).size, devices)
  await clients[0].devices(devices)
  for (let i = 0; i < rounds; i++) {
    if (i === 0 || i === rounds / 2) await together((client) => client.connect())
    owner.release = Promise.withResolvers()
    const batch = new Map(await together((client) => client.send(i)))
    await together((client) => client.review(batch, 'working'))
    owner.release.resolve()
    await setImmediate()
    await together((client) => client.review(batch, 'done'))
  }
  await together((client) => client.review(null, 'done'))
  assert.equal(owner.calls.length, devices * rounds)
  const tasks = new Set(owner.calls)
  assert.equal(tasks.size, owner.history.size)
  for (const entry of owner.history.values()) assert(tasks.has(entry.text))
}

async function verifyIsolation(owners, devices) {
  const handles = owners.flatMap((owner) => owner.sessions.map((s) => s.id))
  assert.equal(new Set(handles).size, devices * owners.length)
  for (const [index, owner] of owners.entries()) {
    await owner.clients[0].revokeOthers()
    await Promise.all(owner.clients.slice(1).map((client) => client.disconnected()))
    // Verify the entire roster after each change, including workers whose
    // original sessions should still be present and usable.
    await Promise.all(owners.map((other, i) => other.clients[0].devices(i <= index ? 1 : devices)))
  }
  await Promise.all(owners.map((owner) => owner.clients[0].review(null, 'done')))
  await Promise.all(owners.map((owner) => owner.clients[0].finish()))
}

export async function checkLoad(profile = 'standard') {
  assert(profile === 'standard' || profile === 'quick')
  const [installations, devices, rounds] = profile === 'quick' ? [2, 2, 2] : [3, 4, 8]
  const root = mkdtempSync(join(tmpdir(), 'rgos-load-'))
  const owners = [],
    timings = []
  try {
    for (let i = 0; i < installations; i++) owners.push(worker(root, i))
    const start = performance.now()
    await Promise.all(owners.map((owner) => exercise(owner, devices, rounds, timings)))
    await verifyIsolation(owners, devices)
    const elapsed = performance.now() - start
    for (const owner of owners) owner.verifyJobs()
    timings.sort((a, b) => a - b)
    const percentile = (p) => Number(timings[Math.ceil(timings.length * p) - 1].toFixed(2))
    return {
      installations,
      sessions: installations * devices,
      reconnects: installations * devices,
      signedOutRemotely: installations * (devices - 1),
      streamChanges: owners.reduce((n, owner) => n + owner.deliveries, 0),
      replies: installations * devices * rounds,
      jsonRequests: timings.length,
      elapsedMs: Math.round(elapsed),
      jsonRequestsPerSecond: Math.round((timings.length * 1000) / elapsed),
      p50Ms: percentile(0.5),
      p95Ms: percentile(0.95),
    }
  } finally {
    await Promise.all(owners.map((owner) => owner.close()))
    rmSync(root, { recursive: true, force: true })
  }
}

if (
  import.meta.main ??
  (process.argv[1] && import.meta.url === pathToFileURL(realpathSync.native(process.argv[1])).href)
) {
  try {
    assert.equal(process.argv.length, 2)
    const result = await checkLoad()
    console.log(
      'PASS local HTTP and SQLite exercise with simulated replies. Production capacity remains unmeasured.',
    )
    console.log(JSON.stringify(result))
  } catch {
    console.error(
      'Local load check failed. Run without arguments using Node 24 or newer and writable temporary storage.',
    )
    process.exitCode = 1
  }
}
