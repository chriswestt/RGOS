// Speech to text. The listening happens on the bots' computer, in
// rgos-transcribe; this asks it and turns every way it can fail into a plain
// reason. Only an abort throws.

const textLimit = 40000
const maxSeconds = 2400

// A transcript can be longer than the output the computer keeps, so it is cut
// there first. The cut leaves room past textLimit: a saved key that straddles
// the limit is then still whole when the computer client hides it.
const trim = `
import json, sys
raw = sys.stdin.buffer.read().decode("utf-8", "replace")
try:
    reply = json.loads(raw)
    text = reply["text"]
    keep = min(len(text), 48000)
    while len(json.dumps(text[:keep], ensure_ascii=False)) > 52000:
        keep -= 2000
    if keep < len(text):
        reply["text"], reply["clipped"] = text[:keep], True
    out = json.dumps(reply, ensure_ascii=False)
except Exception:
    out = raw[:2000]
sys.stdout.buffer.write(out.encode("utf-8", "replace"))
`
const command = `set -o pipefail\nrgos-transcribe | python3 -I -c '${trim}'`

const failed = (reason) => ({ ok: false, reason })
const notSetUp = 'Hearing is not set up on the bots’ computer yet.'
const busy = 'Another transcription is running, so try again in a minute.'
const unreachable = 'The bots’ computer could not be reached, so try again in a minute.'
const unreadable = 'Listening gave no readable answer, so try again, or convert the file with ffmpeg first.'
const timedOut =
  'Listening took too long and was stopped, so run it again: it goes on from the parts already done.'

function refusal({ reason, detail }, from) {
  if (reason === 'not_found') return 'That file is not there, so look for it with file_list and use its full path.'
  if (reason === 'no_audio') return 'That file has no sound in it, so check it is the right file or ask for another copy.'
  if (reason === 'no_speech') return 'No speech was heard in that file, so check it is the right recording or ask for a clearer one.'
  if (reason === 'too_long')
    return `That is too long for one go, so run it again with from_seconds ${from} and seconds 1800, then go on from where it says.`
  if (reason === 'busy') return busy
  const why = typeof detail === 'string' && detail.trim().replace(/[.!?]+$/, '').slice(0, 300)
  return `${why || 'That file could not be transcribed'}, so try again, or convert the file with ffmpeg first.`
}

function cut(text) {
  // Never half of a character that takes two code units.
  const end = /[\uD800-\uDBFF]/.test(text[textLimit - 1]) ? textLimit - 1 : textLimit
  return text.slice(0, end)
}

// `from`, `seconds` and `timeout` are all in seconds.
// `quality` is 'fast' or 'best' (the default). `hint` is names and terms the speaker may use.
// `wait` is how many seconds to wait for another transcription of the same quality to end.
// `cache: false` hears the file afresh and leaves nothing beside it.
export async function transcribe(computer, path, { language, from, seconds, timeout = maxSeconds, quality, hint, wait, cache } = {}, signal) {
  signal?.throwIfAborted()
  if (!computer?.run) return failed(notSetUp)
  // Relative paths mean the workspace, as they do for the file tools.
  const file = path.startsWith('/') ? path : '/workspace/' + path
  let result
  try {
    result = await computer.run(
      {
        command,
        stdin: JSON.stringify({ path: file, language, from_seconds: from, seconds, quality, hint, wait_seconds: wait, cache }),
        timeoutMs: Math.min(Math.max(Math.round(timeout) || maxSeconds, 1), maxSeconds) * 1000,
      },
      { signal },
    )
  } catch (error) {
    if (signal?.aborted) throw error
    return failed(/busy|could not start/i.test(error?.message) ? busy : unreachable)
  }
  signal?.throwIfAborted()
  if (result.timedOut) return failed(timedOut)
  // The shell could not find or start the program.
  if (result.code === 126 || result.code === 127) return failed(notSetUp)
  let reply
  try {
    reply = JSON.parse(result.stdout)
  } catch {}
  if (reply?.ok === false) return failed(refusal(reply, from ?? 0))
  if (reply?.ok !== true || typeof reply.text !== 'string' || !reply.text_path || !reply.timed_path)
    return failed(unreadable)
  const long = reply.text.length > textLimit
  return {
    ok: true,
    duration: reply.duration,
    language: reply.language,
    text: long ? cut(reply.text) : reply.text,
    clipped: long || reply.clipped === true,
    textPath: reply.text_path,
    timedPath: reply.timed_path,
    next: reply.next_seconds ?? null,
  }
}
