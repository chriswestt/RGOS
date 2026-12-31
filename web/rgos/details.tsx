import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react'
import {
  Activity,
  ArrowUpRight,
  AudioLines,
  CalendarDays,
  Check,
  ChevronDown,
  ChevronRight,
  CircleAlert,
  CircleStop,
  Clock3,
  FilePenLine,
  FileText,
  Files,
  Image as ImageIcon,
  Monitor,
  Pause,
  Pencil,
  Repeat2,
  Users,
  Video,
  X,
} from 'lucide-react'
import {
  names,
  type Action,
  type Attachment,
  type Bot,
  type Message,
  type Routine,
  type Run,
  type Snapshot,
  type Thread,
} from './client'
import { Avatar, Portrait, ProviderLogo } from './marks'
import { taskIndex, taskLabels } from './task-index'
import { isPage, pageTitle } from './page-model'
import { MemberNotifications } from './details-alerts'
import { BotVoice } from './bot-voice'
import type { VoiceSample } from './read-aloud'
import './details.css'

type Props = {
  sample: VoiceSample
  action: Action
  state: Snapshot
  thread: Thread
  close: () => void
  edit: (bot: Bot, avatar?: boolean) => void
  editGroup: () => void
  initialTab?: 'Overview' | 'Members'
  select: (threadId: string) => void
  activity: (runId: string) => void
  routines: (id?: string) => void
  files?: (attachmentId?: string) => void
  canvas?: (messageId: string) => void
  openPage: (messageId: string) => void
  pageSessions: ReadonlyMap<string, unknown>
  canvases: Map<string, { name: string; text: string }>
  botComputer?: () => void
  computer?: () => void
}
type Tab = 'Overview' | 'Activity' | 'Library' | 'Members'
type Item = { run: Run; label: string }
const wide = '(min-width: 1180px)'
const widthKey = 'rgos.details.width'
const clamp = (width: number) => Math.min(480, Math.max(312, Math.round(width)))
function initialWidth() {
  try {
    const saved = Number(localStorage.getItem(widthKey))
    if (Number.isFinite(saved) && saved > 0) return clamp(saved)
  } catch {
    /* Browser storage can be unavailable. */
  }
  return 356
}
const stamp = new Intl.DateTimeFormat(undefined, {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
})
const words = {
  error: 'Incomplete',
  working: 'Working',
  done: 'Complete',
  paused: 'Paused',
  stopped: 'Stopped',
}
const symbols = {
  error: CircleAlert,
  working: Activity,
  done: Check,
  paused: Pause,
  stopped: CircleStop,
}
const dialogSelector = 'dialog[open], [role="dialog"], [role="alertdialog"]'
const summarize = (text: string) => text.trim().slice(0, 180).replace(/\s+/g, ' ')

function collect(state: Snapshot, thread: Thread) {
  // Active delegated steps use the same local markers and anonymized labels
  // as Current tasks. Never put the originating chat's request in this list.
  const group = taskIndex(state.runs, state.messages).get(thread.id)
  const active = [...(group?.paused ?? []), ...(group?.working ?? [])]
  const labels = taskLabels(active, thread.id, state.threads)
  const current: Item[] = active.map(({ run }) => {
    const { text, number } = labels.get(run.id)!
    return { run, label: text + (number ? ' · #' + number : '') }
  })
  const requests = new Map<string, Message>()
  const documents: Message[] = []
  const files = new Map<string, Attachment>()
  for (const message of state.messages) {
    if (message.threadId !== thread.id) continue
    if (!message.botId && message.text && !requests.has(message.runId)) requests.set(message.runId, message)
    if (message.status === 'done' && message.text.trim()) documents.push(message)
    for (const file of message.attachments ?? []) files.set(file.id, file)
  }
  const past: Item[] = []
  for (const run of state.runs) {
    if (run.importedNote || run.threadId !== thread.id || run.status === 'working' || run.status === 'paused')
      continue
    const message = requests.get(run.id)
    if (message) past.push({ run, label: summarize(message.text) })
  }
  past.reverse().sort((a, b) => b.run.createdAt - a.run.createdAt)
  return {
    current,
    past,
    requests,
    documents: documents.reverse(),
    files: [...files.values()].reverse(),
  }
}

function Row({
  icon,
  title,
  note,
  click,
  label,
  status,
}: {
  icon: ReactNode
  title: string
  note?: string
  click?: () => void
  label?: string
  status?: Run['status']
}) {
  return (
    <button
      type="button"
      className="dt-row"
      onClick={click}
      disabled={!click}
      aria-label={label ?? title}
      aria-description={note}
      title={title}
    >
      <span className="dt-symbol" data-status={status}>
        {icon}
      </span>
      <span className="dt-caption">
        <strong dir="auto">{title}</strong>
        {note && <small dir="auto">{note}</small>}
      </span>
      <ChevronRight size={15} aria-hidden="true" />
    </button>
  )
}

function Section({ title, more, children }: { title: string; more?: ReactNode; children: ReactNode }) {
  return (
    <section className="dt-section" aria-label={title}>
      <div className="dt-heading">
        <h3>{title}</h3>
        {more}
      </div>
      {children}
    </section>
  )
}

function fileIcon(type: string) {
  return type.startsWith('image/')
    ? ImageIcon
    : type.startsWith('audio/')
      ? AudioLines
      : type.startsWith('video/')
        ? Video
        : FileText
}

export default function Details({
  sample,
  action,
  state,
  thread,
  close,
  edit,
  editGroup,
  initialTab,
  select,
  activity,
  routines,
  files,
  canvas,
  openPage,
  pageSessions,
  canvases,
  computer,
  botComputer,
}: Props) {
  const [desktop, setDesktop] = useState(() => matchMedia(wide).matches)
  const [width, resize] = useState(initialWidth)
  const [maximum, setMaximum] = useState(480)
  const visibleWidth = Math.min(width, maximum)
  const [tab, choose] = useState<Tab>(initialTab ?? 'Overview')
  const [limit, show] = useState(12)
  const [fileLimit, showFiles] = useState(4)
  const dismiss = useRef<HTMLButtonElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const tabs = useRef<HTMLDivElement>(null)
  const drag = useRef<{ pointer: number; start: number; width: number } | undefined>(undefined)
  const {
    current,
    past,
    requests,
    documents,
    files: attachments,
  } = useMemo(() => collect(state, thread), [state, thread])
  const members = thread.botIds.flatMap((id) => state.bots.find((bot) => bot.id === id) ?? [])
  const bot = !thread.group ? members[0] : undefined
  const schedules = (state.routines ?? [])
    .filter((item) => item.threadId === thread.id)
    .sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity))
  const pageNames: Tab[] = thread.group
    ? ['Overview', 'Activity', 'Library', 'Members']
    : ['Overview', 'Activity', 'Library']
  const title = thread.group ? 'Group details' : 'Bot details'
  function exit() {
    close()
    queueMicrotask(() => {
      if (!document.querySelector(dialogSelector))
        document.getElementById('details-toggle')?.focus({ preventScroll: true })
    })
  }
  useEffect(() => {
    const query = matchMedia(wide)
    const change = () => setDesktop(query.matches)
    query.addEventListener('change', change)
    change()
    return () => query.removeEventListener('change', change)
  }, [])
  useLayoutEffect(() => {
    const el = dialog.current
    if (el) {
      // Never cover an editor if the window is narrowed behind it.
      if (document.querySelector(dialogSelector)) return
      el.showModal()
    }
    dismiss.current?.focus({ preventScroll: true })
    return () => el?.close()
  }, [desktop])
  useLayoutEffect(() => {
    if (!desktop) return
    const workspace = dismiss.current?.closest<HTMLElement>('.workspace')
    const rail = workspace?.querySelector<HTMLElement>('.roster')
    if (!workspace || !rail) return
    const measure = () => setMaximum(clamp(workspace.clientWidth - rail.offsetWidth - 580))
    const observer = new ResizeObserver(measure)
    measure()
    observer.observe(workspace)
    observer.observe(rail)
    return () => observer.disconnect()
  }, [desktop])
  useEffect(() => {
    if (!desktop) {
      if (dialog.current && !dialog.current.open) close()
      return
    }
    const escape = (event: globalThis.KeyboardEvent) => {
      if (
        event.key === 'Escape' &&
        !event.defaultPrevented &&
        !event.isComposing &&
        !document.querySelector(dialogSelector + ', [role="menu"], [role="listbox"]')
      ) {
        event.preventDefault()
        exit()
      }
    }
    window.addEventListener('keydown', escape)
    return () => window.removeEventListener('keydown', escape)
  })
  useLayoutEffect(() => {
    if (body.current) body.current.scrollTop = 0
  }, [tab])
  function launch(fn: () => void) {
    if (!desktop) {
      dialog.current?.close()
      document.getElementById('details-toggle')?.focus({ preventScroll: true })
      close()
    }
    fn()
  }
  function switchTo(key: Tab, focus = false) {
    choose(key)
    show(12)
    showFiles(4)
    if (focus)
      tabs.current?.querySelectorAll<HTMLButtonElement>('button').item(pageNames.indexOf(key))?.focus()
  }
  function navigate(e: KeyboardEvent) {
    const count = pageNames.length
    const index = pageNames.indexOf(tab)
    const next =
      e.key === 'Home'
        ? 0
        : e.key === 'End'
          ? count - 1
          : e.key === 'ArrowLeft'
            ? (index + count - 1) % count
            : e.key === 'ArrowRight'
              ? (index + 1) % count
              : -1
    if (next < 0) return
    e.preventDefault()
    switchTo(pageNames[next], true)
  }
  function remember(px: number) {
    resize(clamp(px))
    try {
      localStorage.setItem(widthKey, String(clamp(px)))
    } catch {
      /* Keep this width until closed. */
    }
  }
  function task({ run, label }: Item) {
    const Icon = run.queued ? Clock3 : symbols[run.status]
    const status = run.queued ? 'Queued' : words[run.status]
    return (
      <Row
        key={run.id}
        title={label}
        label={'Task activity for ' + label}
        note={status + ' · ' + stamp.format(run.createdAt)}
        icon={<Icon size={17} />}
        status={run.status}
        click={() => launch(() => activity(run.id))}
      />
    )
  }
  function scheduled(item: Routine) {
    const note = item.ended
      ? 'Ended'
      : item.paused
        ? 'Paused'
        : item.webhook
          ? item.webhook.configured
            ? 'Webhook · ' + item.webhook.event
            : 'Webhook · Needs key'
          : item.nextAt
            ? 'Next · ' + stamp.format(item.nextAt)
            : 'No next run'
    return (
      <Row
        key={item.id}
        title={item.title}
        note={note}
        icon={item.frequency === 'once' ? <CalendarDays size={17} /> : <Repeat2 size={17} />}
        click={() => launch(() => routines(item.id))}
      />
    )
  }
  function documentRow(message: Message) {
    const draft = canvases.get(thread.id + '.' + message.id)
    const author = message.botId ? (members.find((item) => item.id === message.botId)?.name ?? 'Bot') : 'You'
    const name = draft?.name || summarize(message.text).replace(/^#+\s+/, '') || 'Untitled'
    return (
      <Row
        key={message.id}
        icon={<FilePenLine size={17} />}
        title={name}
        label={'Open in canvas · ' + name}
        note={(draft ? 'Draft in this tab' : author) + ' · ' + stamp.format(message.createdAt)}
        click={canvas && (() => launch(() => canvas(message.id)))}
      />
    )
  }
  const pages = documents.filter(
    (m) => isPage(m, requests.get(m.runId)) || pageSessions.has(thread.id + '.' + m.id),
  )
  const draftDocs = documents.filter((m) => canvases.has(thread.id + '.' + m.id))
  const textDocs = documents.filter((m) => !canvases.has(thread.id + '.' + m.id))
  const content = (
    <>
      <div className="dt-bar">
        <h2>{title}</h2>
        <button className="icon" aria-label="Close" title="Close details" ref={dismiss} onClick={exit}>
          <X size={19} />
        </button>
      </div>
      <div className="dt-profile">
        {bot ? (
          <button
            className="dt-avatar"
            aria-label="Edit bot avatar"
            onClick={() => launch(() => edit(bot, true))}
          >
            <Avatar bot={bot} size={54} />
            <i>
              <Pencil size={11} />
            </i>
          </button>
        ) : (
          <button className="dt-avatar" aria-label="Edit group avatar" onClick={() => launch(editGroup)}>
            <Portrait thread={thread} bots={members} size={54} />
            <i>
              <Pencil size={11} />
            </i>
          </button>
        )}
        <div>
          <h3 dir="auto" title={thread.title}>
            {thread.title}
          </h3>
          {thread.group ? <p>{members.length} bots</p> : bot?.roleTitle && <p dir="auto">{bot.roleTitle}</p>}
          {thread.group && (
            <button className="dt-link" onClick={() => launch(editGroup)}>
              Edit group profile
            </button>
          )}
          {bot && (
            <button className="dt-link" onClick={() => launch(() => edit(bot))}>
              Edit profile
            </button>
          )}
        </div>
      </div>
      <div role="tablist" aria-label={title} className="dt-tabs" ref={tabs} onKeyDown={navigate}>
        {pageNames.map((name) => (
          <button
            key={name}
            role="tab"
            id={'dt-' + name}
            aria-controls="dt-view"
            aria-selected={tab === name}
            tabIndex={name === tab ? 0 : -1}
            onClick={() => switchTo(name)}
          >
            {name}
          </button>
        ))}
      </div>
      <div
        ref={body}
        className="dt-view"
        id="dt-view"
        role="tabpanel"
        aria-labelledby={'dt-' + tab}
        tabIndex={0}
      >
        {tab === 'Overview' && (
          <>
            {bot && (
              <section className="dt-profile-details">
                {bot.instructions && (
                  <details key={bot.instructions}>
                    <summary>
                      Instructions <ChevronDown size={14} />
                    </summary>
                    <p dir="auto">{bot.instructions}</p>
                  </details>
                )}
                <div className="dt-models" aria-label="Model order">
                  {bot.order.map((id, index) => (
                    <span key={id}>
                      <ProviderLogo id={id} size={14} />
                      {names[id]}
                      {index < bot.order.length - 1 && <ChevronRight size={12} aria-hidden="true" />}
                    </span>
                  ))}
                </div>
              </section>
            )}
            {!!current.length && (
              <Section
                title="Current tasks"
                more={
                  current.length > 3 && (
                    <button className="dt-link" onClick={() => switchTo('Activity', true)}>
                      View all
                    </button>
                  )
                }
              >
                {current.slice(0, 3).map(task)}
              </Section>
            )}
            {bot && <BotVoice bot={bot.id} sample={sample} />}
            {bot && (
              <Section
                title="Routines"
                more={
                  <button className="dt-link" onClick={() => launch(() => routines())}>
                    {schedules.length ? 'Manage' : 'Set up'}
                    <ArrowUpRight size={13} />
                  </button>
                }
              >
                {schedules.length ? (
                  schedules.slice(0, 3).map(scheduled)
                ) : (
                  <p className="dt-empty">No scheduled work in this chat.</p>
                )}
              </Section>
            )}
            {thread.group && (
              <Row
                icon={<Users size={17} />}
                title="Members"
                note={members.map((item) => item.name).join(', ')}
                click={() => switchTo('Members', true)}
              />
            )}
            <Section
              title="Recent activity"
              more={
                past.length > 3 && (
                  <button className="dt-link" onClick={() => switchTo('Activity', true)}>
                    View all
                  </button>
                )
              }
            >
              {past.length ? (
                past.slice(0, 3).map(task)
              ) : (
                <p className="dt-empty">Finished tasks will appear here.</p>
              )}
            </Section>
            {bot && computer && (
              <Section title="Connections">
                {botComputer && (
                  <Row
                    icon={<Monitor size={17} />}
                    title="Bot computer"
                    note="Shared RGOS server"
                    click={() => launch(botComputer)}
                  />
                )}
                <Row
                  icon={<Monitor size={17} />}
                  title="Shared computer"
                  note="View server status"
                  click={() => launch(computer)}
                />
              </Section>
            )}
          </>
        )}
        {tab === 'Activity' && (
          <>
            {!!current.length && <Section title="Current tasks">{current.map(task)}</Section>}
            <Section title="Recent activity">
              {past.slice(0, limit).map(task)}
              {!past.length && <p className="dt-empty">Finished tasks will appear here.</p>}
              {limit < past.length && (
                <button className="dt-more" onClick={() => show(limit + 12)}>
                  Show older tasks
                </button>
              )}
            </Section>
          </>
        )}
        {tab === 'Library' && (
          <>
            <Section
              title="Chat files"
              more={
                <button disabled={!files} className="dt-link" onClick={() => files && launch(() => files())}>
                  Open files
                  <ArrowUpRight size={13} />
                </button>
              }
            >
              {!attachments.length && (
                <p className="dt-empty">
                  <Files size={17} />
                  No files in this chat.
                </p>
              )}
              {attachments.slice(0, fileLimit).map((file) => {
                const Icon = fileIcon(file.type)
                return (
                  <Row
                    key={file.id}
                    title={file.name}
                    note={
                      file.size >= 1048576
                        ? (file.size / 1048576).toFixed(1) + ' MB'
                        : Math.ceil(file.size / 1024) + ' KB'
                    }
                    icon={<Icon size={17} />}
                    click={files && (() => launch(() => files(file.id)))}
                  />
                )
              })}
              {fileLimit < attachments.length && (
                <button className="dt-more" onClick={() => showFiles(fileLimit + 8)}>
                  Show more files
                </button>
              )}
            </Section>
            {pages.length > 0 && (
              <Section title="Pages">
                {pages.slice(0, limit).map((message) => (
                  <Row
                    key={message.id}
                    icon={<FileText size={17} />}
                    title={pageTitle(message.text)}
                    label={'Open page · ' + pageTitle(message.text)}
                    note={stamp.format(message.createdAt)}
                    click={() => launch(() => openPage(message.id))}
                  />
                ))}
                {limit < pages.length && (
                  <button className="dt-more" onClick={() => show(limit + 12)}>
                    Show older pages
                  </button>
                )}
              </Section>
            )}
            {!!draftDocs.length && <Section title="Canvas drafts">{draftDocs.map(documentRow)}</Section>}
            <Section title="Open in canvas">
              <p className="dt-empty">
                {textDocs.length
                  ? 'Choose a message to edit a separate copy.'
                  : 'Finished messages will appear here.'}
              </p>
              {textDocs.slice(0, limit).map(documentRow)}
              {limit < textDocs.length && (
                <button className="dt-more" onClick={() => show(limit + 12)}>
                  Show older messages
                </button>
              )}
            </Section>
          </>
        )}
        {tab === 'Members' && (
          <MemberNotifications
            thread={thread}
            members={members}
            action={action}
            memberRow={(member) => {
              const direct = state.threads.find((t) => !t.group && t.botIds.includes(member.id))
              return (
                <Row
                  key={member.id}
                  title={member.name}
                  label={'Open chat with ' + member.name}
                  icon={<Avatar bot={member} size={33} />}
                  note={member.roleTitle || 'Direct chat'}
                  click={direct && (() => launch(() => select(direct.id)))}
                />
              )
            }}
          />
        )}
      </div>
    </>
  )
  if (!desktop)
    return (
      <dialog
        className="dt-dialog"
        ref={dialog}
        aria-label={title}
        id="chat-details"
        onCancel={(event) => {
          event.preventDefault()
          exit()
        }}
        onClick={(event) => {
          if (event.target === event.currentTarget) exit()
        }}
        onKeyDown={(event) => {
          const key = event.nativeEvent
          if (
            (key.metaKey || key.ctrlKey) &&
            ((key.altKey && key.code === 'KeyB') || (key.metaKey && key.shiftKey && key.code === 'KeyI'))
          ) {
            event.preventDefault()
            exit()
          }
        }}
      >
        <div className="dt-inner">{content}</div>
      </dialog>
    )
  return (
    <aside id="chat-details" className="details-pane" aria-label={title} style={{ width: visibleWidth }}>
      <div
        className="dt-resize"
        role="separator"
        tabIndex={0}
        aria-orientation="vertical"
        aria-label="Details width"
        aria-valuemin={312}
        aria-valuemax={maximum}
        aria-valuenow={visibleWidth}
        onDoubleClick={() => remember(356)}
        onKeyDown={(event) => {
          const next =
            event.key === 'ArrowLeft'
              ? visibleWidth + 16
              : event.key === 'ArrowRight'
                ? visibleWidth - 16
                : event.key === 'Home'
                  ? 312
                  : event.key === 'End'
                    ? maximum
                    : 0
          if (!next) return
          event.preventDefault()
          remember(Math.min(maximum, next))
        }}
        onPointerDown={(event) => {
          if (event.button !== 0 || !event.isPrimary) return
          event.preventDefault()
          event.currentTarget.setPointerCapture(event.pointerId)
          drag.current = {
            pointer: event.pointerId,
            start: event.clientX,
            width: event.currentTarget.parentElement!.offsetWidth,
          }
        }}
        onPointerMove={(event) => {
          if (
            drag.current?.pointer === event.pointerId &&
            event.currentTarget.hasPointerCapture(event.pointerId)
          )
            resize(Math.min(maximum, clamp(drag.current.width + drag.current.start - event.clientX)))
        }}
        onPointerUp={(event) => {
          const current = drag.current
          if (!current || current.pointer !== event.pointerId) return
          // The last pointermove may be coalesced or still awaiting a render.
          // Persist the actual release position before capture is lost.
          drag.current = undefined
          remember(Math.min(maximum, current.width + current.start - event.clientX))
        }}
        onLostPointerCapture={(event) => {
          const current = drag.current
          if (!current || current.pointer !== event.pointerId) return
          drag.current = undefined
          resize(current.width)
        }}
      />
      {content}
    </aside>
  )
}
