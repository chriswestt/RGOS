// Only the local signed app has an Apple image helper. Phone users can
// assemble the same video format from photos without opening a Mac window.
import { spawn } from 'node:child_process'
import { lstat, realpath, readFile, writeFile } from 'node:fs/promises'
import { join, isAbsolute } from 'node:path'
import { createScratch, removeScratch } from './studio.mjs'
import { credential } from './memory.mjs'

const issue = (status, message) => Object.assign(Error(message), { status, expose: true })
const unavailable = () =>
  issue(503, 'Image generation requires the RGOS Mac app and a Mac with Image Playground available.')
const failed = () =>
  issue(
    422,
    'Could not create this image. Try a different description or check Image Playground on your Mac.',
  )
const invalid = () => issue(400, 'Check the scene format, length and number of frames.')
const styles = ['illustration', 'sketch', 'animation']
const sizes = { portrait: '720x1280', landscape: '1280x720', square: '720x720' }
const limit = 12 * 1024 ** 2
export function videoLayout(aspect, seconds, count) {
  if (
    !Object.hasOwn(sizes, aspect) ||
    !['2', '3', '5'].includes(seconds) ||
    !['1', '2', '3', '4', '5', '6'].includes(count)
  )
    throw invalid()
  const size = sizes[aspect]
  const [width, height] = size.split('x').map(Number)
  return { size, seconds, length: width * height * 4 * Number(count) }
}

function run(bin, args, bytes, signal, max, timeout) {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, {
      cwd: '/',
      env: { LANG: 'C' },
      shell: false,
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout,
      killSignal: 'SIGKILL',
    })
    const stop = () => child.kill('SIGKILL')
    signal?.addEventListener('abort', stop, { once: true })
    let failed = false,
      size = 0
    const chunks = []
    child.on('error', () => {
      failed = true
    })
    child.stdin.on('error', () => {
      failed = true
    })
    child.stdout.on('error', () => {
      failed = true
    })
    child.stdout.on('data', (chunk) => {
      size += chunk.length
      if (size > max) {
        failed = true
        stop()
      } else chunks.push(chunk)
    })
    child.once('close', (code) => {
      signal?.removeEventListener('abort', stop)
      if (failed || signal?.aborted || code !== 0) reject(Error('Local render stopped'))
      else resolve(Buffer.concat(chunks, size))
    })
    child.stdin.end(bytes)
  })
}
async function regular(file) {
  const info = await lstat(file).catch(() => null)
  return (
    info?.isFile() &&
    !(info.mode & 0o022) &&
    !!(info.mode & 0o100) &&
    [process.getuid(), 0].includes(info.uid)
  )
}
export function createVisuals({
  app,
  directory,
  ffmpegDirs = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'],
} = {}) {
  const binary = directory && app && isAbsolute(app) && join(app, 'Contents', 'MacOS', 'RGOSCreateImage')
  let busy = false
  async function withLimit(fn) {
    if (busy) throw issue(409, 'A visual is already being created. Let it finish or cancel it first.')
    busy = true
    try {
      return await fn()
    } finally {
      busy = false
    }
  }
  async function encoder() {
    for (const dir of ffmpegDirs) {
      const bin = await realpath(join(dir, 'ffmpeg')).catch(() => null)
      if (isAbsolute(dir) && bin && (await regular(bin))) return bin
    }
  }
  async function status(remote = false) {
    const result = { video: !!(await encoder()), styles: [] }
    if (remote || process.platform !== 'darwin' || !binary || !(await regular(binary))) return result
    try {
      const raw = await run(binary, ['--styles'], undefined, undefined, 512, 10000)
      const supported = JSON.parse(raw)
      if (Array.isArray(supported)) result.styles = styles.filter((style) => supported.includes(style))
    } catch {
      /* unavailable on this device */
    }
    return result
  }
  async function image(data, signal) {
    if (
      !data ||
      Object.keys(data).sort().join(',') !== 'confirmed,prompt,style' ||
      data.confirmed !== true ||
      !styles.includes(data.style) ||
      typeof data.prompt !== 'string' ||
      !data.prompt.trim() ||
      data.prompt.length > 400 ||
      /[\p{Cc}\p{Cs}\p{Bidi_Control}]/u.test(data.prompt) ||
      credential(data.prompt)
    )
      throw issue(400, 'Review a one-line description up to 400 characters without credentials.')
    return withLimit(async () => {
      if (process.platform !== 'darwin' || !binary || !(await regular(binary))) throw unavailable()
      // ImageCreator requires a foreground app. LaunchServices opens our
      // signed native window. Neither prompt nor result travels as an argument.
      const root = createScratch(directory)
      const input = join(root, 'source'),
        output = join(root, 'art.png')
      try {
        const opts = { mode: 0o600, flag: 'wx' }
        await writeFile(input, JSON.stringify({ prompt: data.prompt.trim(), style: data.style }), opts)
        await writeFile(output, '', opts)
        await run(
          '/usr/bin/open',
          ['-n', '-W', '--stdin', input, '--stdout', output, '--stderr', '/dev/null', app],
          undefined,
          signal,
          512,
          180000,
        )
        const info = await lstat(output)
        if (!info.isFile() || info.size > limit || info.nlink !== 1) throw failed()
        const bytes = await readFile(output)
        if (bytes.length < 50) {
          if (bytes.toString() === 'foreground')
            throw issue(422, 'Keep the RGOS image window in front and try again.')
          if (bytes.toString() === 'cancelled') throw issue(409, 'Image cancelled.')
          if (bytes.toString() === 'unavailable') throw unavailable()
          throw failed()
        }
        if (bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw failed()
        return bytes
      } catch (e) {
        throw e.expose ? e : failed()
      } finally {
        removeScratch(root)
      }
    })
  }
  async function video({ aspect, seconds, count }, frames, signal) {
    const { size, length } = videoLayout(aspect, seconds, count)
    if (!Buffer.isBuffer(frames) || frames.length !== length) throw invalid()
    // Reserve the slot before any asynchronous binary checks. Otherwise a
    // second submission can win the race and reject the first request.
    return withLimit(async () => {
      const bin = await encoder()
      if (!bin) throw issue(503, 'Install FFmpeg on the RGOS host to create videos.')
      // Only fixed-size RGBA pixels, never encoded files, URLs, scripts or
      // user-controlled filter text. No source metadata or audio survives.
      try {
        const output = await run(
          bin,
          [
            '-hide_banner',
            '-loglevel',
            'error',
            '-protocol_whitelist',
            'pipe',
            '-f',
            'rawvideo',
            '-video_size',
            size,
            '-pixel_format',
            'rgba',
            '-framerate',
            '1/' + seconds,
            '-i',
            'pipe:0',
            '-an',
            '-vf',
            'fps=24,format=yuv420p',
            '-c:v',
            'libx264',
            '-threads',
            '3',
            '-preset',
            'veryfast',
            '-crf',
            '19',
            '-g',
            '24',
            '-movflags',
            'frag_keyframe+empty_moov+default_base_moof',
            '-f',
            'mp4',
            'pipe:1',
          ],
          frames,
          signal,
          32 * 1024 ** 2,
          90000,
        )
        if (output.length > 500 && output.toString('ascii', 4, 8) === 'ftyp') return output
      } catch {}
      throw issue(422, 'Video export failed. Check FFmpeg with H.264 support and try again.')
    })
  }
  return { status, image, video }
}
