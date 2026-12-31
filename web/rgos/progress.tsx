import { Clock3 } from 'lucide-react'
import type { Bot, Message } from './client'
import { useLiveAnswer } from './live-answer'
import { Avatar } from './marks'
import './progress.css'

export function progressCopy(progress: Message['progress']) {
  if (!progress) return 'Preparing the request'
  const { phase, step, total } = progress
  if (phase === 'tool') {
    const note = progress.note?.trim().replace(/(\.+|…)$/, '')
    return (note || 'Working') + '…'
  }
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

export function Working({ queued, bot }: { queued?: boolean; bot?: Bot }) {
  return (
    <div
      className="working live-task"
      role="status"
      aria-label={queued ? 'Queued' : (bot?.name ?? 'Bot') + ' is typing'}
    >
      {!queued && bot && <Avatar bot={bot} size={26} />}
      {queued ? (
        <Clock3 size={14} aria-hidden="true" />
      ) : (
        <span className="task-pulse" aria-hidden="true">
          <i />
          <i />
          <i />
        </span>
      )}
    </div>
  )
}
