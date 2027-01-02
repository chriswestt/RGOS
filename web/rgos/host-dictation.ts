import processor from './dictation-processor.js?url&no-inline'
import { InputUnavailable, recordingStream } from './microphone'

type Controls = {
  listening: () => void
  stopping: () => void
  sound: (speaking: boolean) => void
  partial: (words: string) => void
  commit: (words: string) => void
  finish: (send: boolean, error?: string) => void
}

const denied = 'Allow microphone access for RGOS in your device and website settings, then try again.'
const interrupted = 'The microphone stopped. Check your draft and try again.'
const noSpeech = 'No speech detected. Check your microphone and try again.'
const failed = 'Couldn’t finish dictation on your RGOS server. Check your draft and try again.'

async function transcribe(csrf: string, frames: ArrayBuffer[], signal: AbortSignal) {
  const controller = new AbortController()
  const cancel = () => controller.abort()
  signal.addEventListener('abort', cancel, { once: true })
  const timeout = window.setTimeout(cancel, 32000)
  try {
    const response = await fetch('/api/dictation', {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      headers: { 'X-CSRF-Token': csrf, 'Content-Type': 'application/octet-stream' },
      body: new Blob(frames),
      signal: controller.signal,
    })
    if (!response.ok) throw Error()
    const result = await response.json()
    if (typeof result.text !== 'string') throw Error()
    return result.text.trim() as string
  } finally {
    clearTimeout(timeout)
    signal.removeEventListener('abort', cancel)
  }
}

// One request at a time. The newest preview replaces the same phrase while
// the speaker continues. Commit at a pause, the bounded window or Stop.
// Frames are 50 ms. Even a long message only keeps the current phrase in RAM.
export function listenOnHost(csrf: string, ui: Controls) {
  const session = new AbortController()
  const { signal } = session
  let context: AudioContext | undefined
  let stream: MediaStream | undefined
  let source: MediaStreamAudioSourceNode | undefined
  let node: AudioWorkletNode | undefined
  let watchdog = 0
  let stopping = false
  let send = false
  let busy = false
  let heard = false
  let preview = ''
  let frames: ArrayBuffer[] = []
  let lastVoice = 0
  let lastPreview = 0
  let loudFrames = 0
  let started = false

  function release() {
    clearTimeout(watchdog)
    source?.disconnect()
    source = undefined
    if (node) {
      node.port.onmessage = null
      node.disconnect()
      node = undefined
    }
    stream?.getTracks().forEach((track) => track.stop())
    stream = undefined
    void context?.close().catch(() => {})
    context = undefined
  }

  function finish(error?: string, cancel = false) {
    if (signal.aborted) return
    session.abort()
    release()
    if (error && preview && !cancel && !document.hidden) ui.commit(preview)
    ui.finish(send && !cancel && !error && heard, error)
  }

  async function flush() {
    if (busy || signal.aborted) return
    if (loudFrames < 3) {
      if (stopping) finish(heard ? undefined : noSpeech)
      return
    }
    const pause = frames.length - lastVoice >= 12
    const finalize = stopping || frames.length >= 500 || (pause && frames.length >= 100)
    if (!finalize && (frames.length - lastPreview < 40 || lastVoice <= lastPreview)) return

    busy = true
    const size = Math.min(500, frames.length)
    const clip = frames.slice(0, size)
    // A preview already covering the final word and its trailing silence
    // is complete. Avoid waiting on a second identical transcription.
    const ready = finalize && preview && lastPreview >= lastVoice + 6
    if (finalize) {
      frames = frames.slice(size)
      lastVoice = Math.max(0, lastVoice - size)
      loudFrames = lastVoice ? 3 : 0
      lastPreview = 0
    } else lastPreview = size
    try {
      const words = ready ? preview : await transcribe(csrf, clip, signal)
      if (signal.aborted || document.hidden) return finish(undefined, true)
      if (finalize) {
        if (!words) return finish(noSpeech)
        preview = ''
        ui.partial('')
        ui.commit(words)
        heard = true
      } else if (words) {
        preview = words
        ui.partial(words)
      }
    } catch {
      finish(failed)
    } finally {
      busy = false
      void flush()
    }
  }

  function frame({ data }: MessageEvent<{ rms: number; pcm: ArrayBuffer }>) {
    if (stopping || signal.aborted) return
    if (document.hidden) return finish(undefined, true)
    if (!started) {
      started = true
      ui.listening()
    }
    clearTimeout(watchdog)
    watchdog = window.setTimeout(() => finish(interrupted), 5000)
    frames.push(data.pcm)
    if (data.rms > 0.004) {
      lastVoice = frames.length
      loudFrames++
      if (loudFrames >= 3) ui.sound(true)
    } else if (frames.length - lastVoice >= 10) {
      ui.sound(false)
      if (loudFrames < 3) {
        // Ignore isolated clicks and long silence before the first word.
        frames = frames.slice(-6)
        lastVoice = loudFrames = 0
      }
    }
    if (frames.length > 1000) return finish(failed)
    void flush()
  }

  async function open() {
    try {
      if (!window.isSecureContext || !navigator.mediaDevices?.getUserMedia)
        return finish('Microphone unavailable. Open your secure RGOS address and allow microphone access.')
      // Both requests start directly inside the original tap, before any await.
      const audio = (context = new AudioContext())
      void audio.resume().catch(() => finish(interrupted))
      // Fetch the same-origin worklet while permission is being granted.
      // A late permission grant must still be released on cancellation.
      const loaded = audio.audioWorklet.addModule(processor).catch(() => finish(interrupted))
      const input = await recordingStream()
      if (signal.aborted) return input.getTracks().forEach((track) => track.stop())
      stream = input
      for (const track of input.getAudioTracks()) track.onended = () => finish(interrupted)
      watchdog = window.setTimeout(() => finish(interrupted), 8000)
      await loaded
      if (signal.aborted) return
      node = new AudioWorkletNode(audio, 'dictation', { channelCount: 1, channelCountMode: 'explicit' })
      node.port.onmessage = frame
      node.onprocessorerror = () => finish(interrupted)
      source = audio.createMediaStreamSource(input)
      source.connect(node).connect(audio.destination)
      if (audio.state !== 'running') await audio.resume()
    } catch (error) {
      finish(error instanceof InputUnavailable ? error.message :
        error instanceof DOMException && error.name === 'NotAllowedError' ? denied : interrupted)
    }
  }

  return {
    open,
    cancel: () => finish(undefined, true),
    stop(after: boolean) {
      if (stopping || signal.aborted) return
      if (!started) return finish(undefined, true)
      stopping = true
      send = after
      ui.stopping()
      release()
      void flush()
    },
  }
}
