import test from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDictation, maxDictationBytes } from './dictation.mjs'
import { createApp } from './http.mjs'

test('private dictation pipes bounded mono WAV to Whisper, filters silence and cancels cleanly', async (t) => {
  const folder = mkdtempSync(join(tmpdir(), 'rgos-dictation-'))
  t.after(() => rmSync(folder, { recursive: true, force: true }))
  const binary = join(folder, 'whisper-cli')
  const model = join(folder, 'model.bin')
  writeFileSync(binary, [
    '#!' + process.execPath,
    "const input = require('node:fs').readFileSync(0)",
    "const assert = require('node:assert/strict')",
    "const arg = (flag) => process.argv[process.argv.indexOf(flag) + 1]",
    "assert.equal(arg('-of'), 'session')",
    "assert.equal(arg('-f'), '-')",
    "assert.equal(arg('-ac'), '300')",
    "assert.equal(input.toString('ascii', 0, 4), 'RIFF')",
    'assert.equal(input.readUInt32LE(4), 64036)',
    'assert.equal(input.readUInt16LE(22), 1)',
    'assert.equal(input.readUInt32LE(24), 16000)',
    'assert.equal(input.readUInt16LE(34), 16)',
    'assert.equal(input.readUInt32LE(40), 64000)',
    'assert.equal(process.env.HOME, undefined)',
    "if (input[44] === 1) setInterval(() => {}, 1000)",
    "else if (input[44] === 2) process.exit(1)",
    "else if (input[44] === 3) console.log(' Hello.\\n (music)\\n These are the last words. ')",
    "else console.log(' [BLANK_AUDIO] ')",
  ].join('\n'), { mode: 0o700 })
  assert.equal(createDictation({ binary, model }), undefined)
  writeFileSync(model, 'fixture')
  const dictate = createDictation({ binary, model })
  const signal = new AbortController().signal
  for (const size of [0, 3, maxDictationBytes + 2]) await assert.rejects(dictate(Buffer.alloc(size), signal))
  assert.deepEqual(await dictate(Buffer.alloc(64000), signal), { text: '' })
  await assert.rejects(dictate(Buffer.alloc(64000, 2), signal))
  const stop = new AbortController()
  const pending = dictate(Buffer.alloc(64000, 1), stop.signal)
  assert.deepEqual(await dictate(Buffer.alloc(64000), signal), { busy: true })
  stop.abort()
  await assert.rejects(pending, { name: 'AbortError' })
  assert.deepEqual(await dictate(Buffer.alloc(64000, 3), signal), { text: 'Hello. These are the last words.' })
  assert.deepEqual(readdirSync(folder).sort(), ['model.bin', 'whisper-cli'])
})

test('dictation is same-origin, requires CSRF, and accepts only bounded raw samples', async (t) => {
  let calls = 0
  const app = createApp({
    runtime: { snapshot: async () => ({}) },
    push: { publicKey: null },
    dictation: async (pcm) => {
      calls++
      assert.deepEqual(pcm, Buffer.alloc(1600, 3))
      return { text: 'Review me.' }
    },
  })
  app.listen(0, '127.0.0.1')
  await once(app, 'listening')
  t.after(() => {
    app.closeAllConnections()
    app.close()
  })
  const origin = 'http://127.0.0.1:' + app.address().port
  const { csrf, dictation } = await (await fetch(origin + '/api/state')).json()
  assert.equal(dictation, true)
  const post = (headers = {}, size = 1600) => fetch(origin + '/api/dictation', {
    method: 'POST',
    headers: { origin, 'content-type': 'application/octet-stream', 'x-csrf-token': csrf, ...headers },
    body: Buffer.alloc(size, 3),
  })
  assert.equal((await post({ origin: 'null' })).status, 403)
  assert.equal((await post({ 'x-csrf-token': '' })).status, 403)
  assert.equal((await post({ 'content-type': 'audio/wav' })).status, 400)
  assert.equal((await post({ 'content-encoding': 'gzip' })).status, 400)
  for (const size of [0, 3, maxDictationBytes + 2]) assert.equal((await post({}, size)).status, 400)
  assert.equal(calls, 0)
  const response = await post()
  assert.equal(response.headers.get('cache-control'), 'no-store')
  assert.deepEqual(await response.json(), { text: 'Review me.' })
  assert.equal(calls, 1)
})
