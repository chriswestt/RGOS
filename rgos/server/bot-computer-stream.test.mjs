// Big files between the app and the bots' computer, with both real sides over a unix socket.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, symlink, truncate, utimes, writeFile } from 'node:fs/promises'
import { createServer, request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { createComputer } from '../computer/server.mjs'
import { createBotComputer } from './bot-computer.mjs'
import { BIG_FILE, FILE_MAX, MIB } from './attachment-size.mjs'

const secret = 'sk_' + 'live_' + 'k9L8'.repeat(8)
const vault = { values: () => [{ variable: 'STRIPE_KEY', value: secret }] }
const sha = (data) => createHash('sha256').update(data).digest('hex')

async function setup(t, options = {}) {
  const base = await realpath(await mkdtemp(join(tmpdir(), 'rs-')))
  const workspace = join(base, 'w')
  await mkdir(workspace)
  const socketPath = join(base, 's.sock')
  const server = createComputer({ workspace, processes: false, freeMin: 0, ...options })
  const urls = []
  server.prependListener('request', (req) => urls.push(req.url.split('?')[0]))
  server.prependListener('checkContinue', (req) => urls.push(req.url.split('?')[0]))
  server.listen(socketPath)
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await rm(base, { recursive: true, force: true })
  })
  return { base, workspace, socketPath, server, urls, computer: createBotComputer({ socketPath, vault }) }
}

// A file that is made as it is read, so the test never holds it.
function generated(size, step = MIB) {
  const block = Buffer.alloc(step)
  for (let i = 0; i < block.length; i += 4) block.writeUInt32LE((i * 2654435761) >>> 0, i)
  const hash = createHash('sha256')
  for (let at = 0; at < size; at += step) hash.update(block.subarray(0, Math.min(step, size - at)))
  function* source() {
    for (let at = 0; at < size; at += step) yield block.subarray(0, Math.min(step, size - at))
  }
  return { size, source, sha256: hash.digest('hex') }
}

// Nothing is left behind in a folder but the files asked for.
const names = (folder) => readdir(folder).catch(() => [])
async function until(check) {
  for (let i = 0; i < 300; i++) {
    if (await check()) return
    await sleep(10)
  }
  throw Error('Timed out waiting.')
}

test('a 200 MiB file goes both ways without being held whole', async (t) => {
  const { computer, workspace, urls } = await setup(t)
  const file = generated(200 * MIB)
  const before = process.memoryUsage().arrayBuffers
  let peak = 0
  const watch = () => (peak = Math.max(peak, process.memoryUsage().arrayBuffers - before))
  const source = function* () {
    for (const chunk of file.source()) {
      watch()
      yield chunk
    }
  }
  assert.deepEqual(await computer.put({ path: 'inbox/a/b/raw clip é.mp4', size: file.size, source }), { bytes: file.size })
  assert.equal((await stat(join(workspace, 'inbox/a/b/raw clip é.mp4'))).size, file.size)
  assert.deepEqual(await names(join(workspace, 'inbox/a/b')), ['raw clip é.mp4'])
  const back = await computer.open({ path: 'inbox/a/b/raw clip é.mp4' })
  assert.equal(back.size, file.size)
  const hash = createHash('sha256')
  let largest = 0
  for await (const chunk of back.stream) {
    largest = Math.max(largest, chunk.length)
    hash.update(chunk)
    watch()
  }
  back.close()
  assert.equal(hash.digest('hex'), file.sha256)
  assert.ok(largest <= 2 * MIB, 'largest piece held: ' + largest)
  assert.ok(peak < 150 * MIB, 'buffers grew by ' + Math.round(peak / MIB) + ' MiB')
  assert.deepEqual(urls, ['/streams', '/put-stream', '/take-stream'])
})

test('small and empty files still move, and a Buffer streams too', async (t) => {
  const { computer, workspace } = await setup(t)
  await computer.put({ path: 'a.txt', data: Buffer.from('hello') })
  await computer.put({ path: 'empty', data: Buffer.alloc(0) })
  await computer.put({ path: 'a.txt', data: Buffer.from('again') })
  assert.equal(await readFile(join(workspace, 'a.txt'), 'utf8'), 'again')
  assert.equal(String((await computer.take({ path: 'a.txt' })).data), 'again')
  assert.equal((await computer.take({ path: 'empty' })).data.length, 0)
  await assert.rejects(computer.take({ path: 'a.txt', max: 2 }), { expose: true, message: /too large/ })
  await assert.rejects(computer.take({ path: 'gone' }), { expose: true, message: /does not exist/ })
  assert.equal(await computer.has('/workspace/nope/a.txt'), false)
})

test('has says whether a copy is still there', async (t) => {
  const { computer } = await setup(t)
  await computer.put({ path: 'inbox/c/m/one two.mp4', data: Buffer.from('x') })
  assert.equal(await computer.has('inbox/c/m/one two.mp4'), true)
  assert.equal(await computer.has('inbox/c/m/other.mp4'), false)
  assert.equal(await computer.has('inbox/c/gone/one two.mp4'), false)
})

test('streams keep the same path rules as put and take', async (t) => {
  const { computer, base, workspace } = await setup(t)
  const outside = join(base, 'o')
  await mkdir(outside)
  await writeFile(join(outside, 'secret.txt'), 'outside')
  await symlink(outside, join(workspace, 'out'))
  await symlink(join(outside, 'new.txt'), join(workspace, 'dangling'))
  await mkdir(join(workspace, 'folder'))
  let read = false
  const source = () => {
    read = true
    return [Buffer.from('x')]
  }
  for (const path of ['../o/x', '/etc/x', '/tmp/x', 'out/x', 'dangling', 'folder', '.', '']) {
    await assert.rejects(computer.put({ path, size: 1, source }), { expose: true }, path)
    await assert.rejects(computer.take({ path }), { expose: true }, path)
  }
  // Refused before a byte of the file is asked for.
  assert.equal(read, false)
  assert.deepEqual(await names(outside), ['secret.txt'])
})

// A put by hand, to send what the client never would.
function put(socketPath, path, body, { size = body.length, digest = sha(body), end = true } = {}) {
  const req = request({
    socketPath,
    method: 'POST',
    path: `/put-stream?path=${encodeURIComponent(path)}&size=${size}`,
    agent: false,
    headers: { 'Transfer-Encoding': 'chunked', Trailer: 'x-rgos-sha256' },
  })
  const reply = new Promise((resolve, reject) => {
    req.on('error', reject)
    req.on('response', async (res) => {
      let text = ''
      for await (const chunk of res) text += chunk
      resolve({ status: res.statusCode, ...JSON.parse(text) })
    })
  })
  req.write(body)
  if (end) {
    req.addTrailers({ 'x-rgos-sha256': digest })
    req.end()
  }
  return { req, reply }
}

test('a wrong SHA-256 or length keeps nothing and leaves what was there', async (t) => {
  const { socketPath, workspace } = await setup(t)
  await writeFile(join(workspace, 'f'), 'old')
  for (const over of [{ digest: sha('other') }, { size: 100 }, { size: 2 }]) {
    const reply = await put(socketPath, 'f', Buffer.from('new bytes'), over).reply
    assert.ok(reply.status >= 400, JSON.stringify(over))
    assert.equal(typeof reply.error, 'string')
  }
  assert.equal(await readFile(join(workspace, 'f'), 'utf8'), 'old')
  assert.deepEqual(await names(workspace), ['f'])
})

test('a broken connection leaves no .part', async (t) => {
  const { computer, socketPath, workspace } = await setup(t)
  const { req, reply } = put(socketPath, 'big/f', Buffer.alloc(MIB), { size: 5 * MIB, end: false })
  reply.catch(() => {})
  await until(async () => (await names(join(workspace, 'big'))).some((name) => name.endsWith('.part')))
  req.destroy()
  await until(async () => !(await names(join(workspace, 'big'))).length)
  // The same when the file itself cannot be read to the end.
  async function* source() {
    yield Buffer.alloc(MIB)
    throw Object.assign(Error('The file is gone.'), { expose: true })
  }
  await assert.rejects(computer.put({ path: 'big/g', size: 2 * MIB, source }), { message: 'The file is gone.' })
  await until(async () => !(await names(join(workspace, 'big'))).length)
  // And a file shorter than it was said to be.
  await assert.rejects(computer.put({ path: 'big/h', size: 2 * MIB, source: () => [Buffer.alloc(3)] }), /changed while/)
  await until(async () => !(await names(join(workspace, 'big'))).length)
})

test('a stopped put stays a stop', async (t) => {
  const { computer, workspace } = await setup(t)
  const stop = new AbortController()
  async function* source() {
    yield Buffer.alloc(MIB)
    await sleep(20000, undefined, { signal: stop.signal })
  }
  const going = computer.put({ path: 'd/f', size: 2 * MIB, source }, stop.signal)
  await until(async () => (await names(join(workspace, 'd'))).length)
  stop.abort()
  await assert.rejects(going, { name: 'AbortError' })
  await until(async () => !(await names(join(workspace, 'd'))).length)
})

test('a file that does not fit beside what must stay free is refused plainly', async (t) => {
  const disk = { bavail: 1000, bsize: MIB }
  const { computer, workspace } = await setup(t, { freeMin: undefined, statfs: async () => disk })
  let read = false
  const source = () => {
    read = true
    return [Buffer.from('x')]
  }
  await assert.rejects(computer.put({ path: 'f', size: 1, source }), { expose: true, message: /disk is nearly full/ })
  assert.equal(read, false)
  assert.deepEqual(await names(workspace), [])
  disk.bavail = 3 * 1024 + 1
  await computer.put({ path: 'f', size: 1, source })
  await assert.rejects(computer.put({ path: 'g', size: 2 * MIB, source }), /nearly full/)
})

test('a saved key cut in two by a chunk border is not handed over', async (t) => {
  const { computer, workspace } = await setup(t)
  // The service reads 1 MiB at a time, so this key sits across two of its pieces.
  const data = Buffer.alloc(3 * MIB, 'a')
  data.write(secret, MIB - 10)
  await writeFile(join(workspace, 'f'), data)
  await assert.rejects(computer.take({ path: 'f', max: FILE_MAX }), { expose: true, holdsKey: true })
  const file = await computer.open({ path: 'f' })
  let got = 0
  await assert.rejects(async () => {
    for await (const chunk of file.stream) got += chunk.length
  }, /saved Vault key/)
  assert.ok(got <= MIB)
})

// The live computer from before this change: put and take in pieces, nothing else.
async function old(t, sizeOfTake = 0) {
  const base = await mkdtemp(join(tmpdir(), 'ro-'))
  const socketPath = join(base, 's.sock')
  const calls = []
  const held = []
  const server = createServer(async (req, res) => {
    let text = ''
    for await (const chunk of req) text += chunk
    calls.push(req.url)
    const reply = (status, body) => res.writeHead(status).end(JSON.stringify(body))
    if (req.url === '/put') {
      held.push(Buffer.from(JSON.parse(text).base64, 'base64'))
      return reply(200, { path: 'f' })
    }
    if (req.url === '/take') {
      const { offset, length } = JSON.parse(text)
      const size = sizeOfTake
      const data = Buffer.alloc(Math.max(0, Math.min(length, size - offset)), 'b')
      return reply(200, { base64: data.toString('base64'), size, done: offset + data.length >= size })
    }
    reply(404, { error: 'There is no such action.' })
  })
  server.listen(socketPath)
  await once(server, 'listening')
  t.after(async () => {
    server.closeAllConnections()
    server.close()
    await rm(base, { recursive: true, force: true })
  })
  return { calls, held, computer: createBotComputer({ socketPath }) }
}

test('a computer without streams gets files up to 100 MiB the old way', async (t) => {
  const { computer, calls, held } = await old(t, 2 * MIB + 5)
  const file = generated(2 * MIB + 5, 700_000)
  await computer.put({ path: 'f', size: file.size, source: file.source })
  assert.equal(sha(Buffer.concat(held)), file.sha256)
  assert.ok(held.every((piece) => piece.length <= MIB))
  await computer.put({ path: 'g', data: Buffer.from('x') })
  assert.equal((await computer.take({ path: 'f' })).data.length, 2 * MIB + 5)
  // Asked once, not for every file.
  assert.equal(calls.filter((url) => url === '/streams').length, 1)
})

test('a computer without streams says plainly that a big file waits for its update', async (t) => {
  const { computer, calls } = await old(t, BIG_FILE + 1)
  const needs = { expose: true, message: 'The bots\' computer needs its update before it can take a file this big.' }
  let read = false
  const source = () => {
    read = true
    return []
  }
  await assert.rejects(computer.put({ path: 'f', size: BIG_FILE + 1, source }), needs)
  assert.equal(read, false)
  await assert.rejects(computer.open({ path: 'f' }), needs)
  assert.ok(!calls.includes('/put'))
})

test('the computer’s file size limit is the app’s', async () => {
  const text = await readFile(new URL('../computer/server.mjs', import.meta.url), 'utf8')
  assert.match(text, /const FILE_MAX = 4 \* 1024 \* MB\n/)
  assert.equal(FILE_MAX, 4 * 1024 * MIB)
})

const day = 24 * 60 * 60 * 1000
async function aged(workspace, path, size, age) {
  await mkdir(join(workspace, path, '..'), { recursive: true })
  await writeFile(join(workspace, path), '')
  await truncate(join(workspace, path), size)
  const when = new Date(Date.now() - age)
  await utimes(join(workspace, path), when, when)
}

test('the computer removes nothing on its own but its own old half files', async (t) => {
  const { server, workspace } = await setup(t)
  // An unzipped file keeps its old date.
  await aged(workspace, 'inbox/c1/m1/from-zip.mov', BIG_FILE + 1, 2000 * day)
  await aged(workspace, 'inbox/c1/m1/mine.part', 5, 30 * day)
  await aged(workspace, 'inbox/c1/m1/.rgos-' + '12345678-1234-1234-1234-123456789012' + '.part', 5, 2 * day)
  assert.equal(await server.sweepParts(), 1)
  assert.deepEqual((await names(join(workspace, 'inbox/c1/m1'))).sort(), ['from-zip.mov', 'mine.part'])
})

test('clear removes only the named inbox file, and only at the size put there', async (t) => {
  const { computer, workspace, base } = await setup(t)
  await aged(workspace, 'inbox/c/m/a', 10, 0)
  await aged(workspace, 'inbox/c/m/b', 10, 0)
  await aged(workspace, 'agents/eva/a', 10, 0)
  await writeFile(join(base, 'outside'), 'keep')
  await symlink(join(base, 'outside'), join(workspace, 'inbox/c/m/link'))
  await symlink(join(workspace, 'agents'), join(workspace, 'inbox/c/out'))
  for (const path of ['agents/eva/a', 'inbox/c/m/../../../agents/eva/a', 'inbox/c/out/eva/a', '../outside'])
    await assert.rejects(computer.clear(path), /Only a copy in the inbox/, path)
  assert.deepEqual(await computer.clear('inbox/c/m/link'), { removed: false })
  assert.deepEqual(await computer.clear('inbox/c/m/a', { size: 11 }), { removed: false })
  assert.deepEqual(await computer.clear('inbox/c/m/a', { size: 10 }), { removed: true })
  assert.deepEqual(await computer.clear('inbox/c/m/a'), { removed: false, gone: true })
  assert.deepEqual(await computer.clear('inbox/c/none/a'), { removed: false, gone: true })
  assert.deepEqual((await names(join(workspace, 'inbox/c/m'))).sort(), ['b', 'link'])
  assert.ok(existsSync(join(workspace, 'agents/eva/a')))
  assert.equal(await readFile(join(base, 'outside'), 'utf8'), 'keep')
})
