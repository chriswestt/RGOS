import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { execFileSync } from 'node:child_process'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createVisuals, videoLayout } from './visuals.mjs'
import { createApp } from './http.mjs'

test('only reviewed, bounded one-line image prompts go to the local Mac application', async () => {
  const service = createVisuals({ ffmpegDirs: [] })
  assert.deepEqual(await service.status(), { styles: [], video: false })
  assert.deepEqual(await service.status(true), { styles: [], video: false })
  const valid = { style: 'sketch', prompt: 'Fern', confirmed: true }
  await assert.rejects(service.image(valid), /Mac app/)
  for (const invalid of [
    { style: '../../abc' },
    { style: ['sketch'] },
    { prompt: ' ' },
    { prompt: 'Bearer SECRET' },
    { prompt: 'abc\ndef' },
    { path: '/var' },
    { prompt: 'x'.repeat(401) },
    { confirmed: 0 },
    { confirmed: 'true' },
  ])
    await assert.rejects(service.image({ ...valid, ...invalid }), /description/)
})
test('scenes must be fixed RGBA frames with validated dimensions and durations', async () => {
  const svc = createVisuals({ ffmpegDirs: [] })
  for (const args of [
    ['toString', '2', '2'],
    ['portrait', '0', '1'],
    ['square', '2', '7'],
    ['landscape', '10', '1'],
    ['landscape', '5', '-1'],
  ])
    assert.throws(() => videoLayout(...args), /format/)
  await assert.rejects(svc.video({ aspect: 'square', seconds: '2', count: '1' }, Buffer.alloc(17)), /format/)
  await assert.rejects(
    svc.video({ aspect: 'square', seconds: '2', count: '1' }, Buffer.alloc(720 * 720 * 4)),
    /FFmpeg/,
  )
})
test('real FFmpeg output has exact duration, dimensions and frame count, with no audio', async (t) => {
  const svc = createVisuals()
  if (!(await svc.status()).video) return t.skip('Needs FFmpeg')
  const dir = mkdtempSync(join(tmpdir(), 'rgos-scenes-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const shape = { aspect: 'landscape', seconds: '2', count: '2' }
  const size = 720 * 1280 * 4
  const frames = Buffer.concat([Buffer.alloc(size), Buffer.alloc(size, 255)])
  const job = svc.video(shape, frames)
  await assert.rejects(svc.video(shape, frames), /already/)
  const file = join(dir, 'clip.mp4')
  writeFileSync(file, await job)
  const { streams } = JSON.parse(
    execFileSync('ffprobe', [
      '-loglevel',
      'error',
      '-count_frames',
      '-show_entries',
      'stream=duration,width,height,nb_read_frames',
      '-of',
      'json',
      file,
    ]),
  )
  assert.equal(streams.length, 1)
  assert.equal(Number(streams[0].duration), 4)
  assert.equal(Number(streams[0].nb_read_frames), 96)
  assert.equal(streams[0].width, 1280)
  assert.equal(streams[0].height, 720)
})
test('host-only image creation, binary results, same origin, CSRF and exact local video sizes', async (t) => {
  let calls = 0
  const services = {
    visuals: {
      async status() {
        return { video: true, styles: ['sketch'] }
      },
      async image() {
        calls++
        return Buffer.from('image')
      },
      async video() {
        calls++
        return Buffer.from('video')
      },
    },
    runtime: {
      async snapshot() {
        return {}
      },
    },
    push: { publicKey: null },
  }
  const server = createApp({ ...services, server: createServer() })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => {
    server.close()
    server.closeAllConnections()
  })
  const origin = 'http://127.0.0.1:' + server.address().port
  const { csrf } = await (await fetch(origin + '/api/state')).json()
  const url = origin + '/api/visuals/'
  const headers = { origin, 'x-csrf-token': csrf, 'content-type': 'application/json' }
  const post = (kind, changes = {}, body = '{}') =>
    fetch(url + kind, { method: 'POST', headers: { ...headers, ...changes }, body })
  assert.equal((await post('image', { 'x-csrf-token': 'bad' })).status, 403)
  assert.equal((await post('image', { origin: 'https://example.org' })).status, 403)
  const video = {
    'content-type': 'application/octet-stream',
    'x-rgos-aspect': 'square',
    'x-rgos-frames': '1',
    'x-rgos-seconds': '2',
    'x-rgos-confirmed': 'yes',
  }
  assert.equal((await post('video', video)).status, 403)
  assert.equal((await post('video', { ...video, 'x-rgos-frames': '999' })).status, 400)
  assert.equal(calls, 0)
  const image = await post('image')
  assert.equal(image.headers.get('cache-control'), 'no-store')
  assert.equal(await image.text(), 'image')
  const res = await post('video', video, Buffer.alloc(720 * 720 * 4))
  assert.equal(await res.text(), 'video')
  assert.equal(calls, 2)
})

test('a restart clears an interrupted private image description and output in marked studio scratch', async (t) => {
  const { createScratch, sweepStudioScratch } = await import('./studio.mjs')
  const { existsSync } = await import('node:fs')
  const dir = mkdtempSync(join(tmpdir(), 'rgos-pictures-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const scratch = createScratch(dir)
  for (const file of ['source', 'art.png']) writeFileSync(join(scratch, file), 'synthetic', { mode: 0o600 })
  sweepStudioScratch(dir)
  assert.equal(existsSync(scratch), false)
})
