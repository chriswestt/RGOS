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
  ArrowUpRight,
  AudioLines,
  CalendarDays,
  ChevronRight,
  FilePenLine,
  FileText,
  Files,
  Image as ImageIcon,
  Monitor,
  Pencil,
  Repeat2,
  Search,
  Users,
  Video,
  X,
} from 'lucide-react'
import {
  type Action,
  type Attachment,
  type Bot,
  type Message,
  type Routine,
  type Snapshot,
  type Thread,
} from './client'
import { Avatar, Portrait } from './marks'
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
  routines: (id?: string) => void
  files?: (attachmentId?: string) => void
  canvas?: (messageId: string) => void
  openPage: (messageId: string) => void
  pageSessions: ReadonlyMap<string, unknown>
  canvases: Map<string, { name: string; text: string }>
  botComputer?: () => void
}
type Tab = 'Overview' | 'Library' | 'Members'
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
  return 316
}
const dialogSelector = 'dialog[open], [role="dialog"], [role="alertdialog"]'
const summarize = (text: string) => text.trim().slice(0, 180).replace(/\s+/g, ' ')

function collect(state: Snapshot, thread: Thread) {
  const requests = new Map<string, Message>()
  const documents: Message[] = []
  const files = new Map<string, Attachment>()
  for (const message of state.messages) {
    if (message.threadId !== thread.id) continue
    if (!message.botId && message.text && !requests.has(message.runId)) requests.set(message.runId, message)
    if (message.status === 'done' && message.text.trim()) documents.push(message)
    for (const file of message.attachments ?? []) files.set(file.id, file)
  }
  return {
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
}: {
  icon: ReactNode
  title: string
  note?: string
  click?: () => void
  label?: string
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
      <span className="dt-symbol">{icon}</span>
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

function LibraryImage({ file }: { file: Attachment }) {
  const [failed, fail] = useState(false)
  if (failed) return <ImageIcon size={17} />
  return (
    <img
      className="dt-thumbnail"
      src={'/api/attachments/' + file.id}
      loading="lazy"
      decoding="async"
      fetchPriority="low"
      alt=""
      onError={() => fail(true)}
    />
  )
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
  routines,
  files,
  canvas,
  openPage,
  pageSessions,
  canvases,
  botComputer,
}: Props) {
  const [desktop, setDesktop] = useState(() => matchMedia(wide).matches)
  const [width, resize] = useState(initialWidth)
  const [maximum, setMaximum] = useState(480)
  const visibleWidth = Math.min(width, maximum)
  const [fullAbout, expandAbout] = useState(false)
  const [tab, choose] = useState<Tab>(initialTab ?? 'Overview')
  const [limit, show] = useState(12)
  const [query, search] = useState('')
  const [fileLimit, showFiles] = useState(12)
  const dismiss = useRef<HTMLButtonElement>(null)
  const dialog = useRef<HTMLDialogElement>(null)
  const body = useRef<HTMLDivElement>(null)
  const tabs = useRef<HTMLDivElement>(null)
  const drag = useRef<{ pointer: number; start: number; width: number } | undefined>(undefined)
  const { requests, documents, files: attachments } = useMemo(() => collect(state, thread), [state, thread])
  const members = thread.botIds.flatMap((id) => state.bots.find((bot) => bot.id === id) ?? [])
  const bot = !thread.group ? members[0] : undefined
  const schedules = (state.routines ?? [])
    .filter((item) => item.threadId === thread.id)
    .sort((a, b) => (a.nextAt ?? Infinity) - (b.nextAt ?? Infinity))
  const pageNames: Tab[] = thread.group ? ['Overview', 'Library', 'Members'] : ['Overview', 'Library']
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
    search('')
    showFiles(12)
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
            ? item.frequency === 'once'
              ? 'Scheduled'
              : item.frequency[0].toUpperCase() + item.frequency.slice(1)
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
        note={draft ? 'Draft in this tab' : author}
        click={canvas && (() => launch(() => canvas(message.id)))}
      />
    )
  }
  const term = query.trim().toLowerCase()
  const results = term ? attachments.filter((file) => file.name.toLowerCase().includes(term)) : attachments
  const matches = (message: Message) =>
    !term ||
    message.text.toLowerCase().includes(term) ||
    canvases
      .get(thread.id + '.' + message.id)
      ?.name.toLowerCase()
      .includes(term)
  const pages = documents.filter(
    (m) => isPage(m, requests.get(m.runId)) || pageSessions.has(thread.id + '.' + m.id),
  )
  const draftDocs = documents.filter((m) => canvases.has(thread.id + '.' + m.id) && matches(m))
  const pagesById = new Set(pages.map((m) => m.id))
  const textDocs = documents.filter(
    (m) => m.botId && !pagesById.has(m.id) && !canvases.has(thread.id + '.' + m.id),
  )
  const foundPages = term ? pages.filter(matches) : pages
  const foundReplies = term ? textDocs.filter(matches) : textDocs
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
            <Avatar bot={bot} size={60} />
            <i>
              <Pencil size={11} />
            </i>
          </button>
        ) : (
          <button className="dt-avatar" aria-label="Edit group avatar" onClick={() => launch(editGroup)}>
            <Portrait thread={thread} bots={members} size={60} />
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
            {name === 'Overview' ? 'About' : name}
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
            {bot?.instructions.trim() && (
              <div className="dt-intro">
                <p className="dt-about" id="dt-summary" data-expanded={fullAbout} dir="auto">
                  {bot.instructions.trim()}
                </p>
                {bot.instructions.trim().length > 140 || bot.instructions.split('\n').length > 4 ? (
                  <button
                    className="dt-more"
                    aria-expanded={fullAbout}
                    aria-controls="dt-summary"
                    onClick={() => expandAbout(!fullAbout)}
                  >
                    {fullAbout ? 'Show less' : 'Show more'}
                  </button>
                ) : null}
              </div>
            )}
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
            {bot && botComputer && (
              <Row
                icon={<Monitor size={17} />}
                title="Computer"
                note="Shared RGOS server"
                click={() => launch(botComputer)}
              />
            )}
            {bot && <BotVoice bot={bot.id} sample={sample} />}
          </>
        )}
        {tab === 'Library' && (
          <>
            <label className="dt-search">
              <Search size={16} />
              <input
                type="search"
                value={query}
                placeholder="Search"
                aria-label="Search library"
                onChange={(e) => {
                  search(e.target.value)
                  showFiles(12)
                  show(12)
                  if (body.current) body.current.scrollTop = 0
                }}
              />
            </label>
            <Section
              title="Chat files"
              more={
                <button disabled={!files} className="dt-link" onClick={() => files && launch(() => files())}>
                  Open files
                  <ArrowUpRight size={13} />
                </button>
              }
            >
              {!results.length && (
                <p className="dt-empty">
                  <Files size={17} />
                  {term ? 'No matching files.' : 'No files in this chat.'}
                </p>
              )}
              {results.slice(0, fileLimit).map((file) => {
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
                    icon={
                      /^image\/(png|jpeg|webp)$/.test(file.type) && file.size <= 2 * 1024 ** 2 ? (
                        <LibraryImage file={file} />
                      ) : (
                        <Icon size={17} />
                      )
                    }
                    click={files && (() => launch(() => files(file.id)))}
                  />
                )
              })}
              {fileLimit < results.length && (
                <button className="dt-more" onClick={() => showFiles(fileLimit + 12)}>
                  Show more files
                </button>
              )}
            </Section>
            {foundPages.length > 0 && (
              <Section title="Pages">
                {foundPages.slice(0, limit).map((message) => (
                  <Row
                    key={message.id}
                    icon={<FileText size={17} />}
                    title={pageTitle(message.text)}
                    label={'Open page · ' + pageTitle(message.text)}
                    click={() => launch(() => openPage(message.id))}
                  />
                ))}
                {limit < foundPages.length && (
                  <button className="dt-more" onClick={() => show(limit + 12)}>
                    Show older pages
                  </button>
                )}
              </Section>
            )}
            {!!draftDocs.length && <Section title="Canvas drafts">{draftDocs.map(documentRow)}</Section>}
            <Section title="Bot replies">
              {!foundReplies.length && (
                <p className="dt-empty">{term ? 'No matching replies.' : 'No completed replies yet.'}</p>
              )}
              {foundReplies.slice(0, limit).map(documentRow)}
              {limit < foundReplies.length && (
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
        onDoubleClick={() => remember(316)}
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
