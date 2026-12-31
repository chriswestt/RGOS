import { useEffect, useState } from 'react'
import { ChevronRight, Clock3 } from 'lucide-react'
import { names, type Message } from './client'
import { useLiveAnswer } from './live-answer'
import './progress.css'

export function progressCopy(progress: Message['progress']) {
  if (!progress) return 'Preparing the request'
  const { phase, step, total } = progress
  if (phase === 'board') return 'Checking task ownership'
  if (phase === 'memory') return 'Checking connected memory'
  if (phase === 'review') return 'Putting the answers together'
  if (phase === 'image') return 'Reviewing your image'
  if (phase === 'compare') return 'Preparing an independent answer'
  if (phase === 'handoff') return 'Working on a delegated step'
  if (phase === 'step')
    return (
      'Step ' +
      step +
      ' of ' +
      total +
      (step === total ? ' · Finishing the answer' : ' · Working through the plan')
    )
  return 'Preparing an answer'
}
function Elapsed({ since }: { since: number }) {
  const [now, set] = useState(Date.now)
  useEffect(() => {
    const tick = setInterval(() => set(Date.now()), 1000)
    return () => clearInterval(tick)
  }, [])
  const seconds = Math.max(0, Math.floor((now - since) / 1000))
  return seconds >= 3 ? (
    <time aria-hidden="true">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
    </time>
  ) : null
}
export function Working({ message, bot, inspect }: { message: Message; bot?: string; inspect: () => void }) {
  const { progress, queued } = message
  const preview = useLiveAnswer(progress?.writingId)
  const label = preview ? 'Writing reply' : queued ? 'Queued for ' + bot : progressCopy(progress)
  const provider = progress?.provider
    ? (progress.fallback ? 'Switched to ' : '') + names[progress.provider]
    : ''
  return (
    <>
      <button
        type="button"
        className="working live-task"
        onClick={inspect}
        title="Task activity"
        aria-label="View task activity"
        aria-description={[bot, label, provider].filter(Boolean).join(' · ')}
      >
        {queued ? (
          <Clock3 size={14} />
        ) : (
          <div className="task-pulse">
            <i />
            <i />
            <i />
          </div>
        )}
        <div className="live-copy">
          <strong>{label}</strong>
          {!queued && (
            <small>
              {[bot, provider].filter(Boolean).join(' · ')}
              {progress && <Elapsed key={progress.started} since={progress.started} />}
            </small>
          )}
        </div>
        <ChevronRight size={14} />
      </button>
      {preview && (
        <div className="live-answer" aria-busy="true" aria-live="off">
          {preview}
        </div>
      )}
    </>
  )
}
