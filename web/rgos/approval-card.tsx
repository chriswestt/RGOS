import { useState } from 'react'
import { failure, type Action, type Message } from './client'
import './approval-card.css'

// What a bot wants to spend. Nothing happens until Approve.
export function ApprovalCard({ message, action }: { message: Message; action: Action }) {
  const [busy, setBusy] = useState(false)
  const [error, report] = useState('')
  const { status, summary, details, keys } = message.approval!
  async function send(type: 'approveRequest' | 'dismissRequest') {
    setBusy(true)
    report('')
    try {
      await action({ type, messageId: message.id })
    } catch (e) {
      report(failure(e))
    } finally {
      setBusy(false)
    }
  }
  return (
    <section className="approval-card" aria-label="Approval request">
      <strong dir="auto">{summary}</strong>
      {details && <p dir="auto">{details}</p>}
      {!!keys?.length && <small>Uses: {keys.join(', ')}</small>}
      {error && <p role="alert">{error}</p>}
      <footer role="status">
        {status === 'ready' ? (
          <>
            <button
              type="button"
              className="pill primary"
              disabled={busy}
              onClick={() => void send('approveRequest')}
            >
              Approve
            </button>
            <button
              type="button"
              className="pill"
              disabled={busy}
              onClick={() => void send('dismissRequest')}
            >
              Not now
            </button>
          </>
        ) : status === 'running' ? (
          'Approved. Working on it…'
        ) : status === 'done' ? (
          'Approved'
        ) : status === 'dismissed' ? (
          'Not approved'
        ) : (
          'This was interrupted. Ask again if it is still needed.'
        )}
      </footer>
    </section>
  )
}
