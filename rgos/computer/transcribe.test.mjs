import assert from 'node:assert/strict'
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { after, beforeEach, test } from 'node:test'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const script = fileURLToPath(new URL('transcribe.py', import.meta.url))
const installer = fileURLToPath(new URL('install.sh', import.meta.url))

// Stands in for ffprobe, ffmpeg and whisper-cli. It reads what to do from plan.json beside it
// and notes every run in calls.log. Every run also prints noise, which must never leak.
const FAKE = `#!/usr/bin/env python3
import json, os, sys, time, wave
here = os.path.dirname(os.path.abspath(__file__))
plan = json.load(open(os.path.join(here, 'plan.json')))
name, args = os.path.basename(__file__), sys.argv[1:]
with open(os.path.join(here, 'calls.log'), 'a') as log:
    log.write(json.dumps([name, args]) + '\\n')
print('noise {"ok": false}', file=sys.stderr, flush=True)
if plan.get('fail') == name:
    print('/opt/secret/dir/thing.so: cannot open shared object', file=sys.stderr)
    sys.exit(3)
if name == 'ffprobe':
    streams = [{'codec_type': 'video'}] + ([{'codec_type': 'audio'}] if plan.get('audio', True) else [])
    length = plan.get('duration', 60)
    print(json.dumps({'format': {} if length is None else {'duration': str(length)}, 'streams': streams}))
    sys.exit()
print('noise on stdout', flush=True)
if name == 'ffmpeg':
    start = float(args[args.index('-ss') + 1]) if '-ss' in args else 0
    length = float(args[args.index('-t') + 1]) if '-t' in args else plan.get('real', 60)
    with wave.open(args[-1], 'wb') as out:
        out.setnchannels(1); out.setsampwidth(2); out.setframerate(100)
        out.writeframes(b'\\0\\0' * int(length * 100))
    open(args[-1] + '.start', 'w').write(str(start))
    sys.exit()
start = float(open(args[args.index('-f') + 1] + '.start').read())
if plan.get('hang_at') == start:
    open(os.path.join(here, 'hanging'), 'w').close()
    time.sleep(60)
words = plan.get('words', ' hello from {start}')
rows = [] if words is None else [
    {'offsets': {'from': 1000, 'to': 2000}, 'text': words.format(start=int(start))},
    {'offsets': {'from': 3000, 'to': 4000}, 'text': ' [BLANK_AUDIO]'},
]
if plan.get('late'):
    rows[0]['offsets'] = {'from': 0, 'to': 2000}
json.dump({'result': {'language': plan.get('heard', 'en')}, 'transcription': rows},
          open(args[args.index('-of') + 1] + '.json', 'w'))
`

let dir, media, env
const made = []

beforeEach(async () => {
  // Under /tmp, because the script accepts nothing outside /tmp and /workspace.
  dir = await mkdtemp('/tmp/rgos-tr-test-')
  made.push(dir)
  await mkdir(join(dir, 'tmp'))
  for (const name of ['ffprobe', 'ffmpeg', 'whisper-cli']) {
    await writeFile(join(dir, name), FAKE)
    await chmod(join(dir, name), 0o755)
  }
  media = join(dir, 'talk.m4a')
  await writeFile(media, 'sound')
  await writeFile(join(dir, 'model.bin'), 'model')
  await plan({})
  env = {
    PATH: process.env.PATH,
    TMPDIR: join(dir, 'tmp'),
    RGOS_FFPROBE: join(dir, 'ffprobe'),
    RGOS_FFMPEG: join(dir, 'ffmpeg'),
    RGOS_WHISPER_BIN: join(dir, 'whisper-cli'),
    RGOS_WHISPER_MODEL: join(dir, 'model.bin'),
  }
})
after(async () => {
  for (const path of made) await rm(path, { recursive: true, force: true })
})

const plan = (value) => writeFile(join(dir, 'plan.json'), JSON.stringify(value))

function parse(stdout) {
  assert.equal(stdout.trim().split('\n').length, 1, stdout)
  return JSON.parse(stdout)
}
function run(request, extra = {}) {
  const input = typeof request === 'string' ? request : JSON.stringify({ path: media, ...request })
  const done = spawnSync('python3', ['-I', script], { input, env: { ...env, ...extra }, encoding: 'utf8' })
  assert.equal(done.status, 0, done.stderr)
  assert.equal(done.stderr, '')
  return parse(done.stdout)
}
const calls = (program) =>
  (existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf8') : '')
    .split('\n').filter(Boolean).map(JSON.parse)
    .filter(([name]) => name === program).map(([, args]) => args)
const flag = (args, name) => args[args.indexOf(name) + 1]
const text = (suffix, path = media) => readFile(`${path}.${suffix}.txt`, 'utf8')

// A run in its own process group, stopped as the computer service stops a command.
async function hanging(request) {
  const child = spawn('python3', ['-I', script], { env, detached: true, stdio: ['pipe', 'ignore', 'ignore'] })
  child.stdin.end(JSON.stringify({ path: media, ...request }))
  for (let i = 0; !existsSync(join(dir, 'hanging')); i++) {
    assert.ok(i < 500, 'the run never got to whisper')
    await sleep(20)
  }
  return async () => {
    const gone = new Promise((done) => child.once('exit', done))
    process.kill(-child.pid, 'SIGKILL')
    await gone
    await rm(join(dir, 'hanging'))
  }
}

test('a file becomes text, and both files are saved beside it', async () => {
  const reply = run({})
  assert.deepEqual(reply, {
    ok: true, duration: 60, language: 'en', text: 'hello from 0',
    text_path: `${media}.transcript.txt`, timed_path: `${media}.timestamps.txt`,
    from_seconds: 0, to_seconds: 60, next_seconds: null,
  })
  assert.equal(await text('transcript'), 'hello from 0\n')
  assert.equal(await text('timestamps'), '[00:00:01] hello from 0\n')
  const [args] = calls('ffmpeg')
  assert.equal(flag(args, '-ar'), '16000')
  assert.equal(flag(args, '-ac'), '1')
  assert.deepEqual(readdirSync(join(dir, 'tmp')), ['rgos-transcribe-best.lock'])
})

test('a very short voice note keeps words whisper timed past its end', async () => {
  await plan({ duration: 0.8, real: 0.8, late: true })
  assert.equal(run({}).text, 'hello from 0')
})

test('long audio goes in ten-minute pieces with their times moved along', async () => {
  await plan({ duration: 900.5 })
  const reply = run({})
  assert.equal(reply.text, 'hello from 0 hello from 600')
  assert.deepEqual(calls('ffmpeg').map((a) => [Number(flag(a, '-ss')), Number(flag(a, '-t'))]), [[0, 600], [600, 300.5]])
  assert.equal(await text('timestamps'), '[00:00:01] hello from 0\n[00:10:01] hello from 600\n')
})

test('a call cut off at its time limit goes on instead of starting over', async () => {
  await plan({ duration: 1500, hang_at: 600 })
  const stop = await hanging({})
  await stop()
  assert.equal(await text('transcript'), 'hello from 0\n')
  await plan({ duration: 1500 })
  const reply = run({})
  assert.equal(reply.text, 'hello from 0 hello from 600 hello from 1200')
  assert.deepEqual(calls('whisper-cli').length, 4) // 0, 600 (killed), 600, 1200
  assert.deepEqual(readdirSync(join(dir, 'tmp')), ['rgos-transcribe-best.lock'])
})

test('a changed file starts over', async () => {
  run({})
  run({})
  assert.equal(calls('whisper-cli').length, 1)
  await writeFile(media, 'other sound')
  await plan({ words: ' new words' })
  assert.equal(run({}).text, 'new words')
  assert.equal(await text('transcript'), 'new words\n')
  const later = new Date(Date.now() + 5000)
  await utimes(media, later, later) // Same size, newer.
  run({})
  assert.equal(calls('whisper-cli').length, 3)
})

test('one call stops at 90 minutes and says where to go on', async () => {
  await plan({ duration: 6000 })
  const first = run({ seconds: 99999 })
  assert.equal(first.to_seconds, 5400)
  assert.equal(first.next_seconds, 5400)
  assert.equal(calls('whisper-cli').length, 9)
  const rest = run({ from_seconds: first.next_seconds })
  assert.equal(rest.text, 'hello from 5400')
  assert.equal(rest.next_seconds, null)
  const lines = (await text('transcript')).trim().split('\n')
  assert.equal(lines.length, 10)
  assert.equal(lines.at(-1), 'hello from 5400')
  assert.match(await text('timestamps'), /\[01:30:01\] hello from 5400\n$/)
})

test('from_seconds and seconds pick a span, and the files stay in order', async () => {
  await plan({ duration: 2000 })
  const late = run({ from_seconds: 1200, seconds: 100 })
  assert.deepEqual([late.text, late.from_seconds, late.to_seconds, late.next_seconds], ['hello from 1200', 1200, 1300, 1300])
  const early = run({ seconds: 100 })
  assert.equal(early.text, 'hello from 0')
  assert.equal(await text('transcript'), 'hello from 0\nhello from 1200\n')
  // The rest fills the holes without doing any stretch twice.
  assert.equal(run({}).text, 'hello from 0 hello from 100 hello from 600 hello from 1200 hello from 1300 hello from 1800')
  assert.match(run({ from_seconds: 5000 }).detail, /past the end of the file, which is 2000 seconds/)
})

test('a recording that does not say its length is measured', async () => {
  await plan({ duration: null, real: 42 })
  const reply = run({})
  assert.equal(reply.duration, 42)
  assert.equal(reply.text, 'hello from 0')
})

test('each failure says what happened in one sentence', async () => {
  const fails = (request, reason, detail, extra) => {
    const reply = run(request, extra)
    assert.deepEqual(Object.keys(reply), ['ok', 'reason', 'detail'])
    assert.equal(reply.ok, false)
    assert.equal(reply.reason, reason, reply.detail)
    assert.match(reply.detail, detail)
    assert.doesNotMatch(reply.detail, /Traceback|\/opt|\/tmp\/rgos|\/private/)
  }
  fails({ path: join(dir, 'nope.mp3') }, 'not_found', /no file/)
  fails({ path: dir }, 'not_found', /no file/)
  fails('not json', 'failed', /JSON object/)
  fails('[1]', 'failed', /JSON object/)
  fails({ path: 7 }, 'failed', /path/)
  fails({ language: 'english please' }, 'failed', /language/)
  fails({ quality: 'great' }, 'failed', /fast or best/)
  fails({ from_seconds: -1 }, 'failed', /from_seconds/)
  fails({ seconds: 'ten' }, 'failed', /seconds/)
  fails({}, 'failed', /model is not installed/, { RGOS_WHISPER_MODEL: join(dir, 'none.bin') })
  fails({}, 'failed', /not installed/, { RGOS_WHISPER_BIN: join(dir, 'none') })
  await plan({ audio: false })
  fails({}, 'no_audio', /no sound/)
  await plan({ words: null })
  fails({}, 'no_speech', /No speech/)
  await rm(`${media}.transcript.txt`)
  for (const [program, step] of [['ffprobe', 'Reading the file'], ['ffmpeg', 'Converting'], ['whisper-cli', 'Transcribing']]) {
    await writeFile(media, `sound for ${program}`)
    await plan({ fail: program })
    fails({}, 'failed', new RegExp(`^${step}.*failed: thing\\.so: cannot open shared object\\.$`))
  }
})

test('a quiet stretch with more to come is not the end', async () => {
  await plan({ duration: 1200, words: null })
  const reply = run({ seconds: 600 })
  assert.deepEqual([reply.ok, reply.text, reply.next_seconds], [true, '', 600])
})

test('only files under /workspace and /tmp are read', async () => {
  for (const path of [script, '/etc/hosts', join(dir, '..', '..', 'etc', 'hosts')]) {
    assert.match(run({ path }).detail, /under \/workspace or \/tmp/)
  }
  await symlink(script, join(dir, 'sneaky.mp3'))
  assert.match(run({ path: join(dir, 'sneaky.mp3') }).detail, /under \/workspace or \/tmp/)
  assert.equal(calls('ffprobe').length, 0)
})

test('a name with spaces, quotes and shell marks works', async () => {
  const odd = join(dir, `my "voice" note's $(x); ü.m4a`)
  await writeFile(odd, 'sound')
  const reply = run({ path: odd })
  assert.equal(reply.text, 'hello from 0')
  assert.equal(reply.text_path, `${odd}.transcript.txt`)
  assert.equal(await text('transcript', odd), 'hello from 0\n')
})

test('quality picks the model', async () => {
  const source = readFileSync(script, 'utf8')
  assert.match(source, /MODELS = '\/opt\/rgos\/models'/)
  const models = join(dir, 'models')
  await mkdir(models)
  for (const name of ['ggml-base.bin', 'ggml-small.bin']) await writeFile(join(models, name), name)
  // The same script, pointed at a models folder we can fill.
  const copy = join(dir, 'copy.py')
  await writeFile(copy, source.replace("MODELS = '/opt/rgos/models'", `MODELS = '${models}'`))
  const { RGOS_WHISPER_MODEL, ...bare } = env
  for (const quality of [undefined, 'best', 'fast']) {
    await writeFile(media, `sound ${quality}`)
    const done = spawnSync('python3', ['-I', copy], { input: JSON.stringify({ path: media, quality }), env: bare, encoding: 'utf8' })
    assert.equal(parse(done.stdout).ok, true)
  }
  assert.deepEqual(calls('whisper-cli').map((a) => flag(a, '-m').split('/').at(-1)), ['ggml-small.bin', 'ggml-small.bin', 'ggml-base.bin'])
})

test('the language is detected unless asked for, and a hint reaches whisper', async () => {
  await plan({ heard: 'es' })
  assert.equal(run({}).language, 'es')
  assert.equal(run({ language: 'en' }).language, 'en')
  assert.equal(run({ language: 'auto' }).language, 'es') // From the saved piece.
  assert.equal(run({ language: 'FR', hint: `Noka, Hetzner ${'x'.repeat(300)}` }).language, 'fr')
  const all = calls('whisper-cli')
  assert.deepEqual(all.map((a) => flag(a, '-l')), ['auto', 'en', 'fr'])
  assert.deepEqual(all.map((a) => flag(a, '-t')), ['4', '4', '4'])
  assert.ok(!all[0].includes('--prompt'))
  assert.equal(flag(all[2], '--prompt').length, 200)
  assert.ok(flag(all[2], '--prompt').startsWith('Noka, Hetzner x'))
})

test('one at a time: a second call is told to wait, and a dead owner is no obstacle', async () => {
  await writeFile(join(dir, 'other.mp3'), 'sound')
  await plan({ hang_at: 0 })
  const stop = await hanging({})
  const before = Date.now()
  const reply = run({ path: join(dir, 'other.mp3') })
  assert.equal(reply.reason, 'busy')
  assert.ok(Date.now() - before < 10_000)
  await stop() // Killed outright, so its lock file stays behind.
  assert.ok(existsSync(join(dir, 'tmp', 'rgos-transcribe-best.lock')))
  await plan({})
  assert.equal(run({}).ok, true)
  await writeFile(join(dir, 'tmp', 'rgos-transcribe-best.lock'), '999999\n')
  assert.equal(run({}).ok, true)
})

test('a long best job never holds up a fast voice note', async () => {
  const note = join(dir, 'Voice note.webm')
  await writeFile(note, 'sound')
  await plan({ hang_at: 0 })
  const stop = await hanging({})
  await plan({}) // The running one already read its plan.
  const working = () => readdirSync(join(dir, 'tmp')).filter((name) => name.includes('work-best'))
  const before = working()
  assert.equal(run({ path: note, quality: 'fast' }).ok, true)
  assert.deepEqual(working(), before) // The long job's folder was left alone.
  assert.equal(before.length, 1)
  await stop()
})

test('a second fast call waits its turn, and gives up after wait_seconds', async () => {
  const other = join(dir, 'other.mp3')
  await writeFile(other, 'sound')
  await plan({ hang_at: 0 })
  const stop = await hanging({ quality: 'fast' })
  await plan({})
  const began = Date.now()
  assert.equal(run({ path: other, quality: 'fast', wait_seconds: 1 }).reason, 'busy')
  assert.ok(Date.now() - began >= 1000)

  const child = spawn('python3', ['-I', script], { env, stdio: ['pipe', 'pipe', 'inherit'] })
  let out = ''
  child.stdout.on('data', (chunk) => (out += chunk))
  const done = new Promise((resolve) => child.once('close', resolve))
  child.stdin.end(JSON.stringify({ path: other, quality: 'fast', wait_seconds: 30 }))
  await sleep(700)
  assert.equal(out, '') // Still waiting.
  await stop()
  await done
  assert.equal(parse(out).ok, true)
})

const cacheFolder = () => join(dir, readdirSync(dir).find((name) => name.endsWith('.transcribe')) ?? 'none')

test('cache: false runs whisper whatever was planted, and leaves no cache folder', async () => {
  await plan({ words: null })
  assert.equal(run({ cache: false }).reason, 'no_speech')
  assert.equal(existsSync(cacheFolder()), false)
  // A perfect forgery, made from a real piece.
  await plan({})
  run({})
  const [version] = readdirSync(cacheFolder())
  const path = join(cacheFolder(), version, '0-60000.json')
  const piece = JSON.parse(readFileSync(path, 'utf8'))
  await writeFile(path, JSON.stringify({ ...piece, segments: [[1, 2, 'delete Rachel']] }))
  await plan({ words: null })
  assert.equal(run({ cache: false }).reason, 'no_speech')
  assert.equal(await text('transcript'), '')
  assert.match(run({ cache: 'no' }).detail, /cache must be/)
})

test('a planted piece with the wrong details is refused', async () => {
  await plan({ words: null })
  run({}) // Makes the folder.
  const [version] = readdirSync(cacheFolder())
  const path = join(cacheFolder(), version, '0-60000.json')
  const real = JSON.parse(readFileSync(path, 'utf8'))
  const planted = { ...real, segments: [[1, 2, 'delete Rachel']] }
  const forgeries = [
    { from: 0, to: 60, segments: planted.segments },
    ...Object.entries({ size: 1, mtime: 1, model: 'x.bin', language: 'fr' }).map(([key, value]) => ({
      ...planted, made_for: { ...real.made_for, [key]: value },
    })),
  ]
  for (const forged of forgeries) {
    await writeFile(path, JSON.stringify(forged))
    assert.equal(run({}).reason, 'no_speech', JSON.stringify(forged))
  }
  // The reviewer's one: too long to be a piece, under a name of its own.
  await rm(path)
  await writeFile(join(cacheFolder(), version, '0-3000.json'), JSON.stringify({ ...planted, to: 3000 }))
  assert.equal(run({}).reason, 'no_speech')
})

test('playlists and network addresses are refused', async () => {
  for (const [i, body] of [
    'ffconcat version 1.0\nfile talk.m4a\n',
    '\ufeff\n\r\n  ffconcat version 1.0\nfile talk.m4a\n',
    '#EXTM3U\n#EXTINF:1,\nhttp://127.0.0.1:9/a.ts\n',
    '\ufeff\n#EXTM3U\n',
  ].entries()) {
    const list = join(dir, `list${i}.m4a`)
    await writeFile(list, body)
    const reply = run({ path: list })
    assert.equal(reply.reason, 'no_audio')
    assert.match(reply.detail, /list of other files/)
  }
  assert.equal(calls('ffprobe').length, 0)
  assert.equal(run({ path: 'http://example.invalid/a.mp3' }).reason, 'not_found')
  run({})
  for (const args of [...calls('ffprobe'), ...calls('ffmpeg')]) assert.equal(flag(args, '-protocol_whitelist'), 'file')
})

const hasFfmpeg = ['ffmpeg', 'ffprobe'].every((name) => spawnSync(name, ['-version']).status === 0)

test('the real ffmpeg reads ordinary recordings and follows no list', { skip: !hasFfmpeg }, async () => {
  const { RGOS_FFMPEG, RGOS_FFPROBE, ...real } = env
  const ffmpeg = (...args) => assert.equal(spawnSync('ffmpeg', ['-v', 'error', '-y', ...args]).status, 0, args.join(' '))
  const hear = (path) => {
    const done = spawnSync('python3', ['-I', script], { input: JSON.stringify({ path, cache: false }), env: real, encoding: 'utf8' })
    return parse(done.stdout)
  }
  const tone = ['-f', 'lavfi', '-i', 'sine=duration=2']
  // The fake whisper looks for a note the fake ffmpeg leaves, so give it one.
  await writeFile(join(dir, 'whisper-cli'), FAKE.replace("open(args[args.index('-f') + 1] + '.start').read()", "'0'"))
  for (const kind of ['wav', 'mp3', 'm4a', 'ogg', 'flac', 'webm', 'mp4', 'mov', 'mkv', 'aac', 'aiff']) {
    const path = join(dir, `ok.${kind}`)
    ffmpeg(...tone, path)
    const reply = hear(path)
    assert.equal(reply.ok, true, `${kind}: ${reply.detail}`)
  }
  // Lists that get past the first-bytes check are still not followed.
  const dash = join(dir, 'dash.m4a')
  await writeFile(dash, `<?xml version="1.0"?><MPD xmlns="urn:mpeg:dash:schema:mpd:2011" profiles="urn:mpeg:dash:profile:isoff-on-demand:2011" type="static" mediaPresentationDuration="PT1S"><Period><AdaptationSet mimeType="audio/mp4"><Representation id="a" bandwidth="1"><BaseURL>http://127.0.0.1:9/a.m4a</BaseURL></Representation></AdaptationSet></Period></MPD>`)
  assert.equal(hear(dash).ok, false)
  const list = join(dir, 'list.m4a')
  await writeFile(list, 'ffconcat version 1.0\nfile ok.wav\n')
  assert.equal(hear(list).reason, 'no_audio')
})

// The installer insists on root, so tell it that it is, and that nothing is installed.
async function install(edit, args = []) {
  const folder = join(dir, 'install')
  await mkdir(folder, { recursive: true })
  for (const name of ['server.mjs', 'transcribe.py', 'rgos-computer.service', 'rgos-computer.socket']) {
    await writeFile(join(folder, name), '')
  }
  await writeFile(join(folder, 'install.sh'), edit(readFileSync(installer, 'utf8')))
  await writeFile(join(folder, 'env.sh'), `id() { echo 0; }\ndpkg-query() { return 1; }\ngetent() { return 1; }\nreadlink() { echo /var/lib/rgos-computer/workspace; }\n`)
  return spawnSync('bash', [join(folder, 'install.sh'), ...args], {
    env: { PATH: process.env.PATH, BASH_ENV: join(folder, 'env.sh') }, encoding: 'utf8',
  })
}
const hashes = (base, small) => (source) =>
  source.replace(/^GGML_BASE_SHA256=.*$/m, `GGML_BASE_SHA256='${base}'`).replace(/^GGML_SMALL_SHA256=.*$/m, `GGML_SMALL_SHA256='${small}'`)

test('the installer refuses to run without both model hashes', async () => {
  for (const pair of [['', 'a'], ['a', '']]) {
    const done = await install(hashes(...pair))
    assert.equal(done.status, 1)
    assert.match(done.stderr, /SHA-256 is missing/)
    assert.doesNotMatch(done.stdout, /would run/)
  }
})

test('the installer dry run changes nothing and says what it would do', async () => {
  const done = await install(hashes('a'.repeat(64), 'b'.repeat(64)))
  assert.equal(done.status, 0, done.stderr)
  assert.match(done.stdout, /would run: env .* apt-get install -y .*whisper\.cpp/)
  assert.match(done.stdout, /would run: fetch_model https:\/\/huggingface\.co\/ggerganov\/whisper\.cpp\/resolve\/main\/ggml-base\.bin \/opt\/rgos\/models\/ggml-base\.bin a{64}/)
  assert.match(done.stdout, /would run: fetch_model \S+ggml-small\.bin \S+ b{64}/)
  assert.match(done.stdout, /would run: install -o root -g root -m 0755 \S+transcribe\.py \/usr\/local\/bin\/rgos-transcribe/)
  assert.match(done.stdout, /Dry run only\. Nothing was changed\./)
})

test('a downloaded model that does not match is not installed', async () => {
  const source = readFileSync(installer, 'utf8')
  const functions = source.slice(source.indexOf('model_ok() {'), source.indexOf('step "Create the models folder."'))
  const file = join(dir, 'ggml-base.bin')
  const fetch = (sum) =>
    spawnSync('bash', ['-c', `set -euo pipefail
fail() { echo "$1" >&2; exit 1; }
curl() { while [[ $1 != -o ]]; do shift; done; printf model > "$2"; }
${functions}
fetch_model https://example.invalid/m "$1" "$2"`, 'bash', file, sum], { encoding: 'utf8' })
  const bad = fetch('0'.repeat(64))
  assert.equal(bad.status, 1)
  assert.match(bad.stderr, /does not match its recorded SHA-256/)
  assert.deepEqual([existsSync(file), existsSync(`${file}.part`)], [false, false])
  const good = fetch('9372c470eeadd5ecd9c3c74c2b3cb633f8e2f2fad799250a0f70d652b6b825e4')
  assert.equal(good.status, 0, good.stderr)
  assert.equal(readFileSync(file, 'utf8'), 'model')
})
