import { useId, useState } from 'react'
import { ChevronDown, ChevronRight, PencilLine, Search, TriangleAlert } from 'lucide-react'
import type { Message } from './client'
import './agent-activity.css'

// What a bot did to reach its reply. One quiet line until the owner asks.
export function ActionTrail({ actions }: { actions: NonNullable<Message['actions']> }) {
  const [open, show] = useState(false)
  const list = useId()
  const failed = actions.filter((action) => !action.ok).length
  return (
    <div className="action-trail">
      <button type="button" aria-expanded={open} aria-controls={list} onClick={() => show(!open)}>
        <span>
          Did {actions.length} {actions.length === 1 ? 'thing' : 'things'}
          {failed > 0 && ' · ' + failed + ' did not work'}
        </span>
        {open ? <ChevronDown size={13} aria-hidden="true" /> : <ChevronRight size={13} aria-hidden="true" />}
      </button>
      <ol id={list} hidden={!open}>
        {actions.map((action, i) => {
          const Icon = action.kind === 'read' ? Search : PencilLine
          return (
            <li key={i}>
              <Icon size={13} aria-hidden="true" />
              <span dir="auto">{action.summary}</span>
              {!action.ok && (
                <span className="action-failed" role="img" aria-label="Did not work" title="Did not work">
                  <TriangleAlert size={13} />
                </span>
              )}
            </li>
          )
        })}
      </ol>
    </div>
  )
}
