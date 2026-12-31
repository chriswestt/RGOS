import { useEffect, useState } from 'react'
import { Clock3 } from 'lucide-react'
import { names, type Bot, type Message } from './client'
import { useLiveAnswer } from './live-answer'
import { Avatar } from './marks'
import './progress.css'

export function progressCopy(progress: Message['progress']) {
  if (!progress) return 'Preparing the request'
  const { phase, step, total } = progress
  if (phase === 'board') return 'Checking task ownership'
  if (phase === 'memory') return 'Checking connected memory'
  if (phase === 'review') return 'Putting the answers together'
  if (phase === 'image') return 'Reviewing your image'
  if (phase === 'computer') return progress.computer?.question ? 'Waiting for your OK' : 'Using your computer'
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
// Provisional text belongs to the on-demand activity view only.
export function LiveDraft({ message }: { message?: Message }) {
  const preview = useLiveAnswer(message?.progress?.writingId)
  return preview ? (
    <div className="live-answer" aria-busy="true" aria-live="off">
      {preview}
    </div>
  ) : null
}

export function Working({ message, bot, inspect }: { message: Message; bot?: Bot; inspect: () => void }) {
  const { progress, queued } = message
  const since = progress?.started ?? message.createdAt
  const [patient, setPatient] = useState(false)
  useEffect(() => {
    const id = window.setTimeout(() => setPatient(true), Math.max(0, since + 8000 - Date.now()))
    return () => window.clearTimeout(id)
  }, [since])
  const [seconds, tick] = useState(0)
  useEffect(() => {
    const count = () => tick(Math.max(0, Math.floor((Date.now() - message.createdAt) / 1000)))
    count()
    const id = window.setInterval(count, 1000)
    return () => window.clearInterval(id)
  }, [message.createdAt])
  const label = queued ? 'Queued for ' + (bot?.name ?? 'reply') : progressCopy(progress)
  const provider = progress?.provider ? names[progress.provider] : ''
  const update = queued
    ? label
    : progress?.fallback && provider
      ? 'Switched to ' + provider
      : patient && progress && progress.phase !== 'answer'
        ? label
        : (bot?.name ?? 'Your bot') + (progress ? ' is thinking…' : ' got your message…')
  return (
    <button
      type="button"
      className="working live-task"
      onClick={inspect}
      title={[bot?.name, label, provider, 'Task activity'].filter(Boolean).join(' · ')}
      aria-label="View task activity"
      aria-description={[bot?.name, label, provider].filter(Boolean).join(' · ')}
    >
      {bot && <Avatar bot={bot} size={26} />}
      {queued ? (
        <Clock3 size={14} />
      ) : (
        <span className="task-pulse" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      )}
      {update && (
        <small>
          {update}
          {!queued && seconds >= 5 && <span aria-hidden="true"> {seconds}s</span>}
        </small>
      )}
    </button>
  )
}
