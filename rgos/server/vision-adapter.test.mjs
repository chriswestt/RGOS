import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import { crc32, deflateSync } from 'node:zlib'
import { runProvider, runWithFallback } from './providers.mjs'
import { createSubscriptions } from './subscriptions.mjs'
import { stageVision, validateVisionPng } from './vision.mjs'

const sig = Buffer.from('89504e470d0a1a0a', 'hex')
function chunk(type, body = []) {
  const data = Buffer.concat([Buffer.from(type, 'latin1'), Buffer.from(body)])
  const output = Buffer.alloc(data.length + 8)
  output.writeUInt32BE(body.length)
  data.copy(output, 4)
  output.writeUInt32BE(crc32(data), output.length - 4)
  return output
}
const header = (width = 1, height = 1, type = 6, depth = 8, interlace = 0) => {
  const data = Buffer.alloc(13)
  data.writeUInt32BE(width)
  data.writeUInt32BE(height, 4)
  data.set([depth, type, 0, 0, interlace], 8)
  return chunk('IHDR', data)
}
const frame = (...parts) => Buffer.concat([sig, ...parts, chunk('IEND')])
const encoded = deflateSync(Buffer.from([0, 20, 200, 80, 255]))
const idat = chunk('IDAT', encoded)
const png = frame(header(), idat)
const srgb = chunk('sRGB', [0])
const damaged = Buffer.from(png)
damaged[damaged.length - 1] ^= 1

test('only bounded RGB and RGBA still canvas PNGs pass, including split IDAT and maximum dimensions', () => {
  assert.equal(validateVisionPng(png), true)
  assert.equal(
    validateVisionPng(frame(header(1, 1, 2), chunk('IDAT', deflateSync(Buffer.from([4, 8, 3, 0]))))),
    true,
  )
  assert.equal(
    validateVisionPng(
      frame(header(), srgb, chunk('IDAT', encoded.subarray(0, 2)), chunk('IDAT', encoded.subarray(2))),
    ),
    true,
  )
  const maxFrame = frame(header(1536, 1536), chunk('IDAT', deflateSync(Buffer.alloc(1536 * (1 + 1536 * 4)))))
  assert.equal(validateVisionPng(maxFrame), true)
})

test('rejects hidden metadata, animation, invalid sizes, CRCs, damaged streams, filters and trailing payloads', () => {
  const invalid = [
    null,
    'bytes',
    new Uint8Array(png),
    Buffer.alloc(10 * 1024 ** 2 + 1),
    damaged,
    png.subarray(1),
    png.subarray(0, -1),
    Buffer.concat([png, Buffer.from('secret')]),
    frame(),
    frame(idat),
    frame(header()),
    frame(header(), header(), idat),
    frame(header(), srgb, srgb, idat),
    frame(header(), chunk('sRGB', [4]), idat),
    frame(header(), chunk('pHYs', Buffer.from('00000ec400000ec401', 'hex')), idat),
    frame(header(), idat, srgb, idat),
    frame(header(), chunk('IDAT', Buffer.concat([encoded, encoded]))),
    frame(header(), chunk('IDAT', encoded.subarray(0, -1))),
    frame(header(), chunk('IDAT', deflateSync(Buffer.from([5, 1, 2, 3, 4])))),
    frame(header(), chunk('IDAT', deflateSync(Buffer.alloc(100_000)))),
    ...[
      header(0),
      header(1, 0),
      header(1537),
      header(1, 1537),
      header(1, 1, 3),
      header(1, 1, 6, 16),
      header(1, 1, 6, 8, 1),
      header(2),
      header(1, 1, 2),
    ].map((h) => frame(h, idat)),
    ...['acTL', 'iCCP', 'tEXt', 'iTXt', 'zTXt', 'eXIf', 'PLTE', 'tRNS', 'abCD', 'éDAT'].map((type) =>
      frame(header(), chunk(type, [1]), idat),
    ),
  ]
  for (const [i, bytes] of invalid.entries())
    assert.equal(validateVisionPng(bytes), false, 'invalid sample ' + i)
})

test('mixed, duplicate, non-ChatGPT and malformed image routes never reach an adapter', async () => {
  const attempted = []
  const run = async (id) => attempted.push(id)
  for (const order of [
    [],
    ['claude'],
    ['grok'],
    ['gemini'],
    ['chatgpt', 'chatgpt'],
    ['chatgpt', 'claude'],
    ['gemini', 'chatgpt'],
  ])
    await assert.rejects(runWithFallback(order, 'ask', { image: png, run }), { code: 'failed' })
  for (const image of [null, 'frame.png', damaged, [png, png]]) {
    await assert.rejects(runWithFallback(['chatgpt'], 'ask', { image, run }), { code: 'failed' })
    await assert.rejects(runProvider('chatgpt', 'ask', { image }, {}), { code: 'failed' })
  }
  await assert.rejects(runProvider('claude', 'ask', { image: png }, {}), { code: 'failed' })
  assert.deepEqual(attempted, [])
})

// An executable behind the real subscription router. Only synthetic data is
// used. Record structural information instead of copying the prompt or image.
const fake = String.raw`
const fs = require('node:fs')
const path = require('node:path')
const args = process.argv.slice(2)
const dir = process.cwd()
const at = name => path.join(__dirname,name)
const attrs = name => fs.lstatSync(name)
const record = facts => fs.appendFileSync(at('calls'), JSON.stringify({dir,args,...facts})+'\n')
const print = value => console.log(JSON.stringify(value))
if (args[0] === 'login') {
  record({files:fs.readdirSync(dir)})
  if (fs.existsSync(at('symlink'))) fs.symlinkSync(at('symlink'),'frame.png')
  console.log(fs.existsSync(at('api')) ? 'API key' : 'Logged in using ChatGPT')
} else {
  const mode = fs.readFileSync(0, 'utf8')
  const file = args.includes('--image') && args[args.indexOf('--image') + 1]
  record({
    exact: mode === 'synthetic question via stdin',
    env: Object.keys(process.env),
    temp: file && fs.realpathSync(process.env.TMPDIR) === dir,
    privateProfile: process.env.CODEX_HOME === path.join(process.env.HOME,'.codex'),
    dirMode: attrs(dir).mode & 511,
    mode: file && (attrs(file).mode & 511),
    fresh: file && attrs(file).isFile() && attrs(file).nlink === 1,
    matches: file && fs.readFileSync(file).toString('base64') === '${png.toString('base64')}',
  })
  print({type:'thread.started',thread_id:'test'})
  print({type:'turn.started'})
  if (mode === 'waiting') {
    fs.writeFileSync(at('started'),'')
    setInterval(()=>{},1000)
    return
  }
  if (mode === 'usage') {
    console.error('Private CLI details')
    print({type:'turn.failed',error:{message:'Usage limit reached. Private details'}})
    process.exitCode = 1
    return
  }
  if (mode === 'unknown') print({type:'mcp_call'})
  if (mode === 'warning') print({type:'error',message:'Private provider diagnostics'})
  if (mode === 'tool') print({type:'item.started',item:{type:'command_execution'}})
  if (mode === 'corrupt') console.log('Private CLI details')
  print({type:'item.completed',item:{type:'reasoning',text:'private reasoning'}})
  print({type:'item.completed',item:{type:'agent_message',text:mode==='echo'?'data:image/png;base64,iVBORw0KGgo':'green'}})
  print({type:'turn.completed'})
  if (mode === 'extra') print({type:'turn.started'})
}
`
async function fixture(t) {
  const directory = await realpath(await mkdtemp(join(tmpdir(), 'rgos-vision-test-')))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const root = join(directory, 'profiles')
  const home = join(root, 'chatgpt')
  const bin = join(directory, 'fake.cjs')
  await mkdir(home, { recursive: true, mode: 0o700 })
  await writeFile(bin, '#!' + process.execPath + '\n' + fake, { mode: 0o700 })
  const host = { RGOS_AUTH_DIR: root, RGOS_CHATGPT_SUBSCRIPTION_VERIFIED: '1', RGOS_CHATGPT_BIN: bin }
  const provider = createSubscriptions({ directory, host })
  return {
    root,
    directory,
    home,
    host,
    ask: (text, options = {}) => provider.runWithFallback(['chatgpt'], text, { image: png, ...options }),
    calls: async () =>
      (await readFile(join(directory, 'calls'), 'utf8'))
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line)),
  }
}

test('a verified ChatGPT subscription receives one private frame, a stdin prompt and no inherited tokens', async (t) => {
  const { ask, calls, home } = await fixture(t)
  const image = Buffer.from(png)
  const turn = ask('synthetic question via stdin', { image })
  image.fill(0)
  const result = await turn
  assert.deepEqual(result, {
    provider: 'chatgpt',
    text: 'green',
    attempts: [{ provider: 'chatgpt', status: 'ok', message: '' }],
  })
  const [probe, exec] = await calls()
  assert.deepEqual(probe.files, [])
  assert.equal(probe.dir, exec.dir)
  assert.equal(exec.dirMode, 0o700)
  assert.equal(exec.mode, 0o600)
  for (const field of ['fresh', 'matches', 'privateProfile', 'exact', 'temp'])
    assert.equal(exec[field], true, field)
  // Core Foundation may add its process-local text encoding on macOS.
  assert.deepEqual(exec.env.filter((name) => name !== '__CF_USER_TEXT_ENCODING').sort(), [
    'CODEX_HOME',
    'HOME',
    'LANG',
    'NO_COLOR',
    'PATH',
    'TMPDIR',
  ])
  assert.deepEqual(exec.args.slice(0, 4), ['exec', '--image', 'frame.png', '-c'])
  assert.equal(exec.args.at(-1), '-')
  assert.equal(exec.args.filter((arg) => arg === '--image').length, 1)
  for (const flag of [
    '--ephemeral',
    '--json',
    '--ignore-user-config',
    'read-only',
    'web_search="disabled"',
    'forced_login_method="chatgpt"',
    'features.view_image=false',
    'history.persistence="none"',
    'otel.exporter="none"',
    'otel.trace_exporter="none"',
    'otel.metrics_exporter="none"',
    'sqlite_home=' + JSON.stringify(exec.dir),
    'log_dir=' + JSON.stringify(exec.dir),
  ])
    assert.ok(exec.args.includes(flag), flag)
  for (const tool of [
    'shell_tool',
    'hooks',
    'image_generation',
    'apps',
    'plugins',
    'multi_agent',
    'browser_use',
  ])
    assert.equal(exec.args[exec.args.indexOf(tool) - 1], '--disable')
  assert.doesNotMatch(JSON.stringify(exec.args), /synthetic question|iVBORw0KGgo/)
  assert.equal(existsSync(exec.dir), false)
  assert.deepEqual(await readdir(home), [])
  await ask('ordinary text', { image: undefined })
  assert.equal((await calls()).at(-1).args.includes('--image'), false)
})

test('login, revocation and unsafe staging failures cannot disclose the image', async (t) => {
  const { ask, calls, root, home, directory, host } = await fixture(t)
  const question = 'private question'
  await assert.rejects(stageVision(home, root, png), /Private image directory/)
  await assert.rejects(
    runProvider('chatgpt', question, { image: png }, { ...host, RGOS_CHATGPT_SUBSCRIPTION_VERIFIED: '0' }),
    { code: 'unavailable' },
  )
  assert.equal(existsSync(join(directory, 'calls')), false)
  await assert.rejects(ask(question, { permitted: () => !existsSync(join(directory, 'calls')) }), {
    code: 'unavailable',
  })
  await writeFile(join(directory, 'symlink'), 'unchanged')
  await assert.rejects(ask(question), { code: 'failed' })
  assert.equal(await readFile(join(directory, 'symlink'), 'utf8'), 'unchanged')
  await writeFile(join(directory, 'api'), '')
  await assert.rejects(ask(question), { code: 'unavailable' })
  assert.deepEqual(await readdir(home), [])
  const probes = await calls()
  assert.equal(probes.length, 3)
  assert.ok(probes.every((c) => c.args[0] === 'login' && !existsSync(c.dir)))
})

test('tool events, malformed output and quota diagnostics terminate with one sanitized attempt and no frame left', async (t) => {
  const { ask, calls } = await fixture(t)
  for (const [mode, code] of Object.entries({
    unknown: 'denied',
    warning: 'denied',
    tool: 'denied',
    echo: 'denied',
    corrupt: 'failed',
    extra: 'denied',
    usage: 'quota',
  })) {
    await assert.rejects(ask(mode), (error) => {
      assert.equal(error.code, code)
      assert.equal(error.attempts.length, 1)
      assert.doesNotMatch(error.message + JSON.stringify(error), /Private|frame\.png|base64|iVBOR/)
      return true
    })
  }
  assert.ok((await calls()).every((c) => !existsSync(c.dir)))
})

test('abort during execution kills the worker and removes the frame', { timeout: 15000 }, async (t) => {
  const { directory, ask, calls } = await fixture(t)
  const controller = new AbortController()
  const stopped = assert.rejects(ask('waiting', { signal: controller.signal }), { code: 'failed' })
  try {
    for (let i = 0; i < 300 && !existsSync(join(directory, 'started')); i++) await delay(20)
    assert.ok(existsSync(join(directory, 'started')))
    assert.ok(existsSync(join((await calls()).at(-1).dir, 'frame.png')))
  } finally {
    controller.abort()
    await stopped
  }
  assert.ok((await calls()).every((c) => !existsSync(c.dir)))
})
