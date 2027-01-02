import { useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import { Recognition, problems } from './voice-input'
import { listenOnHost } from './host-dictation'

type Take = {
  stop: (send: boolean) => void
  cancel: () => void
}

function append(text: string, words: string) {
  if (!words) return text
  return text + (text && !/\s$/.test(text) && !/^[.,!?;:]/.test(words) ? ' ' : '') + words
}

// The transcriber revises the last few words repeatedly. Only finalized phrases
// go through the draft store while listening. Both appear in the same field.
export function useMessageDictation(
  text: string,
  setText: Dispatch<SetStateAction<string>>,
  setError: (problem: string) => void,
  submit: () => void,
  hostToken?: string,
) {
  const active = useRef<Take | null>(null)
  const requested = useRef(false)
  const [phase, change] = useState<'idle' | 'starting' | 'listening' | 'stopping'>('idle')
  const [interim, preview] = useState('')
  const [speaking, signal] = useState(false)
  const [audio, captured] = useState(false)

  // Let React commit the final words first. Use the ordinary Send path with
  // its current recipient, attachment, permission and draft checks.
  useLayoutEffect(() => {
    if (!requested.current || phase !== 'idle') return
    requested.current = false
    if (!document.hidden && !active.current) submit()
  }, [phase, submit])

  useLayoutEffect(() => {
    function leave() {
      requested.current = false
      active.current?.cancel()
    }
    const hidden = () => {
      if (document.hidden) leave()
    }
    const dialog = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.closest('dialog[open],[role="dialog"],[role="alertdialog"]'))
        leave()
    }
    window.addEventListener('pagehide', leave)
    window.addEventListener('rgos:window-hidden', leave)
    document.addEventListener('visibilitychange', hidden)
    document.addEventListener('focusin', dialog, true)
    return () => {
      window.removeEventListener('pagehide', leave)
      window.removeEventListener('rgos:window-hidden', leave)
      document.removeEventListener('visibilitychange', hidden)
      document.removeEventListener('focusin', dialog, true)
      leave()
    }
  }, [])

  function start() {
    if (active.current || document.hidden) return
    if (hostToken) {
      const take = listenOnHost(hostToken, {
        listening: () => change('listening'),
        stopping: () => change('stopping'),
        sound: (speaking) => {
          signal(speaking)
          if (speaking) captured(true)
        },
        partial: preview,
        commit: (words) => setText((old) => append(old, words)),
        finish: (send, error) => {
          if (active.current !== take) return
          active.current = null
          signal(false)
          captured(false)
          change('idle')
          preview('')
          if (document.hidden) return
          if (error) setError(error)
          else if (send) requested.current = true
        },
      })
      active.current = take
      setError('')
      change('starting')
      void take.open()
      return
    }
    if (!Recognition) return
    const failure = 'Couldn’t start dictation. Check microphone and speech access or use keyboard dictation.'
    let speech
    try {
      speech = new Recognition()
    } catch {
      return setError(failure)
    }
    const mic = speech
    let committed = 0
    let tail = ''
    let stopping = false
    let send = false
    let timeout = 0
    let silence = 0

    function finish(reason: 'end' | 'error' | 'cancel', message?: string) {
      if (active.current !== take) return
      // Revoke first. abort() can synchronously report errors or another end.
      active.current = null
      clearTimeout(timeout)
      clearTimeout(silence)
      signal(false)
      change('idle')
      preview('')
      if (reason !== 'end') {
        try {
          mic.abort()
        } catch {
          // The speech service already released the microphone.
        }
      }
      if (reason === 'cancel' || document.hidden) return
      if (tail) {
        const words = tail
        setText((old) => append(old, words))
      }
      if (message) setError(message)
      else if (send && tail) setError('Check the last words, then tap Send.')
      else if (send) requested.current = true
    }

    const take: Take = {
      cancel: () => finish('cancel'),
      stop(sendAfter) {
        if (stopping) return
        stopping = true
        send = sendAfter
        change('stopping')
        // A stuck speech service must not leave the draft locked or send a
        // partial message. Preserve the words already on screen for editing.
        timeout = window.setTimeout(() => finish('error', 'Dictation stopped. Check your draft before sending.'), 5000)
        try {
          mic.stop()
        } catch {
          finish('error', 'Dictation ended. Check your draft before sending.')
        }
      },
    }
    active.current = take
    function activity() {
      if (active.current !== take || stopping) return
      signal(true)
      clearTimeout(silence)
      silence = window.setTimeout(() => signal(false), 850)
    }
    mic.lang = navigator.language
    mic.continuous = true
    mic.interimResults = true
    mic.onspeechstart = activity
    mic.onspeechend = () => {
      if (active.current === take) signal(false)
    }
    mic.onresult = ({ results }) => {
      if (active.current !== take || document.hidden) return
      activity()
      const parts = Array.from(results)
      const words = (part: SpeechRecognitionResult) => part[0]?.transcript.trim() ?? ''
      // Results include the earlier finalized prefix on every event.
      const start = committed
      while (committed < parts.length && parts[committed].isFinal !== false) committed++
      const added = parts.slice(start, committed).map(words).reduce(append, '')
      if (added) setText((old) => append(old, added))
      tail = parts.slice(committed).map(words).reduce(append, '')
      preview(tail)
    }
    mic.onend = () => finish('end')
    mic.onerror = (event) => finish('error', problems[event?.error] ?? failure)
    try {
      setError('')
      change('listening')
      // Keep this synchronous with the tap for WebKit's user-activation check.
      mic.start()
    } catch {
      finish('error', failure)
    }
  }

  return {
    start,
    stop: (send = false) => active.current?.stop(send),
    listening: phase !== 'idle',
    starting: phase === 'starting',
    audio,
    stopping: phase === 'stopping',
    speaking,
    value: append(text, interim),
  }
}
