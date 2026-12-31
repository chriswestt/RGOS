import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { FileClock, Check, ShieldCheck, ChevronRight, Trash2, LoaderCircle } from 'lucide-react'
import { Panel, Switch } from './panels'
import { failure, type Thread } from './client'
import type { Draft } from './chat'
import type { DraftBook } from './draft-book'
import type { Slot } from './draft-storage'
import './draft-recovery.css'

export function RecoverySettings({
  book,
  remote,
  threads,
  select,
}: {
  book: DraftBook
  remote: boolean
  threads: Thread[]
  select: (id: string) => void
}) {
  const state = useSyncExternalStore(book.subscribe, book.snapshot)
  const [confirm, ask] = useState(false)
  const live = threads.filter((t) => state.copies.some((c) => c.thread === t.id))
  const label = 'Recover drafts on this device'
  return (
    <>
      <div className="rp-row">
        <span className="rp-grow">
          {label}
          <span className="rp-detail">
            Keep encrypted copies of unsent text and attachments in this browser.
            {remote
              ? ' Signing out clears copies. A new login can’t unlock earlier drafts.'
              : ' Reopen this private Mac workspace to restore a draft.'}
          </span>
        </span>
        <Switch
          label={label}
          value={state.enabled}
          disabled={state.unlocking}
          change={() => {
            if (state.enabled) ask(true)
            else void book.enable()
          }}
        />
      </div>
      {state.warning && <div role="alert">{state.warning}</div>}
      {confirm && state.enabled && (
        <div className="rp-row dr-confirm">
          <span className="rp-grow">
            Turn off recovery and erase saved copies in this browser? Your open composers stay intact.
          </span>
          <button className="pill" onClick={() => ask(false)}>
            Cancel
          </button>
          <button
            className="pill primary"
            onClick={() => {
              ask(false)
              void book.disable()
            }}
          >
            Turn off and erase
          </button>
        </div>
      )}
      {state.enabled && !confirm && (
        <>
          <div className="rp-row">
            <ShieldCheck size={16} />
            <span className="rp-grow">
              {state.unlocking ? 'Opening drafts…' : state.copies.length + ' of 40 drafts'}
              <span className="rp-detail">Up to 256 MB. Recovery never sends a message.</span>
            </span>
            {state.warning && (
              <button className="pill" onClick={() => void book.enable()}>
                Retry
              </button>
            )}
          </div>
          {live.map((t) => (
            <button className="rp-row" key={t.id} onClick={() => select(t.id)}>
              <FileClock size={16} />
              <span className="rp-grow">{t.title}</span>
              <ChevronRight size={16} />
            </button>
          ))}
        </>
      )}
    </>
  )
}

export function DraftNotice({
  book,
  thread,
  occupied,
  apply,
}: {
  book: DraftBook
  thread: Thread
  occupied: boolean
  apply: (draft: Draft) => void
}) {
  const state = useSyncExternalStore(book.subscribe, book.snapshot)
  const [show, open] = useState(false)
  const [pending, wait] = useState(false)
  const [question, ask] = useState('')
  const [note, report] = useState<'restored' | 'accepted'>()
  const [issue, warn] = useState('')
  const id = thread.id
  const mounted = useRef(false)
  useLayoutEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [id])
  useEffect(() => {
    if (!note) return
    const timeout = setTimeout(() => report(undefined), 5500)
    return () => clearTimeout(timeout)
  }, [note])
  const active = state.active.get(id)
  const copies = state.copies.filter((s) => s.thread === id && active?.id !== s.id)
  const saving = state.saving.has(id)
  const problem = state.problems.get(id) || state.warning
  if (!state.enabled) return null
  async function choose(slot: Slot, discard = false) {
    if (pending) return
    wait(true)
    warn('')
    try {
      if (discard) await book.discard(slot)
      else {
        const saved = await book.resume(slot, () => mounted.current)
        if (saved) {
          apply(saved)
          report('restored')
        } else report('accepted')
      }
      ask('')
      open(false)
    } catch (e) {
      warn(failure(e))
    } finally {
      wait(false)
    }
  }
  const showNote = note && occupied === (note === 'restored')
  const status = saving ? 'Saving draft…' : active ? 'Draft saved on this device' : ''
  return (
    <>
      {(copies.length > 0 || showNote || problem || status) && (
        <div className="dr-strip">
          {copies.length > 0 && (
            <button
              className="dr-open"
              onClick={() => {
                open(true)
                warn('')
                ask('')
              }}
            >
              <FileClock size={15} />
              {copies.length === 1 ? 'Saved draft' : copies.length + ' saved drafts'}
              <ChevronRight size={13} />
            </button>
          )}
          {problem ? (
            <span role="alert">{problem}</span>
          ) : showNote ? (
            <button className="dr-note" onClick={() => report(undefined)}>
              {note === 'restored'
                ? 'Draft restored. Review before sending.'
                : 'Already sent. Check this chat for the original message.'}
            </button>
          ) : status ? (
            <span className="dr-saved">
              {saving ? <LoaderCircle size={13} className="spin" /> : <Check size={14} />}
              {status}
            </span>
          ) : null}
        </div>
      )}
      {show && (
        <Panel
          title="Saved drafts"
          close={() => {
            if (!pending) open(false)
          }}
        >
          <div className="dr-library">
            <p className="rp-detail">
              {occupied
                ? 'Finish your current draft before restoring another.'
                : 'Restore a copy to your composer. Nothing will be sent.'}
            </p>
            {copies.map((slot) => (
              <div key={slot.id} className="dr-line">
                <div>
                  <strong>{new Date(slot.modified).toLocaleString()}</strong>
                  <p className="rp-detail">
                    {slot.parts.length === 0
                      ? 'Text only'
                      : slot.parts.length === 1
                        ? '1 attachment'
                        : slot.parts.length + ' attachments'}
                  </p>
                </div>
                {question === slot.revision ? (
                  <>
                    <button className="pill" disabled={pending} onClick={() => ask('')}>
                      Keep
                    </button>
                    <button
                      className="pill primary"
                      disabled={pending}
                      onClick={() => void choose(slot, true)}
                    >
                      Discard draft
                    </button>
                  </>
                ) : (
                  <>
                    <button className="pill" disabled={occupied || pending} onClick={() => void choose(slot)}>
                      Restore
                    </button>
                    <button
                      className="icon"
                      aria-label="Discard saved copy"
                      disabled={pending}
                      onClick={() => ask(slot.revision)}
                    >
                      <Trash2 size={16} />
                    </button>
                  </>
                )}
              </div>
            ))}
            {copies.length === 0 && <p>No saved drafts left in this chat.</p>}
            {pending && <div role="status">Checking this draft…</div>}
            {issue && <div role="alert">{issue}</div>}
          </div>
        </Panel>
      )}
    </>
  )
}
