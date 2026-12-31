// Private worker fixtures only. Capture real staged PNGs, restart the renderer
// with no attachment DB, and verify the resulting MP4 with the installed tools.
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'
import { PassThrough, Readable } from 'node:stream'
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createAttachments } from './attachments.mjs'
import { createExports } from './exports.mjs'
import { createStudio } from './studio.mjs'

const edit = { start: 0.5, end: 3.5, cuts: [{ start: 1.5, end: 2.5 }], muted: false, overlays: [] }
const ok = () => true
const live = new AbortController().signal
function request(body, headers) {
  const req = body instanceof Readable ? body : Readable.from([body])
  req.headers = headers
  req.headersDistinct = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k, [v]]))
  req.complete = !(body instanceof PassThrough)
  return req
}
function video(bytes, patch = {}, headers = {}) {
  return request(bytes, {
    'x-rgos-edit': encodeURIComponent(JSON.stringify({ ...edit, ...patch })),
    ...headers,
  })
}

async function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-prepared-'))
  const storage = { status: () => ({ state: 'ok', freeBytes: 5 * 1024 ** 3 }) }
  const attachments = createAttachments({ directory, storage })
  const db = new DatabaseSync(':memory:')
  db.exec('CREATE TABLE messages(id TEXT PRIMARY KEY)')
  attachments.init(db)
  const close = () => {
    attachments.close()
    if (db.isOpen) db.close()
  }
  t.after(() => {
    close()
    rmSync(directory, { recursive: true, force: true })
  })
  const studio = createStudio({ directory, storage, attachments })
  const ready = await studio.status()
  if (!ready.available) {
    t.skip(ready.reason)
    return
  }
  const ff = (...args) =>
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], { cwd: directory, timeout: 15000 })
  ff('-f', 'lavfi', '-i', 'color=black:r=30:d=4:s=160x90', '-c:v', 'libx264', 'clip.mp4')
  const source = readFileSync(join(directory, 'clip.mp4'))
  const job = () => mkdtempSync(join(directory, 'job-'))
  const png = (color) =>
    ff(
      '-f',
      'lavfi',
      '-i',
      'color=' + color + ':s=160x30,format=rgba',
      '-frames:v',
      '1',
      '-c:v',
      'png',
      '-f',
      'image2pipe',
      'pipe:1',
    )
  const upload = async (body, staged = true) =>
    (
      await attachments.upload(
        request(body, {
          'x-rgos-name': 'private-image.png',
          'content-type': 'image/png',
          'content-length': String(body.length),
          ...(staged && { 'x-rgos-purpose': 'studio' }),
        }),
        ok,
      )
    ).id
  return {
    directory,
    storage,
    studio,
    close,
    job,
    ff,
    source,
    png,
    upload,
    staged: () => readdirSync(join(directory, 'attachments')),
  }
}

test('prepared export survives restart with a cut, overlay, timed caption stream and private mix', async (t) => {
  const f = await fixture(t)
  if (!f) return
  const job = f.job()
  const blank = f.png('black@0'),
    green = f.png('lime'),
    red = f.png('red')
  const captions = Buffer.concat([blank, green, blank])
  const pcm = f.ff(
    '-f',
    'lavfi',
    '-i',
    'anoisesrc=r=44100:d=1:a=0.5:seed=7',
    '-ac',
    '2',
    '-f',
    's16le',
    'pipe:1',
  )
  const body = Buffer.concat([pcm, f.source])
  const chunks = Readable.from([
    body.subarray(0, 6),
    body.subarray(6, pcm.length + 1),
    body.subarray(pcm.length + 1),
  ])
  const req = video(chunks, {
    ignored: 'private junk',
    overlays: [{ id: await f.upload(red), start: 0.75, end: 1.25, extra: 'private layer' }],
    track: { id: await f.upload(captions), frames: [0, 30, 51], placement: 'top' },
    audio: { frames: 44100, start: 0.5, level: 80, filename: 'private voice' },
  })
  const plan = await f.studio.prepareExport(req, ok, live, job)
  assert.deepEqual(f.staged(), [])
  f.close()
  const json = JSON.stringify(plan)
  assert.doesNotMatch(json, /private|\.png|\.mp4|\.pcm|\/tmp/)
  assert.deepEqual([plan.version, plan.width, plan.height, plan.duration], [1, 160, 90, 2])
  for (const [name, bytes] of [
    ['source', f.source],
    ['source.pcm', pcm],
    ['layer-0.png', red],
    ['captions.png', captions],
  ]) {
    const path = join(job, name)
    assert.deepEqual(readFileSync(path), bytes)
    assert.equal(statSync(path).mode & 0o777, 0o600)
  }
  // A fresh renderer must not need any original handles or staged uploads.
  const restarted = createStudio({ directory: f.directory, storage: f.storage })
  const progress = []
  const result = await restarted.encodeExport(job, JSON.parse(json), live, (n) => progress.push(n))
  const output = join(job, 'edit.mp4')
  assert.equal(result.size, statSync(output).size)
  assert.equal(statSync(output).mode & 0o777, 0o600)
  assert.equal(progress[0], 0)
  assert.ok(progress.some((n) => n > 0 && n < 1))
  assert.equal(progress.at(-1), 1)
  assert.ok(progress.every((n, i) => !i || n > progress[i - 1]))
  const pixel = (at) =>
    f.ff(
      '-ss',
      String(at),
      '-i',
      output,
      '-frames:v',
      '1',
      '-vf',
      'crop=4:4:80:12,scale=1:1',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    )
  assert.ok(Math.max(...pixel(0.1)) < 25)
  assert.ok(pixel(0.5)[0] > 200)
  assert.ok(pixel(1.4)[1] > 200)
  assert.ok(Math.max(...pixel(1.9)) < 25)
  const audio = f.ff('-i', output, '-vn', '-ar', '8000', '-ac', '1', '-f', 's16le', 'pipe:1')
  const peak = (at) => {
    let highest = 0
    for (let i = 0; i < 800; i++)
      highest = Math.max(highest, Math.abs(audio.readInt16LE((8000 * at + i) * 2)))
    return highest
  }
  assert.ok(peak(0.2) < 100 && peak(0.8) > 1000 && peak(1.75) < 100)
  await assert.rejects(restarted.encodeExport(job, plan, live), { status: 400 })
  assert.equal(result.size, statSync(output).size)
  unlinkSync(output)
  truncateSync(join(job, 'source.pcm'), pcm.length - 4)
  await assert.rejects(restarted.encodeExport(job, plan, live), { status: 400 })
  assert.equal(existsSync(output), false)
})

test('queue restarts an interrupted local encode, replaces partial output and releases private inputs', async (t) => {
  const f = await fixture(t)
  if (!f) return
  const { directory, storage, studio } = f
  let dir
  const first = createExports({
    directory,
    storage,
    studio: {
      ...studio,
      encodeExport(folder, plan, signal, onProgress) {
        return studio.encodeExport(folder, plan, signal, (n) => {
          onProgress(n)
          // Interrupt an actual FFmpeg pass before output verification.
          if (n > 0 && n < 1) {
            dir = folder
            first.close()
          }
        })
      },
    },
  })
  t.after(() => first.close())
  const id = randomUUID()
  const access = { scope: 'local', valid: ok, hasThread: (key) => key === 'synthetic' }
  const overlay = await f.upload(f.png('red'))
  const submitted = await first.submit(
    video(f.source, { overlays: [{ id: overlay, start: 1, end: 2 }] }),
    { id, threadId: 'synthetic', name: 'Synthetic.mp4' },
    access,
  )
  assert.equal(submitted.status, 'queued')
  await t.waitFor(() => assert.ok(dir), { timeout: 10000 })
  await first.close()
  assert.deepEqual(f.staged(), [])
  f.close()
  const output = join(dir, 'edit.mp4')
  writeFileSync(output, 'partial', { mode: 0o600 })
  const second = createExports({ directory, storage, studio: createStudio({ directory, storage }) })
  t.after(() => second.close())
  await t.waitFor(() => assert.equal(second.list('local')[0]?.status, 'ready'), { timeout: 10000 })
  const [row] = second.list('local')
  assert.equal(row.id, id)
  assert.equal(row.progress, 100)
  assert.equal(row.size, statSync(output).size)
  assert.deepEqual(readdirSync(dir), ['edit.mp4'])
  assert.deepEqual(second.list('another-device'), [])
  assert.equal(readFileSync(output).toString('latin1', 4, 8), 'ftyp')
  await second.close()
})

test('foreground and background uploads cannot both spend the same free disk space', async (t) => {
  const f = await fixture(t)
  if (!f) return
  f.storage.status = () => ({ freeBytes: 1024 ** 3 + 820 * 1024 ** 2 })
  const res = new PassThrough()
  const foreground = assert.rejects(f.studio.render(video(new PassThrough()), res, ok), {
    name: 'AbortError',
  })
  await t.waitFor(() => assert.ok(readdirSync(f.directory).some((name) => name.startsWith('.studio-'))))
  const job = f.job()
  const prepare = () => f.studio.prepareExport(video(f.source), ok, live, job)
  await assert.rejects(prepare(), { status: 507 })
  assert.deepEqual(readdirSync(job), [])
  res.emit('close')
  await foreground
  const plan = await prepare()
  assert.equal(plan.bytes, f.source.length)
})

test('background prepare enforces sign-in, staged inputs, declared sizes, range and storage checks', async (t) => {
  const f = await fixture(t)
  if (!f) return
  const prepare = (req, valid = ok) => f.studio.prepareExport(req, valid, live, f.job())
  await assert.rejects(
    prepare(video(f.source), () => false),
    { status: 401 },
  )
  let valid = 0
  await assert.rejects(
    prepare(video(f.source), () => ++valid < 3),
    { status: 401 },
  )
  await assert.rejects(prepare(video(f.source, {}, { 'content-length': String(251 * 1024 ** 2) })), {
    status: 413,
  })
  await assert.rejects(prepare(video(f.source, { end: 25 })), { status: 400 })
  const red = f.png('red')
  const draft = await f.upload(red, false)
  await assert.rejects(prepare(video(f.source, { overlays: [{ id: draft, start: 1, end: 2 }] })), {
    status: 400,
  })
  const id = await f.upload(red)
  await assert.rejects(prepare(video(f.source, { track: { id, frames: [0, 1], placement: 'bottom' } })), {
    status: 400,
  })
  assert.deepEqual(f.staged(), [draft])
  const job = f.job()
  const plan = await f.studio.prepareExport(video(f.source), ok, live, job)
  f.storage.status = () => ({ freeBytes: 1024 })
  await assert.rejects(prepare(video(f.source)), { status: 507 })
  await assert.rejects(f.studio.encodeExport(job, plan, live), { status: 507 })
  assert.equal(existsSync(join(job, 'edit.mp4')), false)
})

test('restart revalidates the entire edit and rejects substituted files before starting FFmpeg', async (t) => {
  const f = await fixture(t)
  if (!f) return
  const job = f.job()
  const layer = await f.upload(f.png('white'))
  const plan = await f.studio.prepareExport(
    video(f.source, { overlays: [{ id: layer, start: 1, end: 2 }] }),
    ok,
    live,
    job,
  )
  const render = (value = plan) => f.studio.encodeExport(job, value, live)
  for (const bad of [
    null,
    { ...plan, version: 2 },
    { ...plan, bytes: -1 },
    { ...plan, width: 60000 },
    { ...plan, extra: 'x'.repeat(16384) },
    ...[
      { cuts: [{ start: 1, end: 9 }] },
      { end: 999 },
      { muted: 1 },
      { originalLevel: -1 },
      { audio: { frames: 1e9, start: 0, level: 14 } },
      { overlays: [{ id: '../invalid', start: 1, end: 2 }] },
      { filter: 'not allowed' },
    ].map((changes) => ({ ...plan, edit: { ...plan.edit, ...changes } })),
  ]) {
    await assert.rejects(render(bad), { status: 400 })
  }
  const source = join(job, 'source'),
    duplicate = join(job, 'dup'),
    output = join(job, 'edit.mp4')
  chmodSync(source, 0o644)
  await assert.rejects(render(), { status: 400 })
  chmodSync(source, 0o600)
  linkSync(source, duplicate)
  await assert.rejects(render(), { status: 400 })
  unlinkSync(duplicate)
  renameSync(source, duplicate)
  symlinkSync(duplicate, source)
  await assert.rejects(render())
  unlinkSync(source)
  renameSync(duplicate, source)
  const elsewhere = join(f.directory, 'unexpected')
  symlinkSync(elsewhere, output)
  await assert.rejects(render(), { status: 400 })
  assert.equal(existsSync(elsewhere), false)
  unlinkSync(output)
  truncateSync(join(job, 'layer-0.png'), 12)
  await assert.rejects(render(), { status: 400 })
  assert.equal(existsSync(output), false)
})

test('a stalled foreground request and waiting job cancel cleanly, encoding reports abort and releases the slot', async (t) => {
  const f = await fixture(t)
  if (!f) return
  const job = f.job()
  const plan = await f.studio.prepareExport(video(f.source), ok, live, job)
  const waiting = new AbortController()
  const req = video(new PassThrough())
  const res = new PassThrough()
  const foreground = assert.rejects(f.studio.render(req, res, ok), { name: 'AbortError' })
  await t.waitFor(() => assert.ok(readdirSync(f.directory).some((name) => name.startsWith('.studio-'))))
  const queued = assert.rejects(f.studio.encodeExport(job, plan, waiting.signal), { name: 'AbortError' })
  waiting.abort()
  await queued
  const running = new AbortController()
  const seen = []
  const encode = f.studio.encodeExport(job, plan, running.signal, (n) => {
    seen.push(n)
    if (n > 0 && n < 1) running.abort()
  })
  const result = assert.rejects(encode, { name: 'AbortError' })
  res.emit('close')
  await foreground
  await result
  assert.ok(seen.length >= 2 && !seen.includes(1))
  rmSync(join(job, 'edit.mp4'), { force: true })
  const output = await f.studio.encodeExport(job, plan, live)
  assert.ok(output.size > 0)
  const cancel = new AbortController()
  const another = f.job()
  const pending = assert.rejects(
    f.studio.prepareExport(video(new PassThrough()), ok, cancel.signal, another),
    { name: 'AbortError' },
  )
  await t.waitFor(() => assert.ok(existsSync(join(another, 'source'))))
  cancel.abort()
  await pending
})
