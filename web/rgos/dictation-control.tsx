import { useEffect, useState } from 'react'
import './dictation-control.css'

export function DictationControl({
  starting,
  stopping,
  speaking,
  stop,
}: {
  starting: boolean
  stopping: boolean
  speaking: boolean
  stop: () => void
}) {
  const [elapsed, setElapsed] = useState(0)
  useEffect(() => {
    if (starting || stopping) return
    const started = performance.now()
    const timer = window.setInterval(() => {
      setElapsed(Math.floor((performance.now() - started) / 1000))
    }, 1000)
    return () => window.clearInterval(timer)
  }, [starting, stopping])

  const clock = Math.floor(elapsed / 60) + ':' + String(elapsed % 60).padStart(2, '0')
  return (
    <button
      type="button"
      className="dictation-control recording"
      aria-label="Stop dictation"
      disabled={stopping}
      data-speaking={speaking && !stopping}
      onClick={stop}
    >
      {clock}
      <span aria-hidden="true">
        <i />
        <i />
        <i />
        <i />
        <i />
      </span>
    </button>
  )
}
