import assert from 'node:assert/strict'
import test from 'node:test'
import { chmodSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createOCR } from './ocr.mjs'

// Stand-in for Vision for the portable server suite. The Mac browser smoke
// separately compiles the real Swift executable and checks recognition.
function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-scan-'))
  const binary = join(directory, 'Synthetic Reader')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  writeFileSync(
    binary,
    [
      '#!' + process.execPath,
      "const input = require('node:fs').readFileSync(0).toString('latin1')",
      'if (process.env.HOME || process.env.PATH || process.argv.length !== 2) process.exit(1)',
      "if (input.endsWith('wait')) setInterval(()=>{}, 1000)",
      "else if (input.endsWith('crash')) {console.error('private diagnostics');process.exit(1)}",
      "else if (input.endsWith('huge')) console.log('x'.repeat(256*1024))",
      "else if (input.endsWith('broken')) console.log('private output')",
      "else if (input.endsWith('locked')) console.log(JSON.stringify({error:'locked'}))",
      "else if (input.endsWith('empty')) console.log(JSON.stringify({text:'\\0\\n'}))",
      "else if (input.endsWith('secret')) console.log(JSON.stringify({error:'private error'}))",
      "else console.log(JSON.stringify({text:'\\u202eApproved\\r\\n\\0'+input.slice(-4),partial:input.startsWith('%PDF-')}))",
    ].join('\n'),
    { mode: 0o700 },
  )
  return { directory, binary, ocr: createOCR({ binary }) }
}
const input = (suffix) => Buffer.from('%PDF-1.7\nSYNTHETIC\n' + suffix)

test('recognition is optional, refuses links and rechecks executable ownership and permissions', async (t) => {
  const { binary, ocr, directory } = fixture(t)
  const link = join(directory, 'link')
  symlinkSync(binary, link)
  for (const invalid of [null, undefined, 'relative', directory, link, binary + '-missing']) {
    const reader = createOCR({ binary: invalid })
    assert.equal(reader.available, false)
    await assert.rejects(reader.read(input('test')), { status: 503 })
  }
  assert.equal(ocr.available, true)
  for (const mode of [0o600, 0o720, 0o702]) {
    chmodSync(binary, mode)
    assert.equal(ocr.available, false)
    await assert.rejects(ocr.read(input('test')), { status: 503 })
  }
})

test('only bounded files reach the isolated helper and only approved fields return', async (t) => {
  const { ocr, directory } = fixture(t)
  for (const data of [Buffer.alloc(0), Buffer.from('GIF89a unsupported'), Buffer.from('<svg>example</svg>')])
    await assert.rejects(ocr.read(data), { status: 422 })
  await assert.rejects(ocr.read(Buffer.alloc(16 * 1024 ** 2 + 1)), { status: 413 })
  for (const signature of ['\xff\xd8\xff', '\x89PNG\r\n\x1a\n', 'RIFF0000WEBP'])
    assert.deepEqual(await ocr.read(Buffer.from(signature + 'sample 8324', 'latin1')), {
      text: 'Approved\n8324',
    })
  assert.deepEqual(await ocr.read(input('1456')), {
    text: 'Approved\n1456',
    note: 'Only the first 3 pages were scanned.',
  })
  assert.deepEqual(readdirSync(directory), ['Synthetic Reader'])
})

test('bad output, helper failures and stderr never leak into errors', async (t) => {
  const { ocr } = fixture(t)
  for (const cause of ['crash', 'huge', 'broken', 'secret', 'empty']) {
    await assert.rejects(
      ocr.read(input(cause)),
      (error) => error.expose && error.status === 422 && !/private/.test(error.message),
    )
  }
  await assert.rejects(ocr.read(input('locked')), /unlocked PDF/)
})

test('cancellation interrupts pending recognition, freeing the single reader for another file', async (t) => {
  const { ocr } = fixture(t)
  const abort = new AbortController()
  const waiting = ocr.read(input('wait'), abort.signal)
  await assert.rejects(ocr.read(input('next')), { status: 429 })
  abort.abort()
  await assert.rejects(waiting, { name: 'AbortError' })
  await assert.rejects(ocr.read(input('wait'), abort.signal), { name: 'AbortError' })
  assert.equal((await ocr.read(input('next'))).text, 'Approved\nnext')
})
