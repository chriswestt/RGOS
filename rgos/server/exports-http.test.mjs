// Real HTTP and SQLite queue. Only the media encoder is a fixture. Separate
// loopback listeners share storage, just as the Mac and paired phone do.
import test from 'node:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { existsSync, mkdtempSync, rmSync, truncateSync, writeFileSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from './http.mjs'
import { createExports } from './exports.mjs'
import { createPairing } from './phone-host.mjs'

const library = '/api/studio/exports'
const path = (id) => library + '/' + id
const remote = { origin: 'https://exports.test', secret: 'test-owner-key-for-an-isolated-loopback-listener' }
const clip = Buffer.from('00000018ftypmp42SyntheticMovieBytes')
const metadata = () => ({ id: randomUUID(), threadId: 'chat', name: 'My edit.mp4' })
const header = (meta) => encodeURIComponent(JSON.stringify(meta))

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-exports-http-'))
  const servers = []
  const jobs = new Map()
  const uploadStarted = Promise.withResolvers()
  let now = Date.now()
  // Keep the export retention clock independent from cookie and pairing expiry.
  const queue = createExports({
    directory,
    now: () => now,
    storage: { status: () => ({ freeBytes: 10 * 1024 ** 3 }) },
    studio: {
      async prepareExport(req, valid, signal, folder) {
        const chunks = []
        for await (const chunk of req) chunks.push(chunk)
        const { id } = JSON.parse(decodeURIComponent(req.headers['x-rgos-export']))
        const mode = Buffer.concat(chunks).toString()
        jobs.set(id, { folder, upload: signal, complete: req.complete })
        writeFileSync(join(folder, 'source'), 'private-input', { mode: 0o600 })
        if (mode === 'uploading') {
          uploadStarted.resolve()
          await once(signal, 'abort')
        }
        signal.throwIfAborted()
        assert(valid())
        return { id, mode, input: 'private-plan' }
      },
      async encodeExport(folder, { id, mode }, signal, progress) {
        jobs.get(id).encode = signal
        progress(0.42)
        if (mode === 'hold') await once(signal, 'abort')
        signal.throwIfAborted()
        const file = join(folder, 'edit.mp4')
        writeFileSync(file, clip, { mode: 0o600 })
        const size = mode === 'large' ? 64 * 1024 ** 2 : clip.length
        if (mode === 'large') truncateSync(file, size) // Sparse file for an interrupted read.
        return { size }
      },
    },
  })
  t.after(async () => {
    for (const server of servers) {
      server.close()
      server.closeAllConnections()
    }
    await queue.close()
    rmSync(directory, { recursive: true, force: true })
  })

  async function listen(options = {}) {
    const server = createApp({
      runtime: { hasThread: (id) => id === 'chat', snapshot: async () => ({ threads: [] }) },
      push: { publicKey: null, hasDevices: () => false },
      exports: queue,
      ...options,
    })
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const port = server.address().port
    const origin = options.origin ?? 'http://127.0.0.1:' + port
    function session(cookie, csrf) {
      function send(url, body, headers, stream = false, signal) {
        return new Promise((resolve, reject) => {
          const post = body !== undefined
          const req = request(
            {
              hostname: '127.0.0.1',
              port,
              path: url,
              method: post ? 'POST' : 'GET',
              agent: false,
              signal,
              headers: {
                host: new URL(origin).host,
                ...(cookie && { cookie }),
                ...(post && { origin, 'content-type': 'application/json', 'x-csrf-token': csrf || '' }),
                ...headers,
              },
            },
            async (res) => {
              if (stream) return resolve(res)
              try {
                const chunks = []
                for await (const chunk of res) chunks.push(chunk)
                const bytes = Buffer.concat(chunks)
                const json = res.headers['content-type']?.startsWith('application/json')
                  ? JSON.parse(bytes.toString())
                  : undefined
                resolve({ status: res.statusCode, headers: res.headers, bytes, json })
              } catch (error) {
                reject(error)
              }
            },
          )
          req.setTimeout(5000, () => req.destroy(Error('Test request timed out')))
          req.on('error', reject)
          req.end(Buffer.isBuffer(body) ? body : JSON.stringify(body))
        })
      }
      return {
        csrf,
        get: (url = library, headers) => send(url, undefined, headers),
        stream: (id) => send(path(id), undefined, {}, true),
        post: (url, body = {}, headers) => send(url, body, headers),
        submit: (meta, mode = 'small', headers, signal) =>
          send(
            library,
            Buffer.from(mode),
            {
              'content-type': 'video/mp4',
              'x-rgos-export': header(meta),
              ...headers,
            },
            false,
            signal,
          ),
      }
    }

    const guest = session()
    async function login(client = guest) {
      let cookie
      if (options.origin) {
        let result
        if (options.pairing) {
          const { json } = await client.post('/api/pair', { action: 'request' })
          options.pairing.approve(json.code)
          result = await client.post('/api/pair', { action: 'poll', ticket: json.ticket })
        } else result = await client.post('/api/login', { key: options.secret })
        assert.equal(result.status, 200)
        cookie = result.headers['set-cookie'][0].split(';')[0]
      }
      const state = await session(cookie).get('/api/state')
      assert.equal(state.status, 200)
      assert.equal(state.json.backgroundExports, true)
      return session(cookie, state.json.csrf)
    }
    return { guest, login }
  }
  return {
    listen,
    jobs,
    uploadStarted: uploadStarted.promise,
    advance: (ms) => {
      now += ms
    },
  }
}

async function submit(client, mode = 'small', meta = metadata()) {
  const res = await client.submit(meta, mode)
  assert.equal(res.status, 202)
  assert.equal(res.json.entry.id, meta.id)
  return meta.id
}

async function list(client) {
  const response = await client.get()
  assert.equal(response.status, 200)
  assert.equal(response.headers['cache-control'], 'no-store')
  return response.json.entries
}

test('only a signed-in owner with a current CSRF token and exactly one valid header can submit', async (t) => {
  const { listen, jobs } = fixture(t)
  const { guest, login } = await listen(remote)
  const a = await login()
  const b = await login()
  const meta = metadata()
  assert.equal((await guest.get()).status, 401)
  assert.equal((await guest.submit(meta)).status, 401)
  assert.equal((await guest.get(path(meta.id))).status, 401)
  for (const headers of [
    { 'x-csrf-token': '' },
    { 'x-csrf-token': b.csrf },
    { origin: 'https://other.test' },
    { 'sec-fetch-site': 'cross-site' },
  ])
    assert.equal((await a.submit(meta, 'small', headers)).status, 403)
  for (const raw of [
    '',
    '%E0%A4%A',
    'not-json',
    header(null),
    header([]),
    header({ ...meta, id: '../bad' }),
    header({ ...meta, name: null }),
    header({ ...meta, threadId: 'unknown' }),
    header({ ...meta, threadId: undefined }),
    header({ ...meta, scope: 'local' }),
    header({ ...meta, name: 'a'.repeat(1401) }),
    [header(meta), header(meta)],
  ])
    assert.equal((await a.submit(meta, 'small', { 'x-rgos-export': raw })).status, 400)
  assert.equal(jobs.size, 0)
  assert.deepEqual(await list(a), [])
  const id = await submit(a, 'small', meta)
  assert.equal((await a.submit(meta)).status, 409)
  assert.equal(jobs.size, 1)
  const entries = await list(a)
  assert.deepEqual(
    entries.map((e) => e.id),
    [id],
  )
  assert.doesNotMatch(
    JSON.stringify(entries),
    /private-input|private-plan|directory|scope|folder|cookie|csrf/,
  )
  assert.ok(!JSON.stringify((await a.get('/api/state')).json).includes(id))
})

test('separate owner logins, the local host and a paired phone cannot read or mutate each other’s exports', async (t) => {
  const { listen, jobs } = fixture(t)
  const pairing = createPairing({ signal: new AbortController().signal, clearDevices() {} })
  const owner = await listen(remote)
  const a = await owner.login()
  const b = await owner.login()
  const local = await (await listen()).login()
  const paired = await listen({ ...remote, pairing })
  const phone = await paired.login()
  const clients = [a, b, local, phone]
  const ids = []
  for (const client of clients) ids.push(await submit(client))
  for (const [i, client] of clients.entries()) {
    assert.deepEqual(
      (await list(client)).map((e) => e.id),
      [ids[i]],
    )
    for (const [j, id] of ids.entries()) {
      const url = path(id)
      if (i === j) {
        assert.deepEqual((await client.get(url)).bytes, clip)
        continue
      }
      assert.equal((await client.get(url)).status, 404)
      assert.equal((await client.get(url + '?download=1', { range: 'bytes=0-1' })).status, 404)
      for (const command of ['delete', 'cancel'])
        assert.equal((await client.post(url + '/' + command)).status, 404)
    }
  }
  const fresh = await owner.login(a)
  assert.equal((await a.get()).status, 401)
  assert.deepEqual(await list(fresh), [])
  assert.equal(existsSync(jobs.get(ids[0]).folder), false)
  assert.equal((await phone.post('/api/logout')).status, 200)
  assert.equal((await phone.get(path(ids[3]))).status, 401)
  assert.equal(existsSync(jobs.get(ids[3]).folder), false)
  assert.deepEqual(await list(await paired.login()), [])
  assert.deepEqual((await b.get(path(ids[1]))).bytes, clip)
  assert.deepEqual((await local.get(path(ids[2]))).bytes, clip)
})

test('authorized video requests support inline playback, download and valid byte ranges without caching', async (t) => {
  const { listen, advance } = fixture(t)
  const a = await (await listen(remote)).login()
  const id = await submit(a, 'small', { ...metadata(), name: "../Café's\r\n cut.mp4" })
  const url = path(id)
  const inline = await a.get(url)
  assert.equal(inline.status, 200)
  assert.deepEqual(inline.bytes, clip)
  assert.equal(inline.headers['content-type'], 'video/mp4')
  assert.equal(inline.headers['cache-control'], 'no-store')
  assert.equal(inline.headers['x-content-type-options'], 'nosniff')
  assert.equal(inline.headers['cross-origin-resource-policy'], 'same-origin')
  assert.equal(inline.headers['accept-ranges'], 'bytes')
  assert.equal(inline.headers['content-disposition'], "inline; filename*=UTF-8''Caf%C3%A9%27s%20cut.mp4")
  const download = await a.get(url + '?download=1')
  assert.match(download.headers['content-disposition'], /^attachment;/)
  assert.deepEqual(download.bytes, clip)
  for (const [range, start, end] of [
    ['bytes=0-1', 0, 1],
    ['bytes=7-9', 7, 9],
    ['bytes=-4', clip.length - 4, clip.length - 1],
    ['bytes=2-', 2, clip.length - 1],
    ['bytes=3-9999', 3, clip.length - 1],
  ]) {
    const res = await a.get(url, { range })
    assert.equal(res.status, 206)
    assert.equal(res.headers['content-range'], 'bytes ' + start + '-' + end + '/' + clip.length)
    assert.equal(Number(res.headers['content-length']), end - start + 1)
    assert.deepEqual(res.bytes, clip.subarray(start, end + 1))
  }
  for (const range of ['bytes=10-3', 'bytes=0-1,3-5', 'bytes=-0', 'bytes=999-', 'items=1-5']) {
    const res = await a.get(url, { range })
    assert.equal(res.status, 416)
    assert.equal(res.headers['content-range'], 'bytes */' + clip.length)
    assert.equal(res.bytes.length, 0)
  }
  advance(24 * 60 * 60 * 1000)
  assert.equal((await a.get(url, { range: 'bytes=0-1' })).status, 404)
  assert.equal((await a.get(url + '?download=1')).status, 404)
  assert.deepEqual(await list(a), [])
})

test('only an explicit empty command with the current token cancels or deletes the matching job', async (t) => {
  const { listen, jobs } = fixture(t)
  const { login } = await listen(remote)
  const a = await login()
  const b = await login()
  const running = await submit(a, 'hold')
  const queued = await submit(a)
  const ready = await submit(a)
  const route = path(running)
  const cancel = route + '/cancel'
  const remove = route + '/delete'
  const rows = await list(a)
  assert.deepEqual(
    rows.map((r) => r.status),
    ['queued', 'queued', 'rendering'],
  )
  assert.equal(rows[2].progress, 42)
  assert.equal((await a.get(route)).status, 404)
  assert.equal((await a.get(cancel)).status, 404)
  assert.equal((await b.post(cancel)).status, 404)
  assert.equal((await a.post(remove)).status, 409)
  assert.equal((await a.post(cancel, { threadId: 'chat' })).status, 403)
  assert.equal((await a.post(cancel, {}, { 'content-type': 'text/plain' })).status, 400)
  assert.equal((await a.post(route + '/unexpected')).status, 403)
  for (const command of [cancel, remove]) {
    const res = await a.post(command, {}, { 'x-csrf-token': b.csrf })
    assert.equal(res.status, 403)
    assert.equal(res.json.code, 'csrf_invalid')
  }
  assert.equal(jobs.get(running).encode.aborted, false)
  assert.equal((await a.post(path(queued) + '/cancel')).status, 200)
  assert.equal(existsSync(jobs.get(queued).folder), false)
  assert.equal((await a.post(cancel)).status, 200)
  assert.equal(jobs.get(running).encode.aborted, true)
  assert.equal(jobs.get(queued).encode, undefined)
  assert.deepEqual(
    (await list(a)).map((r) => r.status),
    ['ready', 'cancelled', 'cancelled'],
  )
  assert.equal((await a.get(route)).status, 404)
  assert.equal((await a.post(remove)).status, 200)
  assert.equal((await a.post(remove)).status, 404)
  assert.equal((await a.post(path(ready) + '/cancel')).status, 409)
  assert.deepEqual((await a.get(path(ready))).bytes, clip)
  assert.equal((await a.post(path(ready) + '/delete')).status, 200)
  assert.equal((await a.get(path(ready))).status, 404)
  assert.equal(existsSync(jobs.get(ready).folder), false)
  assert.deepEqual(
    (await list(a)).map((r) => r.id),
    [queued],
  )
})

test('disconnecting after the last upload byte cancels preparation before acceptance', async (t) => {
  const { listen, jobs, uploadStarted } = fixture(t)
  const client = await (await listen()).login()
  const meta = metadata()
  const cancel = new AbortController()
  const posting = client.submit(meta, 'uploading', {}, cancel.signal)
  await Promise.race([uploadStarted, posting])
  const job = jobs.get(meta.id)
  assert.equal(job.complete, true)
  assert.ok(existsSync(join(job.folder, 'source')))
  // At this point the request is complete and only the response is pending.
  // Close the actual client connection while the synthetic probe is blocked.
  const interrupted = once(job.upload, 'abort', { signal: AbortSignal.timeout(2000) })
  cancel.abort()
  await assert.rejects(posting, { name: 'AbortError' })
  await interrupted
  assert.deepEqual(await list(client), [])
  assert.equal(job.encode, undefined)
  assert.equal(existsSync(job.folder), false)
  assert.equal(await submit(client, 'small', meta), meta.id)
})

test(
  'logging out stops a private download, an encode and a pending upload without disrupting another owner',
  { timeout: 10000 },
  async (t) => {
    const { listen, jobs, uploadStarted } = fixture(t)
    const { login } = await listen(remote)
    const a = await login()
    const b = await login()
    const large = await submit(a, 'large')
    const running = await submit(a, 'hold')
    const other = await submit(b)
    const meta = metadata()
    const uploading = a.submit(meta, 'uploading')
    await Promise.race([uploadStarted, uploading])
    assert(jobs.has(meta.id))
    assert(!(await list(a)).some((entry) => entry.id === meta.id))
    const stream = await a.stream(large)
    assert.equal(stream.statusCode, 200)
    assert.equal(Number(stream.headers['content-length']), 64 * 1024 ** 2)
    const done = new Promise((resolve) => stream.once('close', resolve))
    stream.on('error', () => {}) // Revocation resets the response in progress.
    await once(stream, 'data')
    stream.pause()
    assert.equal((await a.post('/api/logout')).status, 200)
    stream.resume()
    await done
    assert.equal(stream.complete, false)
    assert.notEqual((await uploading).status, 202)
    assert.equal(jobs.get(meta.id).upload.aborted, true)
    assert.equal(jobs.get(running).encode.aborted, true)
    assert.equal((await a.get(path(large))).status, 401)
    assert.equal((await a.post(path(other) + '/delete')).status, 401)
    for (const id of [large, running, meta.id]) assert.equal(existsSync(jobs.get(id).folder), false)
    assert.deepEqual((await b.get(path(other))).bytes, clip)
    const reopened = await login()
    assert.deepEqual(await list(reopened), [])
    assert.equal((await reopened.get(path(large))).status, 404)
  },
)

test('phone expiry revokes a valid cookie independently of file retention', async (t) => {
  const { listen, jobs } = fixture(t)
  let now = Date.now()
  const pairing = createPairing({ signal: new AbortController().signal, now: () => now, clearDevices() {} })
  const a = await (await listen({ ...remote, pairing })).login()
  const local = await (await listen()).login()
  const id = await submit(a)
  const hostId = await submit(local)
  now = pairing.status().expires
  for (const url of [library, path(id), path(id) + '?download=1']) {
    const res = await a.get(url)
    assert.equal(res.status, 401)
    assert.equal(res.json.pairing, true)
    assert(!res.bytes.includes(clip))
  }
  assert.equal((await a.post(path(id) + '/delete')).status, 401)
  assert.equal(existsSync(jobs.get(id).folder), false)
  assert.deepEqual(
    (await list(local)).map((row) => row.id),
    [hostId],
  )
  assert.deepEqual((await local.get(path(hostId))).bytes, clip)
})

test('a remote session timeout blocks reads and writes even when the export itself has time left', async (t) => {
  let clock = Date.now()
  t.mock.method(Date, 'now', () => clock)
  const { listen, jobs } = fixture(t)
  const { login } = await listen(remote)
  const a = await login()
  const id = await submit(a)
  clock += 7 * 24 * 60 * 60 * 1000
  assert.equal((await a.get(path(id), { range: 'bytes=0-1' })).status, 401)
  assert.equal(existsSync(jobs.get(id).folder), false, 'expiry must revoke before a new login or queue sweep')
  assert.equal((await a.submit(metadata())).status, 401)
  assert.equal((await a.post(path(id) + '/delete')).status, 401)
  assert.equal((await a.get()).status, 401)
  const b = await login()
  assert.equal((await b.get(path(id))).status, 404)
  assert.deepEqual(await list(b), [])
})
