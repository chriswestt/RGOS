// Short, unsent drafts. Only mono 16 kHz PCM arrives. The worker constructs
// the WAV header itself and feeds the private host's Whisper process over a
// pipe. No file, attachment, model provider or chat action is involved.
import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'

const sampleRate = 16000
export const maxDictationBytes = 30 * sampleRate * 2

function wav(pcm) {
  const header = Buffer.alloc(44)
  header.write('RIFF')
  header.writeUInt32LE(36 + pcm.length, 4)
  header.write('WAVEfmt ', 8)
  header.writeUInt32LE(16, 16)
  header.writeUInt16LE(1, 20)
  header.writeUInt16LE(1, 22)
  header.writeUInt32LE(sampleRate, 24)
  header.writeUInt32LE(sampleRate * 2, 28)
  header.writeUInt16LE(2, 32)
  header.writeUInt16LE(16, 34)
  header.write('data', 36)
  header.writeUInt32LE(pcm.length, 40)
  return Buffer.concat([header, pcm])
}

export function createDictation({
  binary = '/usr/bin/whisper-cli',
  model = '/opt/rgos/models/ggml-base.bin',
} = {}) {
  try {
    accessSync(binary, constants.X_OK)
    accessSync(model, constants.R_OK)
  } catch {
    // Installations without the local model keep their browser dictation.
    return
  }
  let busy = false
  return async (pcm, signal) => {
    signal.throwIfAborted()
    if (!pcm.length || pcm.length > maxDictationBytes || pcm.length % 2) throw Error()
    if (busy) return { busy: true }
    busy = true
    try {
      const text = await new Promise((resolve, reject) => {
        // Whisper's encoder uses 50 frames/second. Leave four seconds of
        // padding and avoid encoding 30s of silence on each short preview.
        const context = Math.min(1500, Math.ceil(pcm.length / (sampleRate * 2) * 50) + 200)
        // This CLI requires an output stem for stdin even with no file
        // writers enabled. Only stdout is used.
        const child = spawn(binary, [
          '-m', model, '-l', 'en', '-nt', '-np', '-t', '4', '-bs', '1', '-bo', '1',
          '-ac', String(context), '-of', 'session', '-f', '-',
        ], {
          env: { LANG: 'C.UTF-8' },
          stdio: ['pipe', 'pipe', 'ignore'],
          signal,
          timeout: 25000,
          killSignal: 'SIGKILL',
        })
        let output = ''
        child.on('error', reject)
        child.stdin.on('error', () => {}) // A cancelled process may stop reading early.
        child.stdout.setEncoding('utf8').on('data', (chunk) => {
          output += chunk
          if (output.length > 16000) child.kill('SIGKILL')
        })
        child.once('close', (code) => {
          if (code !== 0 || output.length > 16000) return reject(Error())
          const words = output.split(/\r?\n/).map((line) => line.trim())
            .filter((line) => line && !/^(\[[^\]]*\]|\([^)]*\)|\*[^*]*\*|[♪♫]+)[.\s]*$/.test(line))
          resolve(words.join(' '))
        })
        child.stdin.end(wav(pcm))
      })
      return { text }
    } finally {
      busy = false
    }
  }
}
