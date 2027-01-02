import { useRef, useState } from 'react'
import { failure, type Action, type Message } from './client'
import './agent-approval-card.css'

type Decision = 'approveRequest' | 'dismissRequest'
const feedback = {
  approveRequest: 'Approving…',
  dismissRequest: 'Declining…',
  syncing: 'Decision sent. Syncing…',
}

function statusLine(message: Message) {
  const { status, followUpStatus, followUpStarted } = message.approval!
  // Recording the approval and doing the work can finish at different times.
  if (status === 'running' || status === 'done') {
    switch (followUpStatus) {
      case 'working':
        return followUpStarted ? 'Approved. Working on it…' : 'Approved. Starting…'
      case 'done':
        return 'Approved. Follow-up complete.'
      case 'paused':
        return 'Approved. Work paused. Choose Resume in chat to continue.'
      case 'error':
        return 'Approved, but the follow-up failed. Check the reply in chat.'
      case 'stopped':
        return 'Approved. Work stopped.'
    }
  }
  switch (status) {
    case 'pending':
      return message.status === 'paused' ? 'Resume the reply to review this request.' : 'Finishing the reply…'
    case 'running':
      return 'Approved. Working on it…'
    case 'done':
      return 'Approved'
    case 'failed':
      return 'Approved, but the action failed.'
    case 'dismissed':
      return message.status === 'done' ? 'Declined. No action taken.' : 'Closed. No action taken.'
    default:
      return 'RGOS could not confirm what happened.'
  }
}

// What a bot wants to spend. Nothing happens until Approve.
export function ApprovalCard({ message, action }: { message: Message; action: Action }) {
  const sending = useRef(false)
  const [busy, setBusy] = useState<Decision | 'syncing'>()
  const [error, report] = useState('')
  const { status, summary, details, keys, result } = message.approval!
  const uses = Array.isArray(keys) && keys.every((key) => typeof key === 'string') && keys.join(', ')
  async function send(type: Decision) {
    if (sending.current || status !== 'ready') return
    sending.current = true
    setBusy(type)
    report('')
    try {
      await action({ type, messageId: message.id })
      // A successful POST can arrive before the updated snapshot. Never show
      // the active buttons again while the old ready card is still on screen.
      setBusy('syncing')
    } catch (e) {
      sending.current = false
      setBusy(undefined)
      report(failure(e))
    }
  }
  return (
    <section className="agent-approval-card" aria-label="Approval request">
      <strong dir="auto">{typeof summary === 'string' && summary}</strong>
      {typeof details === 'string' && details && <p dir="auto">{details}</p>}
      {uses && <small>Uses: {uses}</small>}
      {error && status === 'ready' && <p role="alert">{error}</p>}
      <footer role="status">
        {status !== 'ready' ? statusLine(message) : busy ? feedback[busy] : (
          <>
            <button
              type="button"
              className="pill primary"
              onClick={() => void send('approveRequest')}
            >
              Approve
            </button>
            <button
              type="button"
              className="pill"
              onClick={() => void send('dismissRequest')}
            >
              Decline
            </button>
          </>
        )}
        {status === 'failed' && typeof result === 'string' && result && <p dir="auto">{result}</p>}
      </footer>
    </section>
  )
}
