import { spawn } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import {
  createReadStream,
  lstatSync,
  mkdirSync,
  readdirSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { access, constants, lstat, open } from 'node:fs/promises'
import { basename, delimiter, isAbsolute, join } from 'node:path'
import { pipeline } from 'node:stream/promises'
import { isDeepStrictEqual } from 'node:util'
import { fps, maxCuts, readCuts, timeline } from '../../web/rgos/studio-timing.ts'
import { frameLayout, readFraming } from '../../web/rgos/studio-framing.ts'
import { maxStripHeight, outputFrame } from '../../web/rgos/studio-cues.ts'
import { levelOK, mixRate, readMix } from '../../web/rgos/studio-mix.ts'
import { captionFilter, readTrack, verifySequence } from './studio-captions.mjs'

const MiB = 1024 ** 2
const sourceLimit = 250 * MiB
const outputLimit = 500 * MiB
const issue = (status, message) => Object.assign(Error(message), { status, expose: true })
const unsupported = () => issue(422, 'Choose a playable MP4, MOV or WebM video up to 4K.')
const seconds = (n) => n.toFixed(6)
const invalidJob = () => issue(400, 'The saved Studio export is incomplete. Prepare it again.')
const overlayId = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/

// A matching marker must be durable before accepting any foreground footage.
// Old unmarked workspaces and the persistent background queue are unrelated.
const scratchName = /^\.studio-[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/
const scratchMarker = (dir) => '.rgos-v1' + basename(dir)
export function createScratch(directory) {
  const dir = join(directory, '.studio-' + randomUUID())
  mkdirSync(dir, { mode: 0o700 })
  writeFileSync(join(dir, scratchMarker(dir)), '', { flag: 'wx', mode: 0o600, flush: true })
  return dir
}

export function removeScratch(dir) {
  const owned = (info) => info.uid === process.getuid() && !(info.mode & 0o077)
  const folder = lstatSync(dir)
  if (!folder.isDirectory() || !owned(folder)) return
  const marker = scratchMarker(dir)
  const names = readdirSync(dir)
  if (!names.includes(marker)) return
  // Validate the entire directory first. Leave anything unexpected intact,
  // including links and nested folders. Never recurse or open these files.
  for (const name of names) {
    if (![marker, 'source', 'source.pcm', 'edit.mp4', 'art.png'].includes(name)) return
    const item = lstatSync(join(dir, name))
    if (!item.isFile() || !owned(item) || item.nlink !== 1 || (name === marker && item.size)) return
  }
  for (const name of names) if (name !== marker) unlinkSync(join(dir, name))
  unlinkSync(join(dir, marker))
  rmdirSync(dir)
}

// Run only after acquiring the exclusive worker lock, before accepting work.
export function sweepStudioScratch(directory) {
  const root = lstatSync(directory)
  if (!root.isDirectory() || root.uid !== process.getuid() || root.mode & 0o022) return
  for (const name of readdirSync(directory)) {
    if (!scratchName.test(name)) continue
    try {
      removeScratch(join(directory, name))
    } catch {
      console.warn('Could not clear interrupted Studio work. Check private storage permissions.')
    }
  }
}

function parseEdit(req) {
  const header = req.headers['x-rgos-edit']
  let edit
  if (header && header.length <= 8192 && req.headersDistinct['x-rgos-edit']?.length === 1) {
    try {
      edit = JSON.parse(decodeURIComponent(header))
    } catch {}
  }
  return validateEdit(edit)
}

function validateEdit(edit) {
  const interval = (clip) =>
    Number.isFinite(clip?.start) &&
    Number.isFinite(clip?.end) &&
    clip.start >= 0 &&
    clip.end > clip.start &&
    clip.end <= 86400
  if (
    !interval(edit) ||
    edit.end - edit.start > 600 ||
    edit.end - edit.start < 1 / 30 ||
    typeof edit.muted !== 'boolean' ||
    !Array.isArray(edit.overlays) ||
    edit.overlays.length > 12 ||
    !edit.overlays.every((o) => interval(o) && typeof o.id === 'string' && overlayId.test(o.id))
  )
    throw issue(400, 'Select a clip up to 10 minutes with up to 12 timed overlays.')
  const cuts = readCuts(edit.cuts, edit.start, edit.end)
  if (!cuts) throw issue(400, 'Use up to 16 separate ranges inside the trim.')
  const framing = readFraming(edit.framing)
  if (!framing) throw issue(400, 'Choose a Studio frame, fit mode and position from 0 to 100.')
  const time = timeline(edit.start, edit.end, cuts)
  const track = readTrack(edit.track, time.duration)
  const originalLevel = edit.originalLevel === undefined ? 100 : edit.originalLevel
  const audio = edit.audio === undefined ? undefined : readMix(edit.audio, time.duration)
  if (!levelOK(originalLevel) || audio === null) throw issue(400, 'Check the audio levels and placement.')
  // Never persist client-supplied names, prompt text or other extra fields.
  const { start, end, muted } = edit
  const overlays = edit.overlays.map(({ id, start, end }) => ({ id, start, end }))
  if (track) track.frames = [...track.frames]
  return { start, end, muted, overlays, cuts, framing, track, audio, originalLevel, ...time }
}

// No shell, user environment, network inputs or user-controlled file names.
// The uploaded source is a seekable fd. Each PNG gets its own read-only pipe.
async function run(bin, args, { cwd, signal, files = [], timeout = 5000, pcm = false, timestamp } = {}) {
  signal?.throwIfAborted()
  const child = spawn(bin, ['-hide_banner', '-v', 'error', ...args], {
    cwd,
    shell: false,
    env: { LANG: 'C' },
    timeout,
    killSignal: 'SIGKILL',
    stdio: ['ignore', 'pipe', 'ignore', ...files.map((file) => file.fd)],
  })
  const stop = () => child.kill('SIGKILL')
  signal?.addEventListener('abort', stop, { once: true })
  try {
    return await new Promise((resolve, reject) => {
      const output = []
      let size = 0
      let pending = '',
        callbackError
      child.stdout.on('data', (chunk) => {
        if (timestamp) {
          if (signal?.aborted || callbackError) return
          const lines = (pending + chunk.toString('ascii')).split('\n')
          pending = lines.pop().slice(-512)
          for (const line of lines) {
            const match = /^out_time_us=(\d{1,15})$/.exec(line)
            if (!match) continue
            try {
              timestamp(Number(match[1]) / 1000000)
            } catch (error) {
              callbackError = error
              return stop()
            }
          }
          return
        }
        size += chunk.length
        if (size > (pcm ? 600 * 8000 * 4 : 128 * 1024)) return stop()
        output.push(chunk)
      })
      child.on('error', reject)
      child.on('close', (code) => {
        if (signal?.aborted) return reject(signal.reason)
        if (callbackError) return reject(callbackError)
        if (code !== 0) return reject(unsupported())
        const bytes = Buffer.concat(output)
        resolve(pcm ? bytes : bytes.toString('utf8'))
      })
    })
  } finally {
    signal?.removeEventListener('abort', stop)
  }
}

async function discover(dirs) {
  for (const dir of dirs) {
    if (!isAbsolute(dir)) continue
    const ffmpeg = join(dir, 'ffmpeg')
    const ffprobe = join(dir, 'ffprobe')
    try {
      await access(ffmpeg, constants.X_OK)
      await access(ffprobe, constants.X_OK)
      const [encoders, main, probe] = await Promise.all([
        run(ffmpeg, ['-encoders']),
        run(ffmpeg, ['-protocols']),
        run(ffprobe, ['-protocols']),
      ])
      if (
        /\blibx264\b/.test(encoders) &&
        /\baac\b/.test(encoders) &&
        [main, probe].every((text) => /^\s+fd$/m.test(text))
      )
        return { ffmpeg, ffprobe }
    } catch {}
  }
}

async function receive(req, path, signal, audio, durable = false) {
  signal.throwIfAborted()
  if (req.headers['content-encoding']) throw issue(400, 'Upload the original video bytes.')
  const tooLarge = () => issue(413, 'Choose a video up to 250 MiB.')
  let remaining = audio?.bytes ?? 0
  if (Number(req.headers['content-length']) > sourceLimit + remaining) throw tooLarge()
  const file = await open(path, 'wx', 0o600)
  const head = Buffer.alloc(512)
  let size = 0
  let mix
  const cancel = () => {
    if (!req.complete) req.destroy?.()
  }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    signal.throwIfAborted()
    // An optional bounded PCM prefix shares the authenticated request. No
    // second upload, public handle, filename or arbitrary audio demuxer.
    if (remaining) mix = await open(path + '.pcm', 'wx', 0o600)
    for await (let chunk of req.iterator({ destroyOnReturn: false })) {
      signal.throwIfAborted()
      if (remaining) {
        const n = Math.min(chunk.length, remaining)
        await mix.writeFile(chunk.subarray(0, n))
        remaining -= n
        chunk = chunk.subarray(n)
        if (!chunk.length) continue
      }
      if (size + chunk.length > sourceLimit) throw tooLarge()
      if (size < head.length) chunk.copy(head, size)
      size += chunk.length
      await file.writeFile(chunk)
    }
    signal.throwIfAborted()
    if (durable) {
      await file.sync()
      await mix?.sync()
    }
  } catch (error) {
    signal.throwIfAborted()
    throw error
  } finally {
    signal.removeEventListener('abort', cancel)
    await Promise.all([file.close(), mix?.close()])
  }
  signal.throwIfAborted()
  if (!req.complete) throw unsupported()
  return { format: sourceFormat(head, size), size }
}

function sourceFormat(head, size) {
  if (size >= 12) {
    if (['ftyp', 'moov', 'mdat', 'wide', 'free'].includes(head.toString('latin1', 4, 8))) return 'mov'
    if (head.readUInt32BE(0) === 0x1a45dfa3 && head.includes('webm')) return 'matroska'
  }
  throw unsupported()
}

// Job data may outlive the process that prepared it. Only reopen fixed
// private regular files, never a path supplied in an edit or saved plan.
async function privateFile(path, limit, output = false) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await file.stat()
    if (
      !info.isFile() ||
      info.uid !== process.getuid() ||
      info.nlink !== 1 ||
      info.size < 1 ||
      info.size > limit ||
      (!output && info.mode & 0o077)
    )
      throw invalidJob()
    if (output) await file.chmod(0o600)
    return file
  } catch (error) {
    await file.close()
    throw error
  }
}

const sourceArgs = (format) => [
  '-max_alloc',
  '268435456',
  '-protocol_whitelist',
  'fd',
  '-f',
  format,
  '-max_streams',
  '12',
  '-max_pixels',
  '9000000',
  ...(format === 'mov' ? ['-enable_drefs', '0', '-use_absolute_path', '0'] : []),
]
async function probe(tools, path, format, signal) {
  const file = await privateFile(path, outputLimit)
  try {
    const result = JSON.parse(
      await run(
        tools.ffprobe,
        [
          ...sourceArgs(format),
          '-show_entries',
          'format=duration:stream=codec_type,codec_name,width,height,sample_aspect_ratio,duration:stream_side_data=rotation',
          '-of',
          'json',
          '-fd',
          '3',
          '-i',
          'fd:',
        ],
        { files: [file], signal, timeout: 15000 },
      ),
    )
    const video = result.streams?.find((s) => s.codec_type === 'video')
    if (
      !video ||
      !['h264', 'hevc', 'vp8', 'vp9', 'av1', 'mpeg4', 'prores'].includes(video.codec_name) ||
      !video.width ||
      !video.height ||
      video.width * video.height > 9000000
    )
      throw unsupported()
    const [num, den] = (video.sample_aspect_ratio || '').split(':').map(Number)
    let w = video.width * (num > 0 && den > 0 ? num / den : 1)
    let h = video.height
    const angle = video.side_data_list?.find((s) => s.rotation !== undefined)?.rotation || 0
    const sideways = Math.abs(angle) % 180 === 90
    if (sideways) [w, h] = [h, w]
    return {
      width: w,
      height: h,
      pixelWidth: sideways ? video.height : video.width,
      pixelHeight: sideways ? video.width : video.height,
      duration: Number(video.duration || result.format.duration),
      audio: result.streams.some((s) => s.codec_type === 'audio'),
    }
  } finally {
    await file.close()
  }
}

async function detectPauses(tools, path, format, edit, cwd, signal) {
  const input = await open(path, 'r')
  let bytes
  try {
    bytes = await run(
      tools.ffmpeg,
      [
        '-nostdin',
        '-xerror',
        ...sourceArgs(format),
        '-threads',
        '2',
        '-ss',
        seconds(edit.start),
        '-t',
        seconds(edit.end - edit.start),
        '-fd',
        '3',
        '-i',
        'fd:',
        '-map',
        '0:a:0',
        '-vn',
        '-af',
        'aresample=8000:first_pts=0',
        '-ac',
        '2',
        '-t',
        seconds(edit.end - edit.start),
        '-f',
        's16le',
        'pipe:1',
      ],
      { cwd, signal, files: [input], pcm: true, timeout: 60000 },
    )
  } finally {
    await input.close()
  }
  // 20 ms of 8 kHz stereo. Measure both channels so opposite phases cannot
  // cancel each other. Never remove leading, trailing or entirely quiet audio.
  const stride = 160 * 4
  const candidates = []
  let first = 0
  for (let i = 0; i + stride <= bytes.length; i += stride) {
    let energy = 0
    for (let j = i; j < i + stride; j += 2) energy += bytes.readInt16LE(j) ** 2
    if (energy / (stride / 2) < (32768 * 0.008) ** 2) continue
    if (first > 0 && i - first >= 35 * stride) {
      // Keep 160 ms on each side so consonants and breaths are less likely
      // to be clipped. The user reviews each proposed deletion.
      const at = (offset) => Math.round(1000 * (edit.start + offset / 32000)) / 1000
      const cut = { start: at(first + 8 * stride), end: at(i - 8 * stride) }
      if (!edit.cuts.some((c) => c.start < cut.end + 0.034 && c.end > cut.start - 0.034)) candidates.push(cut)
    }
    first = i + stride
  }
  const cuts = candidates
    .sort((a, b) => b.end - b.start - (a.end - a.start))
    .slice(0, maxCuts - edit.cuts.length)
  return { cuts: cuts.sort((a, b) => a.start - b.start), total: candidates.length }
}

async function transcode(tools, path, format, edit, files, layout, cwd, signal, hasAudio, timestamp) {
  const duration = seconds(edit.end - edit.start)
  const { width, height, crop, pictureWidth, pictureHeight, left, top } = layout
  const scale = `scale=${width}:${height}`
  const multi = edit.removed.length > 0
  // Decode once. Drop identical 1/30s blocks from both tracks.
  const keep = 'not(' + edit.removed.map((c) => `between(n,${c.start},${c.end - 1})`).join('+') + ')'
  const select = multi ? `:start_time=0,select='${keep}',setpts=N/(${fps}*TB)` : ''
  const picture = [
    `[0:v:0]fps=${fps}${select}`,
    ...(crop ? [`crop=${crop.width}:${crop.height}:${crop.x}:${crop.y}:exact=1`] : []),
    `scale=${pictureWidth}:${pictureHeight}`,
    'setsar=1',
    ...(left || top ? [`pad=${width}:${height}:${left}:${top}:black`] : []),
  ]
  const filters = [picture.join(',') + '[v0]']
  // Express overlay edges in output frames. Comparisons against floating
  // timestamps can leak one frame past an exact edge (e.g. 3.7 seconds).
  const edge = (at) => outputFrame(at, edit.start, edit.removed)
  const layers = []
  edit.overlays.forEach(({ start, end }, i) => {
    layers.push(
      '-protocol_whitelist',
      'pipe',
      '-f',
      'png_pipe',
      '-max_pixels',
      '3686400',
      '-threads',
      '1',
      '-i',
      'pipe:' + (4 + i),
    )
    filters.push(
      `[${i + 1}:v:0]${scale},format=rgba[o${i}]`,
      `[v${i}][o${i}]overlay=enable='gte(n,${edge(start)})*lt(n,${edge(end)})'[v${i + 1}]`,
    )
  })
  if (edit.track) {
    layers.push(
      '-protocol_whitelist',
      'pipe',
      '-f',
      'png_pipe',
      '-framerate',
      String(fps),
      '-max_pixels',
      String(1920 * maxStripHeight),
      '-threads',
      '1',
      '-i',
      'pipe:' + (3 + files.length),
    )
    filters.push(...captionFilter(edit.track, layout, files.length))
  }
  const original = hasAudio && !edit.muted && edit.originalLevel > 0
  const sound = []
  const audio = edit.audio
  let mix
  const input = await privateFile(path, sourceLimit)
  try {
    if (original || audio) {
      const encode = ['-c:a', 'aac', '-b:a', audio ? '192k' : '128k', '-ac', '2']
      const compact = multi ? `,asetnsamples=n=${48000 / fps}:p=1,aselect='${keep}',asetpts=N/SR/TB` : ''
      const base = 'aresample=48000:async=1:first_pts=0' + compact + ',volume=' + edit.originalLevel / 100
      if (audio) {
        mix = await privateFile(path + '.pcm', audio.bytes)
        if ((await mix.stat()).size !== audio.bytes) throw invalidJob()
        layers.push(
          '-protocol_whitelist',
          'fd',
          '-f',
          's16le',
          '-ar',
          String(mixRate),
          '-ac',
          '2',
          '-fd',
          String(files.length + 4),
          '-i',
          'fd:',
        )
        const delay = Math.round(audio.start * 48000)
        const bed = `[${files.length + 1}:a:0]aresample=48000,volume=${audio.level / 100},adelay=${delay}S:all=1,apad=whole_len=${Math.round(edit.duration * 48000)}`
        if (original) {
          filters.push(
            `[0:a:0]${base},aformat=channel_layouts=stereo[original]`,
            bed + '[added]',
            '[original][added]amix=inputs=2:duration=longest:normalize=0,alimiter=limit=0.98:level=0:latency=1[mix]',
          )
        } else filters.push(bed + '[mix]')
        sound.push('-map', '[mix]', ...encode)
      } else {
        sound.push('-map', '0:a:0', ...(multi || edit.originalLevel < 100 ? ['-af', base] : []), ...encode)
      }
    } else sound.push('-an')
    await run(
      tools.ffmpeg,
      [
        '-nostdin',
        ...(timestamp ? ['-nostats', '-stats_period', '0.25', '-progress', 'pipe:1'] : []),
        '-n',
        '-xerror',
        ...sourceArgs(format),
        '-threads',
        '2',
        '-ss',
        seconds(edit.start),
        '-t',
        duration,
        '-fd',
        '3',
        '-i',
        'fd:',
        ...layers,
        '-filter_complex_threads',
        '2',
        '-filter_complex',
        filters.join(';'),
        '-map',
        `[v${files.length}]`,
        ...sound,
        '-map_metadata',
        '-1',
        '-map_chapters',
        '-1',
        '-t',
        seconds(edit.duration),
        '-fs',
        String(outputLimit),
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '21',
        '-maxrate',
        '5M',
        '-bufsize',
        '10M',
        '-pix_fmt',
        'yuv420p',
        '-threads',
        '2',
        '-movflags',
        '+faststart',
        'edit.mp4',
      ],
      { cwd, signal, files: [input, ...files, ...(mix ? [mix] : [])], timeout: 300000, timestamp },
    )
  } finally {
    await Promise.all([input.close(), mix?.close()])
  }
}

const layerPath = (dir, i, edit) =>
  join(dir, i === edit.overlays.length ? 'captions.png' : 'layer-' + i + '.png')
const stagedIds = (edit) => [...edit.overlays, ...(edit.track ? [edit.track] : [])].map((item) => item.id)
const closeFiles = (files) => Promise.allSettled(files.map((file) => file.close()))

async function jobDirectory(dir) {
  const info = await lstat(dir)
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077) throw invalidJob()
}

async function copyLayer(file, path, size, signal) {
  const dest = await open(path, 'wx', 0o600)
  try {
    const buf = Buffer.allocUnsafe(Math.min(256 * 1024, size))
    for (let at = 0; at < size;) {
      signal.throwIfAborted()
      const { bytesRead } = await file.read(buf, 0, Math.min(buf.length, size - at), at)
      if (!bytesRead) throw invalidJob()
      await dest.writeFile(buf.subarray(0, bytesRead))
      at += bytesRead
    }
    await dest.sync()
  } finally {
    await dest.close()
  }
}

async function checkLayer(file, edit, i) {
  const { size } = await file.stat()
  if (size < 26 || size > 25 * MiB) throw invalidJob()
  if (i === edit.overlays.length) await verifySequence(file, edit.track.frames.length)
  else {
    const head = Buffer.alloc(26)
    if (
      (await file.read(head, 0, 26, 0)).bytesRead !== 26 ||
      head.toString('hex', 0, 16) !== '89504e470d0a1a0a0000000d49484452' ||
      ![16, 20].every((at) => head.readUInt32BE(at) > 0 && head.readUInt32BE(at) <= 1920)
    )
      throw invalidJob()
  }
  return size
}

function planFor(edit, layout, bytes, layers) {
  const { start, end, muted, originalLevel, cuts, overlays, framing, audio, track, duration } = edit
  // Derived frame ranges and FFmpeg arguments are always recomputed.
  return {
    version: 1,
    edit: {
      start,
      end,
      muted,
      originalLevel,
      cuts,
      overlays,
      framing,
      ...(audio && { audio }),
      ...(track && { track }),
    },
    duration,
    width: layout.width,
    height: layout.height,
    bytes,
    layers,
  }
}

async function checkedOutput(tools, dir, edit, layout, signal) {
  const path = join(dir, 'edit.mp4')
  const file = await privateFile(path, outputLimit, true)
  const { size } = await file.stat().finally(() => file.close())
  const rendered = await probe(tools, path, 'mov', signal)
  signal.throwIfAborted()
  if (
    size >= outputLimit ||
    rendered.pixelWidth !== layout.width ||
    rendered.pixelHeight !== layout.height ||
    (edit.audio && !rendered.audio) ||
    !(rendered.duration > 0) ||
    Math.abs(rendered.duration - edit.duration) > 0.2
  )
    throw issue(422, 'Could not export the entire selection. Try a shorter clip.')
  return { size, duration: rendered.duration, width: layout.width, height: layout.height }
}

export function createStudio({
  directory,
  storage,
  attachments,
  dirs = [
    ...new Set([
      ...(process.env.PATH || '').split(delimiter),
      '/opt/homebrew/bin',
      '/usr/local/bin',
      '/usr/bin',
    ]),
  ],
}) {
  let tools, busy
  let reserved = 0
  async function status() {
    tools ??= await discover(dirs)
    return tools
      ? { available: true }
      : {
          available: false,
          reason: 'Local export needs FFmpeg and ffprobe with fd input, libx264 and AAC support.',
        }
  }
  // One upload can overlap a running encode or foreground request. Reserve
  // concurrent writes against the same 1 GiB floor. A future queued output
  // is only a preflight check because a single encoder owns the write slot.
  function reserveSpace(bytes, { scan = false, future = 0 } = {}) {
    const { freeBytes } = storage.status()
    const required = 1024 ** 3 + bytes + Math.max(reserved, future)
    if (!Number.isFinite(freeBytes) || freeBytes < required)
      throw issue(
        507,
        reserved
          ? 'Wait for the other Studio task to finish or free space on the RGOS host.'
          : scan
            ? 'Free at least 1.3 GiB on the RGOS host to scan.'
            : 'Free at least 1.8 GiB on the RGOS host to export.',
      )
    reserved += bytes
    return () => {
      reserved -= bytes
    }
  }
  async function requireTools(signal) {
    signal.throwIfAborted()
    const ready = await status()
    signal.throwIfAborted()
    if (!ready.available) throw issue(503, ready.reason)
  }
  const checkRange = (info, edit) => {
    if (info.duration > 0 && edit.end > info.duration + 0.15)
      throw issue(400, 'Choose a trim range within the video.')
  }
  async function prepareExport(req, signedIn, signal, dir) {
    const check = () => {
      signal.throwIfAborted()
      if (!signedIn()) throw issue(401, 'Sign in again.')
    }
    check()
    const edit = parseEdit(req)
    const ids = stagedIds(edit)
    const files = []
    let free
    try {
      await jobDirectory(dir)
      await requireTools(signal)
      free = reserveSpace(sourceLimit + (edit.audio?.bytes ?? 0), { future: outputLimit })
      check()
      const path = join(dir, 'source')
      const { format, size } = await receive(req, path, signal, edit.audio, true)
      free()
      free = undefined
      check()
      const info = await probe(tools, path, format, signal)
      checkRange(info, edit)
      const layers = []
      for (const [i, id] of ids.entries()) {
        check()
        const file = await attachments.overlay(id)
        files.push(file)
        layers.push(await checkLayer(file, edit, i))
      }
      free = reserveSpace(
        layers.reduce((n, size) => n + size, 0),
        { future: outputLimit },
      )
      for (const [i, file] of files.entries()) {
        check()
        await copyLayer(file, layerPath(dir, i, edit), layers[i], signal)
      }
      check()
      return planFor(edit, frameLayout(info, edit.framing), size, layers)
    } finally {
      free?.()
      await closeFiles(files)
      for (const id of ids) attachments.releaseOverlay(id)
    }
  }

  function release() {
    busy.resolve()
    busy = undefined
  }
  async function encodeExport(dir, plan, signal, progress = () => {}) {
    // Jobs already approved and queued wait for an in-flight foreground
    // export/scan rather than failing when another window is using Studio.
    while (busy) {
      signal.throwIfAborted()
      const cancelled = Promise.withResolvers()
      const cancel = () => cancelled.reject(signal.reason)
      signal.addEventListener('abort', cancel, { once: true })
      try {
        await Promise.race([busy.promise, cancelled.promise])
      } finally {
        signal.removeEventListener('abort', cancel)
      }
    }
    signal.throwIfAborted()
    busy = Promise.withResolvers()
    const files = []
    let free
    try {
      if (plan?.version !== 1 || JSON.stringify(plan).length > 16384) throw invalidJob()
      const edit = validateEdit(plan.edit)
      await jobDirectory(dir)
      await requireTools(signal)
      free = reserveSpace(outputLimit)
      // The queue removes a partial output before retrying. Even a dangling
      // symlink here is a collision, so never pass it to FFmpeg.
      const existing = await lstat(join(dir, 'edit.mp4')).catch((error) => {
        if (error.code !== 'ENOENT') throw error
      })
      if (existing) throw invalidJob()
      const path = join(dir, 'source')
      const source = await privateFile(path, sourceLimit)
      let format, bytes
      try {
        bytes = (await source.stat()).size
        const head = Buffer.alloc(512)
        await source.read(head, 0, 512, 0)
        format = sourceFormat(head, bytes)
      } finally {
        await source.close()
      }
      const info = await probe(tools, path, format, signal)
      checkRange(info, edit)
      const layout = frameLayout(info, edit.framing)
      const layers = []
      for (const i of stagedIds(edit).keys()) {
        signal.throwIfAborted()
        const file = await privateFile(layerPath(dir, i, edit), 25 * MiB)
        files.push(file)
        layers.push(await checkLayer(file, edit, i))
      }
      if (!isDeepStrictEqual(planFor(edit, layout, bytes, layers), plan)) throw invalidJob()
      signal.throwIfAborted()
      let last = 0
      progress(0)
      const timestamp = (seconds) => {
        const next = Math.min(0.99, seconds / edit.duration)
        if (next > last && !signal.aborted) {
          last = next
          progress(next)
        }
      }
      await transcode(tools, path, format, edit, files, layout, dir, signal, info.audio, timestamp)
      const output = await checkedOutput(tools, dir, edit, layout, signal)
      progress(1)
      return output
    } finally {
      free?.()
      await closeFiles(files)
      release()
    }
  }
  async function processClip(req, res, signedIn, scan) {
    if (busy) throw issue(409, 'Studio is processing another clip. Try again when it finishes.')
    const edit = parseEdit(req)
    if (scan && (edit.audio || edit.track || edit.overlays.length || edit.cuts.length >= maxCuts))
      throw issue(400, 'Scan without overlays and leave room for a cut.')
    const files = []
    const controller = new AbortController()
    const cancel = () => controller.abort()
    const { signal } = controller
    let cwd, free
    busy = Promise.withResolvers()
    res.once('close', cancel)
    try {
      await requireTools(signal)
      free = reserveSpace(sourceLimit + (edit.audio?.bytes ?? 0) + (scan ? 0 : outputLimit), { scan })
      cwd = createScratch(directory)
      const path = join(cwd, 'source')
      const output = join(cwd, 'edit.mp4')
      const { format } = await receive(req, path, signal, edit.audio)
      if (!signedIn()) throw issue(401, 'Sign in again.')
      const info = await probe(tools, path, format, signal)
      checkRange(info, edit)
      if (scan) {
        if (!info.audio) throw issue(422, 'This clip has no audio track to scan.')
        if (!signedIn()) throw issue(401, 'Sign in again.')
        const suggestions = await detectPauses(tools, path, format, edit, cwd, signal)
        if (!signedIn()) throw issue(401, 'Sign in again.')
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
        return res.end(JSON.stringify(suggestions))
      }
      for (const { id } of edit.overlays) files.push(await attachments.overlay(id))
      if (edit.track) {
        files.push(await attachments.overlay(edit.track.id))
        await verifySequence(files.at(-1), edit.track.frames.length)
      }
      const layout = frameLayout(info, edit.framing)
      await transcode(tools, path, format, edit, files, layout, cwd, signal, info.audio)
      const { size } = await checkedOutput(tools, cwd, edit, layout, signal)
      if (!signedIn()) throw issue(401, 'Sign in again.')
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Content-Length': size,
        'Content-Disposition': 'attachment; filename="RGOS-edit.mp4"',
        'Content-Security-Policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
      })
      await pipeline(createReadStream(output), res)
    } finally {
      free?.()
      res.off('close', cancel)
      try {
        await closeFiles(files)
        if (cwd) removeScratch(cwd)
        for (const { id } of edit.overlays) attachments.releaseOverlay(id)
        if (edit.track) attachments.releaseOverlay(edit.track.id)
      } finally {
        release()
      }
    }
  }
  return {
    status,
    prepareExport,
    encodeExport,
    render: (req, res, signedIn) => processClip(req, res, signedIn, false),
    pauses: (req, res, signedIn) => processClip(req, res, signedIn, true),
  }
}
