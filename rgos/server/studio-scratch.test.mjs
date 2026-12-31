import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import {
  chmodSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { sweepStudioScratch } from './studio.mjs'

const file = (path, bytes = 'synthetic') => writeFileSync(path, bytes, { mode: 0o600 })

test('a competing worker leaves a live upload alone and a restart clears the interrupted render', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'rgos-scratch-worker-'))
  const data = join(dir, 'data')
  const workers = []
  t.after(async () => {
    for (const { child, closed } of workers) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL')
      await closed
    }
    rmSync(dir, { recursive: true, force: true })
  })
  symlinkSync(new URL('.', import.meta.url), join(dir, 'server'), 'dir')
  mkdirSync(join(dir, 'dist'))
  file(join(dir, 'dist/index.html'), '<title>Test</title>')
  // Only tool discovery runs. The body never finishes, so no encoding starts.
  for (const tool of ['ffmpeg', 'ffprobe'])
    writeFileSync(join(dir, tool), '#!' + process.execPath + '\nconsole.log("aac libx264\\n fd")', {
      mode: 0o700,
    })
  function start() {
    const child = spawn(process.execPath, ['--preserve-symlinks-main', 'server/index.mjs'], {
      cwd: dir,
      env: { HOME: dir, TMPDIR: dir, PATH: dir, RGOS_DATA_DIR: data, RGOS_PORT: '0' },
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15000,
      killSignal: 'SIGKILL',
    })
    let log = ''
    for (const stream of [child.stdout, child.stderr]) stream.on('data', (chunk) => (log += chunk))
    const worker = { child, closed: once(child, 'close'), log: () => log }
    workers.push(worker)
    return worker
  }
  const ready = (worker) =>
    t.waitFor(
      () => {
        const origin = worker.log().match(/RGOS is ready at (http:\/\/127\.0\.0\.1:\d+)/)?.[1]
        assert.ok(origin, worker.log())
        return origin
      },
      { timeout: 5000 },
    )
  const running = start()
  const origin = await ready(running)
  const { csrf_token } = await (await fetch(origin + '/api/v1/auth/csrf')).json()
  const edit = { start: 0, end: 2, muted: true, overlays: [], audio: { frames: 44100, start: 0, level: 60 } }
  const upload = request(origin + '/api/studio/render', {
    method: 'POST',
    agent: false,
    headers: { origin, 'x-csrf-token': csrf_token, 'x-rgos-edit': encodeURIComponent(JSON.stringify(edit)) },
  })
  upload.on('error', () => {}) // SIGKILL drops this unfinished request.
  upload.write(Buffer.alloc(44100 * 4))
  upload.write('partial-video')
  const scratch = await t.waitFor(
    () => {
      const folder = join(
        data,
        readdirSync(data).find((name) => name.startsWith('.studio-')),
      )
      assert.equal(readFileSync(join(folder, 'source'), 'utf8'), 'partial-video')
      assert.equal(lstatSync(join(folder, 'source.pcm')).size, 44100 * 4)
      return folder
    },
    { timeout: 5000 },
  )
  const other = start()
  assert.deepEqual(await other.closed, [1, null])
  assert.match(other.log(), /Another RGOS worker/)
  assert.ok(existsSync(scratch))
  running.child.kill('SIGKILL')
  await running.closed
  upload.destroy()
  assert.ok(existsSync(scratch))
  file(join(scratch, 'edit.mp4'))
  await ready(start())
  assert.equal(existsSync(scratch), false)
})

test('sweeping leaves unmarked, unknown, linked and non-private contents intact', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'rgos-scratch-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const data = join(root, 'data')
  mkdirSync(data, { mode: 0o700 })
  const target = join(root, 'keep')
  file(target)
  function folder(name = '.studio-' + randomUUID(), parent = data) {
    const path = join(parent, name)
    mkdirSync(path, { mode: 0o700 })
    const marker = join(path, '.rgos-v1' + name)
    file(join(path, 'source'))
    return { path, marker }
  }
  folder('.studio-old123')
  folder()
  const protectedFolders = [
    ({ path }) => file(join(path, 'unrelated')),
    ({ path }) => mkdirSync(join(path, 'nested')),
    ({ path }) => symlinkSync(target, join(path, 'edit.mp4')),
    ({ path }) => linkSync(target, join(path, 'source.pcm')),
    ({ path }) => chmodSync(join(path, 'source'), 0o644),
    ({ path }) => chmodSync(path, 0o755),
    ({ marker }) => file(marker, 'wrong'),
  ]
  for (const change of protectedFolders) {
    const item = folder()
    file(item.marker, '')
    change(item)
  }
  symlinkSync(target, folder().marker)
  const name = '.studio-' + randomUUID()
  const outside = folder(name, root)
  file(outside.marker, '')
  symlinkSync(outside.path, join(data, name))
  const viaLink = join(root, 'alias')
  symlinkSync(data, viaLink)
  const snapshot = () => readdirSync(data, { recursive: true }).sort()
  const before = snapshot()
  const good = folder()
  file(good.marker, '')
  sweepStudioScratch(viaLink)
  assert.ok(existsSync(good.path))
  sweepStudioScratch(data)
  sweepStudioScratch(data)
  assert.deepEqual(snapshot(), before)
  assert.equal(readFileSync(target, 'utf8'), 'synthetic')
  assert.equal(readFileSync(join(outside.path, 'source'), 'utf8'), 'synthetic')
})
