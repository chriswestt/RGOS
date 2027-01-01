import { useMemo, useState } from 'react'
import type { Message } from './client'
import { Answer } from './answer'
import { isPage, pageTitle } from './page-model'
import { Panel } from './panels'
import './private-pages.css'

type Entry = { id: string; title: string; updatedAt: number; text: string }
type View = { pages: Entry[]; id?: string }
type Props = { messages: Message[]; threadId: string; close: () => void }

// The app owns the controls and refreshes. The document gets neither a
// session nor permission to call back into the parent.
export function PageView({ view, select }: { view: View; select: (id: string) => void }) {
  const selected = view.pages.find(p => p.id === view.id)
  if (!view.pages.length) return <p className="rp-note">Ask a bot in this chat to make a private page.</p>
  return (
    <div className="rp-section private-pages">
      {/* The native picker stays accessible. Its visible label can wrap. */}
      <div className="rp-card private-picker">
        <bdi aria-hidden="true">{selected?.title ?? 'Choose a page'}</bdi>
        <select
          aria-label="Choose a private page"
          value={selected?.id ?? ''}
          onChange={event => select(event.target.value)}
        >
          {!selected && <option value="" disabled>Choose a page</option>}
          {view.pages.map(p => <option key={p.id} value={p.id}>{p.title}</option>)}
        </select>
      </div>
      {selected ? (
        <>
          <p className="rp-tip" role="status">
            Updated {new Date(selected.updatedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
          </p>
          <div className="private-page-body" key={selected.id}>
            <Answer text={selected.text} />
          </div>
        </>
      ) : <p className="rp-tip" role="status">That page is no longer available.</p>}
    </div>
  )
}

// The worker sends the pages with the rest of the thread. Reuse the same
// message IDs and safe renderer as chat, including on incremental refresh.
export default function PrivatePages({ threadId, messages, close }: Props) {
  const [id, select] = useState('')
  const pages = useMemo(() => {
    const rows = messages.filter(m => m.threadId === threadId && !m.between && !m.handoffFrom && !m.handoffTo)
    const requests = new Map(rows.filter(m => !m.botId).map(m => [m.runId, m]))
    return rows.filter(m => isPage(m, requests.get(m.runId))).map(m => ({
      id: m.id, title: pageTitle(m.text), updatedAt: m.answeredAt ?? m.createdAt, text: m.text,
    })).sort((a, b) => b.updatedAt - a.updatedAt)
  }, [messages, threadId])
  return (
    <Panel title="Private pages" description="Pages from this chat." close={close}>
      <PageView view={{ pages, id: id || pages[0]?.id }} select={select} />
    </Panel>
  )
}
