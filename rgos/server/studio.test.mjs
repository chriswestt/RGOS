import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createAttachments } from './attachments.mjs'
import { createApp } from './http.mjs'
import { createRuntime } from './runtime.mjs'
import { createStudio } from './studio.mjs'
import { frameLayout, original, readFraming } from '../../web/rgos/studio-framing.ts'
import { mixRate, storedAudio } from '../../web/rgos/studio-mix.ts'

const edit = { start: 0.5, end: 2.5, muted: false, overlays: [] }
const renderPath = '/api/studio/render'

async function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-studio-test-'))
  const storage = { status: () => ({ freeBytes: 4 * 1024 ** 3 }) }
  const attachments = createAttachments({ directory, storage })
  const runtime = createRuntime({
    path: ':memory:',
    attachments,
    memoryOptions: { env: {} },
    availability: async () => ({}),
    runWithFallback: () => assert.fail('Unexpected chat'),
  })
  const studio = createStudio({ directory, storage, attachments, ...options })
  const server = createApp({ runtime, attachments, studio, push: {} })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
    attachments.close()
    runtime.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const origin = 'http://127.0.0.1:' + server.address().port
  const { csrf_token } = await (await fetch(origin + '/api/v1/auth/csrf')).json()
  const post = (path, body, headers) =>
    fetch(origin + path, {
      method: 'POST',
      body,
      headers: { origin, 'x-csrf-token': csrf_token, ...headers },
    })
  return {
    directory,
    storage,
    health: async () => (await fetch(origin + '/api/studio')).json(),
    scan: (body, changes = {}, overrides = {}) =>
      post('/api/studio/pauses', body, {
        'x-rgos-edit': encodeURIComponent(JSON.stringify({ ...edit, ...changes })),
        ...overrides,
      }),
    export: (body, changes = {}, overrides = {}) =>
      post(renderPath, body, {
        'x-rgos-edit': encodeURIComponent(JSON.stringify({ ...edit, ...changes })),
        ...overrides,
      }),
    overlay: async (body, scratch = true) => {
      const response = await post('/api/attachments', body, {
        'x-rgos-name': 'overlay.png',
        ...(scratch && { 'x-rgos-purpose': 'studio' }),
      })
      assert.equal(response.status, 201)
      return (await response.json()).id
    },
    files: () => readdirSync(join(directory, 'attachments')),
    idle: () =>
      t.waitFor(() => assert.ok(!readdirSync(directory).some((name) => name.startsWith('.studio-')))),
  }
}

test('Studio rejects missing CSRF, invalid edits and unconfigured render tools', async (t) => {
  const f = await fixture(t, { dirs: [] })
  const status = await f.health()
  assert.equal(status.available, false)
  assert.match(status.reason, /FFmpeg/)
  const clip = Buffer.from('not a source')
  assert.equal((await f.export(clip, {}, { 'x-csrf-token': 'missing' })).status, 403)
  assert.equal((await f.export(clip, {}, { 'x-rgos-edit': '%zz' })).status, 400)
  for (const invalid of [
    { start: -1 },
    { end: 0.5 },
    { end: 601 },
    { start: '0' },
    { muted: 'false' },
    { originalLevel: -1 },
    { originalLevel: '25' },
    { originalLevel: 101 },
    { audio: null },
    { audio: { frames: mixRate, level: 50, start: 1.05 } },
    { audio: { frames: mixRate, level: 101, start: 0 } },
    { audio: { frames: 12, level: 30, start: 0 } },
    { audio: { frames: mixRate, level: 30, start: -1 } },
    { audio: { frames: 3000.1, level: 30, start: 0 } },
    { end: 600, audio: { frames: mixRate * 300 + 1, level: 30, start: 0 } },
    { framing: null },
    { framing: [] },
    { framing: { ...original, shape: '4096:4096' } },
    { framing: { ...original, mode: 'expand' } },
    { framing: { ...original, position: 101 } },
    { framing: { ...original, position: -1 } },
    { framing: { ...original, position: 0.5 } },
    { framing: { ...original, position: '50' } },
    { framing: { ...original, width: 8000 } },
    { cuts: null },
    { cuts: [{ start: -1, end: 1 }] },
    { cuts: [{ start: 0.51, end: 1 }] },
    { cuts: [{ start: 1, end: 2.5 }] },
    { cuts: [{ start: '1', end: 1.2 }] },
    { cuts: [{ start: 1, end: 1.01 }] },
    {
      cuts: [
        { start: 1, end: 1.8 },
        { start: 1.6, end: 2 },
      ],
    },
    {
      cuts: [
        { start: 1.9, end: 2 },
        { start: 1, end: 1.2 },
      ],
    },
    { cuts: Array.from({ length: 17 }, (_, i) => ({ start: 0.6 + i * 0.1, end: 0.65 + i * 0.1 })) },
    { overlays: Array(13).fill({ id: 'a'.repeat(36), start: 0, end: 2 }) },
    { overlays: [{ id: '../file', start: 0, end: 2 }] },
  ])
    assert.equal((await f.export(clip, invalid)).status, 400)
  assert.equal((await f.export(clip)).status, 503)
  assert.equal((await f.scan(clip, {}, { 'x-csrf-token': 'wrong' })).status, 403)
  assert.equal((await f.scan(clip, { cuts: null })).status, 400)
  assert.equal((await f.scan(clip, { overlays: [{ id: 'f'.repeat(36), start: 1, end: 2 }] })).status, 400)
  assert.equal((await f.scan(clip)).status, 503)
  await f.idle()
})

test('Studio projects strip source audio and reject damaged audio references', () => {
  const data = {
    name: 'Voice.wav',
    bytes: 8000,
    sample: 'ab'.repeat(32),
    duration: 10,
    start: 0,
    offset: 0,
    end: 6,
    level: 40,
  }
  assert.deepEqual(storedAudio({ ...data, file: new File(['secret'], data.name), data: 'private' }), data)
  for (const invalid of [{ duration: 301 }, { bytes: 1e9 }, { sample: 'bad' }, { level: -1 }, { end: 11 }])
    assert.equal(storedAudio({ ...data, ...invalid }), null)
})

test('Studio mixes a private PCM prefix over cuts, muted clips and silent sources', async (t) => {
  const f = await fixture(t)
  const status = await f.health()
  if (!status.available) return t.skip(status.reason)
  const ffmpeg = (...args) =>
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], { cwd: f.directory, timeout: 10000 })
  ffmpeg(
    '-f',
    'lavfi',
    '-i',
    'color=black:s=160x90:r=30:d=4',
    '-f',
    'lavfi',
    '-i',
    'sine=f=300:d=4',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    'video.mp4',
  )
  ffmpeg('-i', 'video.mp4', '-an', '-c:v', 'copy', 'silent.mp4')
  const pcm = ffmpeg(
    '-f',
    'lavfi',
    '-i',
    'sine=f=1200:d=1',
    '-ar',
    String(mixRate),
    '-ac',
    '2',
    '-f',
    's16le',
    'pipe:1',
  )
  const mix = {
    audio: { start: 0.5, frames: mixRate, level: 50 },
    end: 3.5,
    originalLevel: 25,
    cuts: [{ start: 1.5, end: 2.5 }],
  }
  assert.equal((await f.scan(pcm, mix)).status, 400)
  assert.equal((await f.export(pcm, mix)).status, 422)
  await f.idle()
  for (const mode of ['video', 'muted', 'silent']) {
    const video = readFileSync(join(f.directory, mode === 'silent' ? 'silent.mp4' : 'video.mp4'))
    const res = await f.export(Buffer.concat([pcm, video]), { ...mix, muted: mode === 'muted' })
    assert.equal(res.status, 200, mode)
    writeFileSync(join(f.directory, 'out.mp4'), Buffer.from(await res.arrayBuffer()))
    const data = ffmpeg('-i', 'out.mp4', '-vn', '-ar', '8000', '-ac', '1', '-f', 's16le', 'pipe:1')
    const tone = (time, hz) => {
      let x = 0,
        y = 0
      for (let i = 0; i < 800; i++) {
        const s = data.readInt16LE(2 * (time * 8000 + i))
        x += s * Math.cos((i * hz * Math.PI) / 4000)
        y += s * Math.sin((i * hz * Math.PI) / 4000)
      }
      return Math.hypot(x, y) / 400
    }
    for (const at of [0.15, 0.65, 1.05, 1.65]) {
      const original = tone(at, 300),
        added = tone(at, 1200)
      assert.ok(
        mode === 'video' ? original > 450 && original < 1250 : original < 60,
        mode + ' source ' + original,
      )
      assert.ok(at > 0.5 && at < 1.5 ? added > 1050 && added < 1800 : added < 60, mode + ' added ' + added)
    }
    await f.idle()
    assert.deepEqual(f.files(), [])
  }
})

test('Studio frame calculations bound all intermediate images and retain the legacy default', () => {
  assert.deepEqual(readFraming(undefined), original)
  assert.equal(readFraming({ ...original, position: NaN }), null)
  const old = frameLayout({ width: 3840, height: 2160 }, original)
  assert.deepEqual([old.width, old.height, old.left, old.top, old.crop], [1920, 1080, 0, 0, undefined])
  for (const [width, height] of [
    [3840, 2160],
    [29, 73],
    [12, 18000],
    [640, 480],
    [900000, 10],
  ]) {
    for (const shape of ['1:1', '16:9', '9:16']) {
      for (const mode of ['fit', 'fill']) {
        const p = frameLayout({ width, height }, { shape, mode, position: 100 })
        assert.equal(p.width / p.height, shape === '1:1' ? 1 : shape === '16:9' ? 16 / 9 : 9 / 16)
        for (const n of [p.width, p.height, p.pictureWidth, p.pictureHeight])
          assert.ok(n >= 2 && n <= 1920 && !(n % 2))
        assert.equal(p.pictureWidth + 2 * p.left, p.width)
        assert.equal(p.pictureHeight + 2 * p.top, p.height)
        if (p.crop) {
          assert.equal(p.crop.width + p.crop.x, width)
          assert.equal(p.crop.height + p.crop.y, height)
        }
      }
    }
  }
})

test('Studio exports centered fit, positioned fill, rotated phone frames and anamorphic sources', async (t) => {
  const f = await fixture(t)
  const status = await f.health()
  if (!status.available) return t.skip(status.reason)
  const ffmpeg = (...args) =>
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], {
      cwd: f.directory,
      timeout: 10000,
      maxBuffer: 2 * 1024 ** 2,
    })
  const source =
    'color=lime:s=320x180:r=30:d=3,drawbox=x=0:w=100:color=red:t=fill,drawbox=x=220:w=100:color=blue:t=fill'
  ffmpeg('-f', 'lavfi', '-i', source, '-c:v', 'libx264', 'clip.mp4')
  ffmpeg('-display_rotation', '90', '-i', 'clip.mp4', '-c', 'copy', 'phone.mp4')
  ffmpeg('-f', 'lavfi', '-i', source + ',setsar=2', '-c:v', 'libx264', 'wide.mp4')
  async function render(file, framing, width, height) {
    const res = await f.export(readFileSync(join(f.directory, file)), { framing })
    assert.equal(res.status, 200)
    writeFileSync(join(f.directory, 'framed.mp4'), Buffer.from(await res.arrayBuffer()))
    await f.idle()
    const info = JSON.parse(
      execFileSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-show_entries',
          'stream=width,height,sample_aspect_ratio',
          '-of',
          'json',
          'framed.mp4',
        ],
        { cwd: f.directory, encoding: 'utf8' },
      ),
    )
    const stream = info.streams[0]
    assert.deepEqual([stream.width, stream.height, stream.sample_aspect_ratio], [width, height, '1:1'])
    const pixels = ffmpeg(
      '-i',
      'framed.mp4',
      '-frames:v',
      '1',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    )
    return (x, y) => {
      const i = (width * y + x) * 3
      const [r, g, b] = pixels.subarray(i, i + 3)
      return r > 180
        ? 'red'
        : g > 180
          ? 'lime'
          : b > 180
            ? 'blue'
            : Math.max(r, g, b) < 20
              ? 'black'
              : 'other'
    }
  }
  const fit = await render('clip.mp4', { shape: '9:16', mode: 'fit', position: 50 }, 180, 320)
  assert.deepEqual(
    [fit(90, 20), fit(15, 160), fit(90, 160), fit(165, 160), fit(90, 300)],
    ['black', 'red', 'lime', 'blue', 'black'],
  )
  for (const [position, color] of [
    [0, 'red'],
    [50, 'lime'],
    [100, 'blue'],
  ]) {
    const fill = await render('clip.mp4', { shape: '9:16', mode: 'fill', position }, 180, 320)
    assert.deepEqual([fill(90, 20), fill(90, 300)], [color, color])
  }
  const rotated = await render('phone.mp4', { shape: '16:9', mode: 'fill', position: 0 }, 320, 180)
  assert.equal(rotated(160, 90), 'blue')
  const wide = await render('wide.mp4', { shape: '1:1', mode: 'fill', position: 100 }, 640, 640)
  assert.equal(wide(40, 320), 'blue')
})

test('Studio renders timed transparent layers and optional audio with the installed local tools', async (t) => {
  const f = await fixture(t)
  const status = await f.health()
  if (!status.available) return t.skip(status.reason)
  const ffmpeg = (...args) =>
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], {
      cwd: f.directory,
      timeout: 10000,
    })
  // A nearly black video plus a silent audio track. No external assets.
  const source = ffmpeg(
    '-f',
    'lavfi',
    '-i',
    'color=black:s=240x120:r=30:d=3',
    '-f',
    'lavfi',
    '-i',
    'anullsrc=r=48000:cl=stereo',
    '-t',
    '3',
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    '-movflags',
    'frag_keyframe+empty_moov',
    '-f',
    'mp4',
    'pipe:1',
  )
  const layer = ffmpeg(
    '-f',
    'lavfi',
    '-i',
    'color=red@0.8:s=120x60,format=rgba',
    '-frames:v',
    '1',
    '-c:v',
    'png',
    '-f',
    'image2pipe',
    'pipe:1',
  )
  const id = await f.overlay(layer)
  const draft = await f.overlay(layer, false)
  const response = await f.export(source, { overlays: [{ id, start: 1, end: 1.5 }] })
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'video/mp4')
  assert.match(response.headers.get('content-disposition'), /^attachment;/)
  assert.equal(response.headers.get('cache-control'), 'no-store')
  const target = join(f.directory, 'verified.mp4')
  writeFileSync(target, Buffer.from(await response.arrayBuffer()))
  await f.idle()
  assert.deepEqual(f.files(), [draft])
  const probe = () =>
    JSON.parse(
      execFileSync(
        'ffprobe',
        [
          '-v',
          'error',
          '-show_entries',
          'stream=codec_name,width,height:format=duration',
          '-of',
          'json',
          target,
        ],
        { encoding: 'utf8' },
      ),
    )
  const clip = probe()
  assert.ok(Math.abs(Number(clip.format.duration) - 2) < 0.1)
  assert.deepEqual(clip.streams, [{ codec_name: 'h264', width: 240, height: 120 }, { codec_name: 'aac' }])
  const pixel = (time) =>
    ffmpeg(
      '-ss',
      String(time),
      '-i',
      target,
      '-frames:v',
      '1',
      '-vf',
      'scale=1:1',
      '-pix_fmt',
      'rgb24',
      '-f',
      'rawvideo',
      'pipe:1',
    )
  assert.ok(pixel(0.25)[0] < 10)
  const [red, green] = pixel(0.75)
  assert.ok(red > 160 && red < 230 && green < 10)
  assert.ok(pixel(1.25)[0] < 10)

  const muted = await f.export(source, { muted: true })
  assert.equal(muted.status, 200)
  writeFileSync(target, Buffer.from(await muted.arrayBuffer()))
  await f.idle()
  assert.deepEqual(
    probe().streams.map((s) => s.codec_name),
    ['h264'],
  )
  assert.equal((await f.export(source, { overlays: [{ id: draft, start: 1, end: 1.5 }] })).status, 400)
  assert.deepEqual(f.files(), [draft])
  const failed = await f.overlay(layer)
  const bad = await f.export(Buffer.from('unsupported input'), {
    overlays: [{ id: failed, start: 0, end: 1 }],
  })
  assert.equal(bad.status, 422)
  assert.deepEqual(f.files(), [draft])
  assert.equal((await f.export(source, { end: 55 })).status, 400)
  f.storage.status = () => ({ freeBytes: 1234 })
  assert.equal((await f.export(source)).status, 507)
  await f.idle()
})

test('interior cuts keep source-timed overlays, video and audio aligned across two joins', async (t) => {
  const f = await fixture(t)
  const status = await f.health()
  if (!status.available) return t.skip(status.reason)
  const ffmpeg = (...args) =>
    execFileSync('ffmpeg', ['-v', 'error', '-nostdin', ...args], { cwd: f.directory, timeout: 10000 })
  // Keep the black, green and white regions. Blue frames must disappear.
  // A synthetic noise burst follows the middle region only.
  const video =
    "color=black:s=160x90:r=30:d=5,drawbox=c=blue:t=fill:enable='between(t,1,3.99)',drawbox=c=green:t=fill:enable='between(t,2,2.99)',drawbox=c=white:t=fill:enable='gte(t,4)'"
  const audio = "anoisesrc=r=44100:d=5:a=0.4:seed=41,volume=0:enable='not(between(t,2,3))'"
  ffmpeg(
    '-f',
    'lavfi',
    '-i',
    video,
    '-f',
    'lavfi',
    '-i',
    audio,
    '-c:v',
    'libx264',
    '-c:a',
    'aac',
    'fixture.mp4',
  )
  const png = ffmpeg(
    '-f',
    'lavfi',
    '-i',
    'color=red:s=32x18,format=rgba',
    '-frames:v',
    '1',
    '-c:v',
    'png',
    '-f',
    'image2pipe',
    'pipe:1',
  )
  const cuts = [
    { start: 1, end: 2 },
    { start: 3, end: 4 },
  ]
  const source = readFileSync(join(f.directory, 'fixture.mp4'))
  const save = async (result) => {
    if (!result.ok) assert.fail(await result.text())
    writeFileSync(join(f.directory, 'edited.mp4'), Buffer.from(await result.arrayBuffer()))
    await f.idle()
    const info = JSON.parse(
      execFileSync(
        'ffprobe',
        ['-v', 'error', '-show_entries', 'stream=codec_type,duration', '-of', 'json', 'edited.mp4'],
        { cwd: f.directory, encoding: 'utf8' },
      ),
    )
    for (const { duration } of info.streams) assert.ok(Math.abs(Number(duration) - 2) < 0.05, duration)
    return info.streams.map((s) => s.codec_type)
  }
  const overlays = [{ id: await f.overlay(png), start: 2.6, end: 4.2 }]
  assert.deepEqual(await save(await f.export(source, { end: 4.5, cuts, overlays })), ['video', 'audio'])
  const pixels = ffmpeg(
    '-i',
    'edited.mp4',
    '-vf',
    'scale=1:1',
    '-pix_fmt',
    'rgb24',
    '-f',
    'rawvideo',
    'pipe:1',
  )
  assert.equal(pixels.length, 60 * 3)
  for (let frame = 0; frame < 60; frame++) {
    const [r, g, b] = pixels.subarray(frame * 3, frame * 3 + 3)
    const color =
      r > 200 && g > 200 && b > 200
        ? 'white'
        : r > 200 && g < 30 && b < 30
          ? 'red'
          : g > 80 && r < 30 && b < 30
            ? 'green'
            : Math.max(r, g, b) < 25
              ? 'black'
              : 'unexpected'
    assert.equal(
      color,
      frame < 15 ? 'black' : frame < 33 ? 'green' : frame < 51 ? 'red' : 'white',
      'frame ' + frame,
    )
  }
  const sound = ffmpeg('-i', 'edited.mp4', '-ac', '1', '-ar', '8000', '-f', 's16le', 'pipe:1')
  const peak = (seconds) => {
    let n = 0
    for (let i = seconds * 8000; i < seconds * 8000 + 800; i++)
      n = Math.max(n, Math.abs(sound.readInt16LE(i * 2)))
    return n
  }
  assert.ok(peak(0.2) < 150 && peak(0.8) > 2000 && peak(1.3) > 2000 && peak(1.7) < 150)
  assert.deepEqual(await save(await f.export(source, { end: 4.5, cuts, muted: true })), ['video'])
  ffmpeg('-i', 'fixture.mp4', '-c:v', 'copy', '-an', 'no-audio.mp4')
  assert.deepEqual(
    await save(await f.export(readFileSync(join(f.directory, 'no-audio.mp4')), { end: 4.5, cuts })),
    ['video'],
  )
})

test('an explicit pause scan returns only reviewed interior timings and cleans up its source', async (t) => {
  const f = await fixture(t)
  const status = await f.health()
  if (!status.available) return t.skip(status.reason)
  const make = (name, sound) => {
    execFileSync(
      'ffmpeg',
      [
        '-nostdin',
        '-v',
        'error',
        '-f',
        'lavfi',
        '-i',
        'color=black:s=160x90:r=24:d=7',
        ...(sound ? ['-f', 'lavfi', '-i', sound, '-c:a', 'aac'] : []),
        '-c:v',
        'libx264',
        name,
      ],
      { cwd: f.directory },
    )
    return readFileSync(join(f.directory, name))
  }
  const source = make(
    'fixture.mp4',
    "anoisesrc=r=48000:d=7:a=0.3:seed=37,volume=0:enable='between(t,0,1)+between(t,2,3)+between(t,4,5)+between(t,6,7)'",
  )
  const scan = async (bytes, changes) => {
    const res = await f.scan(bytes, { start: 0.25, end: 6.8, ...changes })
    assert.equal(res.status, 200)
    assert.equal(res.headers.get('cache-control'), 'no-store')
    const body = await res.json()
    await f.idle()
    assert.deepEqual(Object.keys(body).sort(), ['cuts', 'total'])
    assert.equal(body.total, body.cuts.length)
    return body.cuts
  }
  const cuts = await scan(source)
  assert.equal(cuts.length, 2)
  for (const [i, c] of cuts.entries()) {
    assert.deepEqual(Object.keys(c).sort(), ['end', 'start'])
    assert.ok(
      Math.abs(c.start - (2.16 + 2 * i)) < 0.08 && Math.abs(c.end - (2.84 + 2 * i)) < 0.08,
      JSON.stringify(c),
    )
  }
  assert.deepEqual(await scan(source, { cuts: [{ start: 2.2, end: 2.5 }] }), [cuts[1]])
  assert.deepEqual(await scan(make('silent.mp4', 'anullsrc=r=48000:cl=stereo:d=7')), [])
  assert.equal((await f.scan(make('none.mp4'))).status, 422)
  await f.idle()
  assert.deepEqual(f.files(), [])
})

test('caption imports are plain, bounded, source-timed and support SRT, WebVTT and cut-aware SRT export', async () => {
  const { parseSubtitles, editedSrt, visibleCues, cueIssue } = await import('../../web/rgos/studio-cues.ts')
  const text =
    '\ufeff1\r\n00:00:00,000 --> 00:00:01,200\r\n<i>A &amp; B</i>\r\nTest\r\n\r\n2\r\n00:00:01,300 --> 00:00:01,800\r\nGone\r\n\r\n3\r\n00:00:01,900 --> 00:00:03,800\r\nEnd'
  const captions = parseSubtitles(text, 4)
  assert.equal(captions[0].text, 'A & B\nTest')
  assert.deepEqual(
    parseSubtitles(
      'WEBVTT Subtitle\n\nNOTE ignore\n\nopening\n00:00.000 --> 00:01.200 align:start\n<v Alice>A &amp; B</v>\nTest',
      4,
    ),
    [captions[0]],
  )
  const cut = { start: 0.5, end: 3.5, cuts: [{ start: 1, end: 2 }], captions }
  assert.deepEqual(visibleCues(cut), [
    { start: 0, end: 15, text: 'A & B\nTest' },
    { start: 15, end: 60, text: 'End' },
  ])
  assert.deepEqual(parseSubtitles(editedSrt(cut), 2), [
    { start: 0, end: 0.5, text: 'A & B\nTest' },
    { start: 0.5, end: 2, text: 'End' },
  ])
  assert.match(cueIssue([captions[0], captions[0]], 4), /overlaps/)
  for (const malformed of [
    'WEBVTT',
    'no subtitles',
    '00:00.000 --> 00:04.001\nPast end',
    '00:00.000 --> 00:01.000\nHi\u0000',
    '00:00.000 --> 00:01.000\n' + 'x'.repeat(241),
    'a'.repeat(128 * 1024 + 1),
    text + '\n00:00.000 --> 00:01.000\nDuplicate',
  ])
    assert.throws(() => parseSubtitles(malformed, 4))
  const many = Array.from(
    { length: 101 },
    (_, i) => '00:00:00,' + String(i).padStart(3, '0') + ' --> 00:00:01,500\nHi',
  )
  assert.throws(() => parseSubtitles(many.join('\n\n'), 4), /100 captions/)
})

test('one bounded caption stream burns 100 separate cues at exact frames and rejects damaged sequences', async (t) => {
  const f = await fixture(t)
  const status = await f.health()
  if (!status.available) return t.skip(status.reason)
  const ff = (...args) =>
    execFileSync('ffmpeg', ['-nostdin', '-v', 'error', ...args], { cwd: f.directory, timeout: 20000 })
  const img = (color) =>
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
  const red = img('red'),
    blank = img('black@0')
  ff('-f', 'lavfi', '-i', 'color=black:s=160x90:r=30:d=8', '-c:v', 'libx264', 'source.mp4')
  const source = readFileSync(join(f.directory, 'source.mp4'))
  const id = await f.overlay(red)
  for (const track of [
    null,
    { id, frames: [0, 1], placement: 'top;bad' },
    ...[
      [],
      [1],
      [0, 1, 1],
      [0, 3, 2],
      [0, 1.5],
      [0, '2'],
      [0, 61],
      Array.from({ length: 202 }, (_, i) => i),
    ].map((frames) => ({ id, frames, placement: 'bottom' })),
  ])
    assert.equal((await f.export(source, { track })).status, 400)
  const track = { id, frames: [0, 1], placement: 'bottom' }
  assert.equal((await f.scan(source, { track })).status, 400)
  assert.equal((await f.export(source, { track })).status, 400)
  await f.idle()
  for (const data of [
    Buffer.concat([red, red.subarray(0, -2)]),
    Buffer.concat([red, blank, red]),
    Buffer.concat([red, img('white').subarray(0, 8)]),
  ]) {
    const bad = { ...track, id: await f.overlay(data) }
    assert.equal((await f.export(source, { track: bad })).status, 400)
    await f.idle()
  }
  const frames = Array.from({ length: 201 }, (_, i) => i)
  const sequence = Buffer.concat(frames.map((i) => (i % 2 ? red : blank)))
  const exportTrack = { frames, placement: 'bottom', id: await f.overlay(sequence) }
  const response = await f.export(source, { start: 0, end: 7, track: exportTrack })
  if (response.status !== 200) assert.fail(await response.text())
  writeFileSync(join(f.directory, 'edited.mp4'), Buffer.from(await response.arrayBuffer()))
  await f.idle()
  assert.deepEqual(f.files(), [])
  const samples = ff(
    '-i',
    'edited.mp4',
    '-vf',
    'crop=120:14:12:60,scale=1:1',
    '-pix_fmt',
    'rgb24',
    '-f',
    'rawvideo',
    'pipe:1',
  )
  assert.equal(samples.length, 210 * 3)
  for (let i = 0; i < 210; i++)
    assert.equal(samples[i * 3] > 160, i < 200 && i % 2 === 1, 'caption at frame ' + i)
})
