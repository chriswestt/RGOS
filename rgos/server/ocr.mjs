import { spawn } from 'node:child_process'
import { lstatSync } from 'node:fs'
import { isAbsolute } from 'node:path'

const issue = (status, message) => Object.assign(Error(message), { expose: true, status })
const messages = {
  format: 'Choose a still PNG, JPEG, WebP or a scanned PDF.',
  size: 'Choose a smaller image or a simpler PDF. Images can be up to 8,192 pixels per side and 32 megapixels.',
  locked: 'Choose an unlocked PDF that allows copying.',
  annotated: 'This PDF contains annotations. Choose a flattened scan or a screenshot of the visible text.',
  empty: 'No text found. Try a clearer image or a closer crop.',
  failed: 'Your Mac couldn’t read this file. Try a clearer image or a smaller scan.',
}
const unavailable = () => issue(503, 'Text recognition requires the RGOS Mac app.')

// The app supplies the fixed path inside its bundle. Never discover or run
// a program by name, use a shell, or pass through a file name from the UI.
function installed(binary) {
  if (typeof binary !== 'string' || !isAbsolute(binary)) return false
  try {
    const info = lstatSync(binary)
    return info.isFile() && info.uid === process.getuid() && !!(info.mode & 0o100) && !(info.mode & 0o022)
  } catch {
    return false
  }
}

function recognize(binary, bytes, signal) {
  return new Promise((resolve, reject) => {
    const child = spawn(binary, [], {
      cwd: '/',
      env: { LANG: 'C' },
      shell: false,
      stdio: ['pipe', 'pipe', 'ignore'],
      timeout: 30000,
      killSignal: 'SIGKILL',
    })
    const kill = () => child.kill('SIGKILL')
    signal?.addEventListener('abort', kill, { once: true })
    let length = 0,
      failed = false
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
      length += chunk.length
      if (length > 160 * 1024) return kill()
      chunks.push(chunk)
    })
    child.once('close', (code) => {
      signal?.removeEventListener('abort', kill)
      if (signal?.aborted) return reject(signal.reason)
      if (code !== 0 || failed || length > 160 * 1024) return reject(issue(422, messages.failed))
      try {
        resolve(JSON.parse(Buffer.concat(chunks)))
      } catch {
        reject(issue(422, messages.failed))
      }
    })
    child.stdin.end(bytes)
  })
}

export function createOCR({ binary } = {}) {
  let active = false
  return {
    get available() {
      return installed(binary)
    },
    async read(bytes, signal) {
      signal?.throwIfAborted()
      if (!installed(binary)) throw unavailable()
      if (active) throw issue(429, 'Your Mac is reading another file. Try again shortly.')
      if (!Buffer.isBuffer(bytes) || bytes.length < 12) throw issue(422, messages.format)
      if (bytes.length > 16 * 1024 ** 2) throw issue(413, 'Choose a file up to 16 MB.')
      const starts = (value) => bytes.toString('latin1', 0, value.length) === value
      if (
        !starts('%PDF-') &&
        !starts('\x89PNG\r\n\x1a\n') &&
        !starts('\xff\xd8\xff') &&
        !(starts('RIFF') && bytes.toString('latin1', 8, 12) === 'WEBP')
      )
        throw issue(422, messages.format)

      active = true
      try {
        const result = await recognize(binary, bytes, signal)
        if (typeof result?.error === 'string' && Object.hasOwn(messages, result.error))
          throw issue(422, messages[result.error])
        if (typeof result?.text !== 'string' || Buffer.byteLength(result.text) > 65536)
          throw issue(422, messages.failed)
        const text = result.text
          .replace(/\r\n?/g, '\n')
          .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
          .trim()
        if (!text) throw issue(422, messages.empty)
        return result.partial === true ? { text, note: 'Only the first 3 pages were scanned.' } : { text }
      } finally {
        active = false
      }
    },
  }
}
