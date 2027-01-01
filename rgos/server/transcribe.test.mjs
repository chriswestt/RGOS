import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { transcribe } from './transcribe.mjs'

const good = {
  ok: true,
  duration: 812.4,
  language: 'en',
  text: 'yo send that shit to rachel',
  text_path: '/workspace/a.m4a.transcript.txt',
  timed_path: '/workspace/a.m4a.timestamps.txt',
  from_seconds: 0,
  to_seconds: 812.4,
  next_seconds: null,
}

function fake(result) {
  const calls = []
  return {
    calls,
    run: async (input, options) => {
      calls.push([input, options])
      if (result instanceof Error) throw result
      return { code: 0, stdout: '', stderr: '', timedOut: false, ...result }
    },
  }
}
const prints = (reply) => fake({ stdout: JSON.stringify(reply) })

test('the path reaches stdin unchanged and the reply takes the shared shape', async () => {
  const computer = prints(good)
  const path = `/workspace/inbox/a b/it's "the" $(rm -rf) note.m4a`
  const { signal } = new AbortController()
  const heard = await transcribe(computer, path, { language: 'en', from: 600, seconds: 60, timeout: 90 }, signal)
  assert.deepEqual(heard, {
    ok: true,
    duration: 812.4,
    language: 'en',
    text: good.text,
    clipped: false,
    textPath: good.text_path,
    timedPath: good.timed_path,
    next: null,
  })
  const [input, options] = computer.calls[0]
  assert.deepEqual(JSON.parse(input.stdin), { path, language: 'en', from_seconds: 600, seconds: 60 })
  assert.match(input.command, /rgos-transcribe/)
  assert.ok(!input.command.includes('note.m4a'))
  assert.equal(input.timeoutMs, 90000)
  assert.equal(options.signal, signal)
})

test('the default time limit is the longest a command may run, and relative paths are in the workspace', async () => {
  const computer = prints({ ...good, next_seconds: 5400 })
  assert.equal((await transcribe(computer, 'inbox/a.mp3')).next, 5400)
  assert.equal(computer.calls[0][0].timeoutMs, 2400000)
  assert.deepEqual(JSON.parse(computer.calls[0][0].stdin), { path: '/workspace/inbox/a.mp3' })
})

test('a long text is cut at 40,000 characters and keeps both paths', async () => {
  const heard = await transcribe(prints({ ...good, text: 'a'.repeat(90000) }), '/workspace/a.m4a')
  assert.equal(heard.text.length, 40000)
  assert.equal(heard.clipped, true)
  assert.equal(heard.textPath, good.text_path)
  assert.equal(heard.timedPath, good.timed_path)
})

// The real command line, in a real shell, with a stand-in for the script.
async function shell(t, script) {
  const dir = await mkdtemp(join(tmpdir(), 'rgos-hear-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  if (script) {
    await writeFile(join(dir, 'rgos-transcribe'), '#!/usr/bin/env python3\n' + script)
    await chmod(join(dir, 'rgos-transcribe'), 0o755)
  }
  return {
    run: ({ command, stdin }) =>
      new Promise((resolve) => {
        // A machine that has the real script must not answer for the stand-in, or for its absence.
        const rest = process.env.PATH.split(':').filter((folder) => !existsSync(join(folder, 'rgos-transcribe')))
        const env = { ...process.env, PATH: [dir, ...rest].join(':') }
        const child = execFile('/bin/bash', ['--noprofile', '--norc', '-c', command], { env }, (error, stdout, stderr) => {
          assert.ok(stdout.length < 60000, 'the computer would cut this')
          resolve({ code: error?.code ?? 0, stdout, stderr, timedOut: false })
        })
        child.stdin.end(stdin)
      }),
  }
}

test('a transcript bigger than the computer keeps still arrives whole enough', async (t) => {
  for (const unit of ['word ', 'é"\n']) {
    const computer = await shell(
      t,
      `import json, sys
asked = json.load(sys.stdin)
reply = json.loads(${JSON.stringify(JSON.stringify({ ...good, text: '' }))})
reply.update(language=asked["path"], text=${JSON.stringify(unit)} * 60000)
print(json.dumps(reply))`,
    )
    const heard = await transcribe(computer, '/workspace/it\'s "a".m4a')
    assert.equal(heard.ok, true, heard.reason)
    assert.equal(heard.language, '/workspace/it\'s "a".m4a')
    assert.equal(heard.clipped, true)
    assert.ok(heard.text.length >= 30000 && heard.text.length <= 40000)
    assert.ok(heard.text.startsWith(unit.repeat(3)))
    assert.equal(heard.textPath, good.text_path)
  }
})

test('a computer without the script says hearing is not set up', async (t) => {
  assert.deepEqual(await transcribe(await shell(t), '/workspace/a.m4a'), {
    ok: false,
    reason: 'Hearing is not set up on the bots’ computer yet.',
  })
})

test('every failure comes back as a plain reason with what to try next', async () => {
  const no = (reason, detail) => prints({ ok: false, reason, detail })
  const cases = [
    [fake({ code: 127 }), /^Hearing is not set up on the bots’ computer yet\.$/],
    [no('no_audio'), /no sound.*another copy/],
    [no('no_speech'), /No speech.*clearer/],
    [no('not_found'), /not there.*file_list/],
    [no('too_long'), /from_seconds 600 and seconds 1800/],
    [no('busy'), /Another transcription is running, so try again in a minute/],
    [no('failed', 'The sound could not be read.'), /^The sound could not be read, so try again/],
    [no('failed'), /could not be transcribed, so try again/],
    [fake({ timedOut: true, code: null }), /took too long.*run it again/],
    [fake(Error('The computer could not be reached.')), /could not be reached, so try again/],
    [fake(Error('The computer is busy. Try again shortly.')), /in a minute/],
    [fake({ code: 1, stdout: 'Traceback: boom' }), /no readable answer.*ffmpeg/],
    [fake({ stdout: 'null' }), /no readable answer/],
    [prints({ ok: true, text: 'no paths' }), /no readable answer/],
    [undefined, /not set up/],
  ]
  for (const [computer, want] of cases) {
    const heard = await transcribe(computer, '/workspace/a.m4a', { from: 600 })
    assert.equal(heard.ok, false)
    assert.match(heard.reason, want)
  }
})

test('only an abort throws', async () => {
  const stop = new AbortController()
  const computer = {
    run: async () => {
      stop.abort()
      throw Error('aborted')
    },
  }
  await assert.rejects(transcribe(computer, '/workspace/a.m4a', {}, stop.signal), /aborted/)
  await assert.rejects(transcribe(prints(good), '/workspace/a.m4a', {}, stop.signal), { name: 'AbortError' })
})
