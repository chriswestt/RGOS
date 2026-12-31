import { useEffect, useMemo, useRef, useState } from 'react'
import { Tooltip } from '@base-ui/react/tooltip'
import { Menu } from '@base-ui/react/menu'
import {
  ChevronRight,
  CircleAlert,
  Clock3,
  Copy,
  Eye,
  EyeOff,
  FolderInput,
  FolderPlus,
  Folders,
  Mail,
  MoreHorizontal,
  Pause,
  Pencil,
  Pin,
  PinOff,
  Settings2,
  Trash2,
} from 'lucide-react'
import type { Message, Snapshot, Thread } from './client'
import { initials, Portrait } from './marks'
import { Panel } from './panels'
import { taskIndex } from './task-index'
import { SectionsDialog, useSections, type SectionDialog } from './sections'
import { plainText } from './writing-tools'
import { clearThreadUnread, markThreadUnread, useChatPress } from './roster-support'
import './roster.css'
import './roster-actions.css'

export { clearThreadUnread, markThreadUnread, useRosterUnread } from './roster-support'

// Store only IDs on this device. Visibility is a presentation preference and
// never changes membership, notifications, permission checks or running work.
const key = 'rgos.roster.v1'
type Placement = 'pinned' | 'hidden'
type Stored = Placement | 'hidden-pinned'
function readRoster(): Record<string, Stored> {
  try {
    const saved = JSON.parse(localStorage.getItem(key) || '{}')
    return Object.fromEntries(
      Object.entries(saved).filter(
        (entry): entry is [string, Stored] =>
          entry[1] === 'pinned' || entry[1] === 'hidden' || entry[1] === 'hidden-pinned',
      ),
    )
  } catch {
    return {}
  }
}

export function useRoster(threads: Thread[], expanded: boolean) {
  const [stored, setPlacement] = useState(readRoster)
  // Hiding does not discard a pin, its position, or its section membership.
  const placement: Record<string, Placement> = Object.fromEntries(
    Object.entries(stored).map(([id, value]) => [id, value === 'hidden-pinned' ? 'hidden' : value]),
  )
  const { sections, update } = useSections()
  useEffect(() => {
    const sync = (event: StorageEvent) => {
      if (event.key === key || event.key === null) setPlacement(readRoster())
    }
    window.addEventListener('storage', sync)
    return () => window.removeEventListener('storage', sync)
  }, [])
  function change(id: string, position?: Placement) {
    const next = { ...stored }
    if (position === 'hidden' && next[id] === 'pinned') next[id] = 'hidden-pinned'
    else if (!position && next[id] === 'hidden-pinned') next[id] = 'pinned'
    else if (position) next[id] = position
    else delete next[id]
    setPlacement(next)
    try {
      localStorage.setItem(key, JSON.stringify(next))
    } catch {
      // Private browsing can limit persistence to this tab.
    }
  }
  const pins = Object.keys(placement).filter((id) => placement[id] === 'pinned')
  const pinned = threads.filter((t) => placement[t.id] === 'pinned')
  pinned.sort((a, b) => pins.indexOf(a.id) - pins.indexOf(b.id))
  const regular = threads.filter((t) => !placement[t.id])
  if (!expanded) regular.sort((a, b) => Number(b.group) - Number(a.group))
  const hidden = threads.filter((t) => placement[t.id] === 'hidden')
  const membership = new Map<string, Thread[]>()
  const groups = sections.map((section) => ({ section, chats: [] as Thread[] }))
  for (const { section, chats } of groups) for (const id of section.members) membership.set(id, chats)
  const rest: Thread[] = []
  for (const chat of regular) (membership.get(chat.id) ?? rest).push(chat)
  // Keyboard shortcuts follow visible chats first. Search, unread counts and
  // the empty-state check still need the chats behind folded headings.
  const visible = [...pinned, ...groups.flatMap((g) => (g.section.collapsed ? [] : g.chats)), ...rest]
  const list = [...visible, ...groups.flatMap((g) => (g.section.collapsed ? g.chats : []))]
  return { visible, list, hidden, placement, change, pinned, groups, rest, sections, update }
}
type Roster = ReturnType<typeof useRoster>

function useOngoing({ runs, messages }: Snapshot) {
  return useMemo(() => {
    const index = taskIndex(runs, messages)
    return (id: string) => {
      const group = index.get(id)
      const queued = group?.working.filter((item) => item.run.queued).length ?? 0
      const running = (group?.working.length ?? 0) > queued
      const count = group?.paused.length ?? 0
      const waiting = count ? count + (count === 1 ? ' paused task' : ' paused tasks') : ''
      const description = [running && 'Working', queued && queued + ' queued', waiting]
        .filter(Boolean)
        .join(' · ')
      return { running, queued, waiting, description }
    }
  }, [runs, messages])
}

function Preview({
  message,
  thread,
  bots,
  status,
  running,
}: {
  message?: Message
  thread: Thread
  bots: Snapshot['bots']
  status: string
  running: boolean
}) {
  // Bound Markdown parsing to the visible excerpt. The chat, search and
  // exports retain the complete source, including destinations and syntax.
  // A teammate's message says who it is from, never what it says.
  const sender =
    message?.handoffTo && message.botId && !thread.group && !thread.botIds.includes(message.botId)
      ? (bots.find((b) => b.id === message.botId)?.name ?? 'a teammate')
      : ''
  const text = sender ? 'Message from ' + sender : message?.text.slice(0, 768)
  const preview = useMemo(() => (text ? plainText(text).replace(/\s+/g, ' ').trim() : ''), [text])
  const fallback =
    message?.attachments?.[0]?.name || (thread.group ? thread.botIds.length + ' bots' : 'New conversation')
  return <small>{running ? 'Working…' : (status ? status + ' · ' : '') + (preview || fallback)}</small>
}
export function RosterList({
  state,
  roster,
  current,
  last,
  unread,
  unsent,
  select,
  editBot,
  deleteBot,
  openHidden,
  expanded,
}: {
  state: Snapshot
  roster: Roster
  current?: string
  last: Map<string, Message>
  unread: ReadonlySet<string>
  unsent: ReadonlySet<string>
  select: (id: string) => void
  editBot: (id: string) => void
  deleteBot: (bot: { id: string; name: string }) => void
  openHidden: () => void
  expanded: boolean
}) {
  const [peek] = useState(() => Tooltip.createHandle<Thread>())
  const [menu] = useState(() => Menu.createHandle<Thread>())
  const { list, hidden, placement, change, pinned: pins, groups, rest, sections, update } = roster
  const [dialog, open] = useState<SectionDialog>()
  const [warning, warn] = useState('')
  const [showHidden, disclose] = useState(false)
  const [copyFallback, setCopyFallback] = useState('')
  const [copied, confirmCopy] = useState(0)
  const returnTo = useRef('')
  const chatMenu = useRef<HTMLDivElement>(null)
  const keyboardMenu = useRef(false)
  const press = useChatPress((button, keyboard = false) => {
    keyboardMenu.current = keyboard
    peek.close()
    returnTo.current = button.id
    menu.open(button.dataset.trigger!)
  })
  const ongoing = useOngoing(state)
  const hiddenUnread = hidden.filter((t) => unread.has(t.id)).length
  const hiddenPaused = hidden.some((t) => ongoing(t.id).waiting)
  const hiddenCurrent = hidden.some((t) => t.id === current)
  const hiddenDescription = [
    hidden.length + (hidden.length === 1 ? ' chat' : ' chats'),
    hiddenUnread && hiddenUnread + ' unread',
    hiddenPaused && 'Paused tasks',
    hiddenCurrent && 'Current chat',
  ]
    .filter(Boolean)
    .join(' · ')
  useEffect(() => {
    if (!copied) return
    const timeout = window.setTimeout(() => confirmCopy(0), 2100)
    return () => window.clearTimeout(timeout)
  }, [copied])
  async function copy(id: string) {
    try {
      await navigator.clipboard.writeText(id)
      confirmCopy(Date.now())
    } catch {
      setCopyFallback(id)
    }
  }
  function visit(id: string) {
    clearThreadUnread(id)
    select(id)
  }
  function restore(id: string) {
    const row = document.getElementById('roster-chat-' + id)
    if (row) return row
    const section = sections.find((s) => s.members.includes(id))
    return (
      (section && document.getElementById('roster-section-' + section.id)) ||
      document.getElementById('roster-hidden')
    )
  }
  function reveal(id: string) {
    change(id)
    if (hidden.length === 1) disclose(false)
    requestAnimationFrame(() => restore(id)?.focus())
  }
  function row(t: Thread, i: number, rows: Thread[]) {
    const m = last.get(t.id)
    const { running, queued, waiting, description: activity } = ongoing(t.id)
    const paused = !running && !queued && !!waiting
    // A message that never left matters more than the state of earlier work.
    const stuck = unsent.has(t.id)
    const failed = stuck || (!activity && m?.status === 'error')
    const pinned = placement[t.id] === 'pinned'
    const concealed = placement[t.id] === 'hidden'
    const previous = rows[i - 1]
    const split =
      !concealed &&
      !groups.length &&
      previous &&
      !pinned &&
      (placement[previous.id] === 'pinned' || (!expanded && previous.group !== t.group))
    const status = stuck ? 'Message not sent' : failed ? 'Failed' : activity
    const description = [concealed && 'Hidden', pinned && 'Pinned', status, unread.has(t.id) && 'Unread']
      .filter(Boolean)
      .join(' · ')
    const trigger = 'chat-actions-' + t.id
    return (
      <div key={t.id}>
        {split && <div className="rail-sep" />}
        <div className="roster-row">
          <Tooltip.Trigger
            handle={peek}
            payload={t}
            disabled={expanded}
            delay={0}
            {...press}
            id={'roster-chat-' + t.id}
            data-trigger={trigger}
            className="chat-link"
            aria-keyshortcuts="Shift+F10"
            data-unread={unread.has(t.id) || undefined}
            aria-label={t.title}
            aria-description={description || undefined}
            title={expanded ? [t.title, description].filter(Boolean).join(' · ') : undefined}
            aria-current={t.id === current ? 'page' : undefined}
            onClick={() => visit(t.id)}
          >
            <span className="portrait">
              <Portrait thread={t} bots={state.bots} size={expanded ? 36 : 30} />
              {pinned && <Pin className="pinned" size={15} />}
              {running && !stuck && <i aria-label="Working" className="busy-ring" />}
              {!running && !!queued && !stuck && <Clock3 size={16} className="queued" aria-hidden />}
              {paused && !stuck && <Pause size={16} className="paused" />}
              {failed && <CircleAlert size={16} className="failed" />}
              {!expanded && unread.has(t.id) && <i aria-label="Unread" className="dot" />}
            </span>
            {expanded && (
              <span className="rail-text">
                <strong>{t.title}</strong>
                <Preview message={m} thread={t} bots={state.bots} running={running && !stuck} status={status} />
              </span>
            )}
            {expanded && unread.has(t.id) && <i aria-label="Unread" className="dot" />}
          </Tooltip.Trigger>
          {concealed && expanded && (
            <button
              className="icon rs-unhide"
              title="Unhide"
              aria-label={'Unhide ' + t.title}
              onClick={() => reveal(t.id)}
            >
              <Eye size={16} />
            </button>
          )}
          {/* Invisible positioning anchor for right-click, long-press and Shift+F10. */}
          <Menu.Trigger
            className="roster-more"
            tabIndex={-1}
            aria-hidden="true"
            id={trigger}
            handle={menu}
            payload={t}
          />
        </div>
      </div>
    )
  }
  return (
    <nav className="rail-list" aria-label="Chat list">
      {groups.length ? (
        <>
          <button
            className="rs-manage"
            aria-label="Manage sections"
            title="Manage sections"
            onClick={() => open({ mode: 'manage' })}
          >
            <Folders size={16} />
            {expanded && (
              <>
                <span>Sections</span>
                <Settings2 size={15} />
              </>
            )}
          </button>
          {!!pins.length && (
            <div className="rs-block" role="group" aria-label="Pinned chats">
              {expanded && <div className="rs-label">Pinned</div>}
              {pins.map(row)}
            </div>
          )}
          {groups.map(({ section: s, chats }) => {
            const active = chats.some((t) => t.id === current)
            const alerts = chats.filter((t) => unread.has(t.id)).length
            const waiting = chats.some((t) => ongoing(t.id).waiting)
            const info = [
              chats.length + ' ' + (chats.length === 1 ? 'chat' : 'chats'),
              alerts && alerts + ' unread',
              waiting && 'Paused tasks',
              active && 'Current chat',
            ]
              .filter(Boolean)
              .join(' · ')
            return (
              <div className="rs-block" key={s.id} role="group" aria-label={s.name}>
                <div className="rs-head">
                  <button
                    id={'roster-section-' + s.id}
                    className="rs-toggle"
                    aria-expanded={!s.collapsed}
                    aria-label={(s.collapsed ? 'Expand ' : 'Collapse ') + s.name}
                    title={s.name + ' · ' + info}
                    aria-description={info}
                    data-selected={(s.collapsed && active) || undefined}
                    onClick={async () =>
                      warn(
                        await update((rows) =>
                          rows.map((item) =>
                            item.id === s.id ? { ...item, collapsed: !item.collapsed } : item,
                          ),
                        ),
                      )
                    }
                  >
                    <ChevronRight className="rs-chevron" size={14} />
                    <span dir="auto">{expanded ? s.name : initials(s.name)}</span>
                    {s.collapsed && !!alerts && <i className="dot" />}
                    {s.collapsed && waiting && <Pause className="rs-wait" size={12} />}
                    {expanded && <small>{chats.length}</small>}
                  </button>
                  {expanded && (
                    <button
                      className="icon"
                      aria-label={'Edit section ' + s.name}
                      title="Edit section"
                      onClick={() => open({ mode: 'edit', section: s })}
                    >
                      <MoreHorizontal size={16} />
                    </button>
                  )}
                </div>
                {!s.collapsed && chats.map(row)}
              </div>
            )
          })}
          {!!rest.length && (
            <div className="rs-block" role="group" aria-label="Other chats">
              {expanded ? <div className="rs-label">Other chats</div> : <div className="rail-sep" />}
              {rest.map(row)}
            </div>
          )}
        </>
      ) : (
        <>
          {list.map(row)}
          <button
            className="rs-manage"
            aria-label="New section"
            title="New section"
            onClick={() => open({ mode: 'edit' })}
          >
            <FolderPlus size={16} />
            {expanded && <span>New section</span>}
          </button>
        </>
      )}
      {warning && (
        <p role="alert" className="rs-warning">
          {warning}
        </p>
      )}
      {!!hidden.length && (
        <div className="rs-hidden" role="group" aria-label="Hidden Bots">
          <div className="rs-head">
            <button
              id="roster-hidden"
              className="rs-toggle"
              aria-expanded={showHidden}
              aria-label={(showHidden ? 'Collapse' : 'Expand') + ' Hidden Bots'}
              aria-description={hiddenDescription}
              title={'Hidden Bots · ' + hiddenDescription}
              data-selected={(!showHidden && hiddenCurrent) || undefined}
              onClick={() => disclose(!showHidden)}
            >
              <ChevronRight className="rs-chevron" size={14} />
              <EyeOff size={16} />
              {expanded && <span>Hidden Bots</span>}
              {!showHidden && !!hiddenUnread && <i className="dot" />}
              {!showHidden && hiddenPaused && <Pause size={12} className="rs-wait" />}
              {expanded && <small>{hidden.length}</small>}
            </button>
            <button
              className="icon"
              onClick={() => {
                disclose(false)
                openHidden()
              }}
              title="Manage hidden chats"
              aria-label="Hidden chats"
            >
              <MoreHorizontal size={16} />
            </button>
          </div>
          {showHidden && hidden.map(row)}
        </div>
      )}
      {!!copied && (
        <div role="status" className="rs-copied">
          Conversation ID copied
        </div>
      )}
      {copyFallback && (
        <Panel
          title="Conversation ID"
          description="Select and copy the ID below."
          close={() => setCopyFallback('')}
        >
          <input
            aria-label="Conversation ID"
            className="rp-input"
            readOnly
            value={copyFallback}
            onFocus={(e) => e.currentTarget.select()}
            onClick={(e) => e.currentTarget.select()}
          />
        </Panel>
      )}
      {dialog && (
        <SectionsDialog
          key={dialog.mode}
          state={state}
          dialog={dialog}
          open={open}
          close={() => open(undefined)}
          sections={sections}
          update={update}
          placement={placement}
        />
      )}
      <Tooltip.Root handle={peek} disabled={expanded} disableHoverablePopup>
        {({ payload: t }) =>
          t &&
          !expanded && (
            <Tooltip.Portal>
              <Tooltip.Positioner side="right" sideOffset={8} collisionPadding={6} className="rail-peek-pos">
                <Tooltip.Popup role="tooltip" className="rail-peek">
                  <div>
                    <Portrait thread={t} bots={state.bots} size={15} />
                    <strong dir="auto">{t.title}</strong>
                  </div>
                  <Preview message={last.get(t.id)} thread={t} bots={state.bots} running={false} status="" />
                </Tooltip.Popup>
              </Tooltip.Positioner>
            </Tooltip.Portal>
          )
        }
      </Tooltip.Root>
      <Menu.Root
        handle={menu}
        modal={false}
        onOpenChangeComplete={(open) => {
          if (open && keyboardMenu.current)
            chatMenu.current?.querySelector<HTMLElement>('[role="menuitem"]')?.focus()
        }}
        onOpenChange={(open) => {
          if (open) peek.close()
        }}
      >
        {({ payload: t }) =>
          t && (
            <Menu.Portal>
              <Menu.Positioner side="bottom" sideOffset={5} collisionPadding={10} className="menu-pos">
                <Menu.Popup
                  ref={chatMenu}
                  className="menu rs-chat-menu"
                  finalFocus={() => {
                    const target = returnTo.current
                    returnTo.current = ''
                    if (document.querySelector('[role="dialog"]')) return false
                    return target ? (document.getElementById(target) ?? restore(t.id) ?? true) : true
                  }}
                >
                  {placement[t.id] === 'hidden' && (
                    <Menu.Item onClick={() => reveal(t.id)}>
                      <Eye /> Unhide
                    </Menu.Item>
                  )}
                  <Menu.Item
                    onClick={() => {
                      returnTo.current = 'roster-chat-' + t.id
                      if (placement[t.id] === 'hidden' && hidden.length === 1) disclose(false)
                      change(t.id, placement[t.id] === 'pinned' ? undefined : 'pinned')
                    }}
                  >
                    {placement[t.id] === 'pinned' ? (
                      <>
                        <PinOff />
                        Unpin chat
                      </>
                    ) : (
                      <>
                        <Pin />
                        {placement[t.id] === 'hidden' ? 'Unhide and pin' : 'Pin chat'}
                      </>
                    )}
                  </Menu.Item>
                  {placement[t.id] !== 'hidden' && (
                    <>
                      {!!sections.length && (
                        <Menu.Item onClick={() => open({ mode: 'move', thread: t })}>
                          <FolderInput /> Move to section
                        </Menu.Item>
                      )}
                      <Menu.Item onClick={() => open({ mode: 'edit', thread: t })}>
                        <FolderPlus /> Move to new section
                      </Menu.Item>
                    </>
                  )}
                  <Menu.Separator />
                  <Menu.Item disabled={unread.has(t.id)} onClick={() => markThreadUnread(t.id)}>
                    <Mail /> Mark as unread
                  </Menu.Item>
                  <Menu.Item onClick={() => copy(t.id)}>
                    <Copy /> Copy conversation ID
                  </Menu.Item>
                  {!t.group && (
                    <Menu.Item onClick={() => editBot(t.botIds[0])}>
                      <Pencil /> Rename
                    </Menu.Item>
                  )}
                  {placement[t.id] !== 'hidden' && (
                    <Menu.Item
                      onClick={() => {
                        returnTo.current = 'roster-hidden'
                        change(t.id, 'hidden')
                        if (t.id === current) select('')
                      }}
                    >
                      <EyeOff /> Hide from sidebar
                    </Menu.Item>
                  )}
                  <Menu.Separator />
                  <div className="menu-note roster-note">Hiding is local. Work and alerts continue.</div>
                  {!t.group && (
                    <Menu.Item
                      className="rs-delete-bot"
                      onClick={() => deleteBot({ id: t.botIds[0], name: t.title })}
                    >
                      <Trash2 /> Delete bot
                    </Menu.Item>
                  )}
                </Menu.Popup>
              </Menu.Positioner>
            </Menu.Portal>
          )
        }
      </Menu.Root>
    </nav>
  )
}

export function HiddenChats({
  state,
  roster,
  unread,
  close,
  select,
}: {
  state: Snapshot
  roster: Roster
  unread?: ReadonlySet<string>
  close: () => void
  select: (id: string) => void
}) {
  const ongoing = useOngoing(state)
  return (
    <Panel title="Hidden chats" description="Hidden on this device. Work and alerts continue." close={close}>
      {roster.hidden.map((t) => {
        const active = ongoing(t.id)
        const detail = [active.description, unread?.has(t.id) && 'Unread'].filter(Boolean).join(' · ')
        return (
          <div key={t.id} className="hidden-row">
            <button
              className="new-choice"
              aria-description={detail || undefined}
              title={detail || undefined}
              onClick={() => {
                clearThreadUnread(t.id)
                select(t.id)
              }}
            >
              <span className="portrait">
                <Portrait thread={t} bots={state.bots} size={32} />
                {active.running && <i aria-hidden="true" className="busy-ring" />}
                {!active.running && !!active.queued && <Clock3 size={16} className="queued" aria-hidden />}
                {!active.running && !active.queued && active.waiting && (
                  <Pause size={16} className="paused" />
                )}
                {unread?.has(t.id) && <i className="dot" aria-hidden="true" />}
              </span>
              <b>{t.title}</b>
            </button>
            <button
              className="pill"
              aria-label={'Unhide ' + t.title}
              onClick={() => {
                roster.change(t.id)
                if (roster.hidden.length === 1) close()
              }}
            >
              <Eye size={15} />
              Unhide
            </button>
          </div>
        )
      })}
      {!roster.hidden.length && <p>All chats are visible.</p>}
    </Panel>
  )
}
