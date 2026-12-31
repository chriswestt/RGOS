import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  copyFileSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { stageVision, sweepVision, trackVision } from './vision.mjs'

// One synthetic RGB pixel, no metadata.
const image = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4nxIAAAQZAbTjas6hAAAAAElFTkSuQmCC',
  'base64',
)
const digest = createHash('sha256').update(image).digest('hex')
const markers = (dir) => readdirSync(dir).filter((s) => s.startsWith('.vision-v1-'))
const scratch = (name) => realpathSync(mkdtempSync(join(tmpdir(), name)))

// The detached fixture stops itself even if an assertion interrupts the test.
const fake = String.raw`
const fs = require('node:fs')
const worker = process.ppid
if (process.argv[2] === 'login') {
  console.log('Logged in using ChatGPT')
} else if (process.argv[2] === 'exec' && process.argv.includes('--image') && fs.existsSync('frame.png')) {
  fs.readFileSync(0)
  fs.writeFileSync(__dirname + '/ready', JSON.stringify(process.cwd()))
  if (fs.existsSync(__dirname + '/complete')) {
    const text = JSON.stringify({ start: 0, end: 2, muted: true, cuts: [], captions: [] })
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }))
    console.log(JSON.stringify({ type: 'turn.completed' }))
  } else {
    setInterval(() => {
      if (worker !== process.ppid || !fs.existsSync(__dirname)) process.exit(0)
    }, 20)
    setTimeout(() => process.exit(1), 10000)
  }
} else process.exit(1)
`

function fixture(t) {
  const root = scratch('rgos-vision-process-')
  const data = join(root, 'data')
  const bin = join(root, 'mock.cjs')
  const workers = []
  t.after(async () => {
    for (const { child, closed } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    }
    rmSync(root, { recursive: true, force: true })
  })
  symlinkSync(new URL('.', import.meta.url), join(root, 'server'), 'dir')
  mkdirSync(join(root, 'dist'))
  writeFileSync(join(root, 'dist/index.html'), '<title>Fixture</title>')
  writeFileSync(bin, '#!' + process.execPath + '\n' + fake, { mode: 0o700 })
  mkdirSync(join(root, 'profiles', 'chatgpt'), { recursive: true, mode: 0o700 })
  function start() {
    const child = spawn(process.execPath, ['--preserve-symlinks-main', 'server/index.mjs'], {
      cwd: root,
      env: {
        HOME: root,
        TMPDIR: root,
        RGOS_PORT: '0',
        RGOS_DATA_DIR: data,
        RGOS_AUTH_DIR: join(root, 'profiles'),
        RGOS_CHATGPT_BIN: bin,
        RGOS_CHATGPT_SUBSCRIPTION_VERIFIED: '1',
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 20000,
      killSignal: 'SIGKILL',
    })
    let log = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (log += chunk))
    const worker = { child, closed: once(child, 'close'), log: () => log }
    workers.push(worker)
    return worker
  }
  async function launch() {
    const worker = start()
    const origin = await t.waitFor(
      () => {
        const ready = worker.log().match(/RGOS is ready at (http:\/\/127\.0\.0\.1:\d+)\n/)
        assert.ok(ready, worker.log())
        return ready[1]
      },
      { timeout: 6000 },
    )
    const { csrf_token } = await (await fetch(origin + '/api/v1/auth/csrf')).json()
    async function post(path, body, headers = {}) {
      const res = await fetch(origin + path, {
        method: 'POST',
        signal: AbortSignal.timeout(12000),
        headers: { origin, 'x-csrf-token': csrf_token, 'content-type': 'application/json', ...headers },
        body: Buffer.isBuffer(body) ? body : JSON.stringify(body),
      })
      const result = await res.json()
      assert.ok(res.ok, result.error)
      return result
    }
    function review(botId) {
      const review = {
        botId,
        instruction: 'Mute this clip.',
        duration: 2,
        start: 0,
        end: 2,
        cuts: [],
        position: 0,
        muted: false,
        times: [0],
        digest,
        confirmed: true,
        requestId: randomUUID(),
      }
      return post('/api/studio/visual-suggest', image, {
        'content-type': 'image/png',
        'x-rgos-review': encodeURIComponent(JSON.stringify(review)),
      })
    }
    return { ...worker, post, review }
  }
  return { root, data, launch, start }
}

for (const route of ['Studio', 'chat']) {
  test(route + ' crash recovery runs under the worker lock and leaves saved attachments alone', async (t) => {
    const f = fixture(t)
    const worker = await f.launch()
    const { botId, threadId } = await worker.post('/api/action', {
      type: 'createBot',
      name: 'Test',
      order: ['chatgpt'],
    })
    let interrupted, attachment
    if (route === 'Studio') {
      interrupted = assert.rejects(worker.review(botId), /fetch failed|terminated/)
    } else {
      const { id } = await worker.post('/api/attachments', image, {
        'content-type': 'application/octet-stream',
        'x-rgos-name': 'sample.png',
      })
      attachment = join(f.data, 'attachments', id)
      await worker.post('/api/action', {
        type: 'send',
        model: 'chatgpt',
        threadId,
        requestId: randomUUID(),
        text: 'What color?',
        attachmentIds: [id],
        vision: { confirmed: true, digest },
      })
    }
    const staged = () => JSON.parse(readFileSync(join(f.root, 'ready'), 'utf8'))
    const cwd = await t.waitFor(staged, { timeout: 6000 })
    const frame = join(cwd, 'frame.png')
    assert.deepEqual(readFileSync(frame), image)
    assert.equal(markers(f.data).length, 1)
    const other = f.start()
    assert.deepEqual(await other.closed, [1, null], other.log())
    assert.match(other.log(), /Another RGOS worker/)
    assert.deepEqual(readFileSync(frame), image)

    worker.child.kill('SIGKILL')
    await worker.closed
    await interrupted
    assert.deepEqual(readFileSync(frame), image)
    const next = await f.launch()
    assert.equal(existsSync(cwd), false)
    assert.deepEqual(markers(f.data), [])
    if (attachment) assert.deepEqual(readFileSync(attachment), image)

    writeFileSync(join(f.root, 'complete'), '')
    assert.equal((await next.review(botId)).provider, 'chatgpt')
    assert.notEqual(staged(), cwd)
    assert.equal(existsSync(staged()), false)
    assert.deepEqual(markers(f.data), [])
  })
}

test('recovery ignores unregistered, replaced or linked files and never recurses', async (t) => {
  const own = (name) => {
    const path = scratch(name)
    t.after(() => rmSync(path, { recursive: true, force: true }))
    return path
  }
  const data = own('rgos-instance-')
  const backup = own('rgos-backup-')
  const auth = own('rgos-mock-auth-')
  const stage = async () => {
    const dir = own('rgos-turn-')
    await stageVision(dir, auth, image, undefined, trackVision(data))
    return join(dir, 'frame.png')
  }
  const exact = await stage()
  const unknown = join(exact, '..', 'leave-me')
  writeFileSync(unknown, 'kept')
  const untracked = join(own('rgos-turn-'), 'frame.png')
  writeFileSync(untracked, image, { mode: 0o600 })
  const linked = await stage()
  linkSync(linked, join(data, 'other-link'))
  const replaced = await stage()
  renameSync(replaced, replaced + '.saved')
  writeFileSync(replaced, 'replacement', { mode: 0o600 })
  const symlink = await stage()
  renameSync(symlink, symlink + '.saved')
  symlinkSync(untracked, symlink)

  for (const name of markers(data)) copyFileSync(join(data, name), join(backup, name))
  sweepVision(backup)
  assert.deepEqual(readFileSync(exact), image)
  sweepVision(data)
  assert.equal(existsSync(exact), false)
  assert.equal(readFileSync(unknown, 'utf8'), 'kept')
  assert.equal(readFileSync(replaced, 'utf8'), 'replacement')
  assert.ok(lstatSync(symlink).isSymbolicLink())
  assert.deepEqual(readFileSync(linked), image)
  assert.deepEqual(readFileSync(untracked), image)
})
