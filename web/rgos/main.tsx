import {
  lazy,
  Suspense,
  useState,
  useEffect,
  useLayoutEffect,
  useRef,
  useMemo,
  useSyncExternalStore,
  type ReactNode,
} from 'react'
import { createRoot } from 'react-dom/client'
import {
  Bell,
  Bot as BotIcon,
  Blocks,
  CalendarClock,
  ChevronRight,
  Layers2,
  Keyboard,
  Monitor,
  Vault,
  PanelLeft,
  Plus,
  Search,
  Settings as Cog,
  Users,
  X,
  RefreshCw,
} from 'lucide-react'
import { onUpdateReady, registerServiceWorker } from '@/pwa/register'
import './styles.css'
import './navigation.css'
import { SidebarEdge, SidebarFooter } from './sidebar'
import { binding, Shortcuts, mod } from './shortcuts'
import {
  names,
  mergeSnapshot,
  PairingRequired,
  coalesce,
  models,
  request,
  failure,
  type Action,
  type Snapshot,
  type Bot,
  type Message,
  type Routine,
} from './client'
import { Avatar, Portrait, Overlay, ProviderLogo } from './marks'
import { UpdatePanel, Panel, GroupEditor, BotEditor, DeleteBotDialog, lazyPanel } from './panels'
import { connectAnswers } from './live-answer'
import { useTheme } from './theme'
import { useTaskAlerts } from './notifications'
import type { Destination } from './connections'
import { SharedVault } from './vault'
import { Chat, chatPath, type MessageFocus } from './chat'
import type { PageSession } from './page-model'
import { useDraftBook, clearOnSignOut } from './draft-book'
import { Outbox } from './outbox'
import { finishesEarly, preview, type Preview } from './optimistic'
import { useTeammateUnread, useUnread } from './unread'
import {
  HiddenChats,
  RosterList,
  useRoster,
  useRosterUnread,
  markThreadUnread,
  clearThreadUnread,
} from './roster'

const Connections = lazyPanel('Connect apps', async () => ({
  default: (await import('./connections')).Connections,
}))
const PairDevice = lazy(() =>
  import('./phone').catch(() => ({
    default: () => (
      <button className="pill" onClick={() => location.reload()}>
        Reload to pair this device
      </button>
    ),
  })),
)
const GroupProfile = lazyPanel('Group profile', () => import('./group-identity'))
const MemoryImport = lazyPanel('Import memory', () => import('./memory-import'))
const Settings = lazyPanel('Settings', () => import('./settings'))
const Routines = lazyPanel('Routines', () => import('./routines'))
const TeamRoutines = lazyPanel('Team routines', () => import('./team-routines'))

type Modal =
  | 'vault'
  | 'new'
  | 'create'
  | 'edit'
  | 'settings'
  | 'memory-import'
  | 'chat-import'
  | 'members'
  | 'group'
  | 'group-profile'
  | 'search'
  | 'find'
  | 'shortcuts'
  | 'connections'
  | 'hidden'
  | 'routines'
  | 'team-routines'
  | 'install'
  | 'update'
function route(): { id: string; focus?: MessageFocus } {
  const id = /^\/n\/([\w-]+)$/.exec(location.pathname)?.[1] ?? ''
  const match = /^#([mp])-([\w-]+)$/.exec(location.hash)
  return { id, focus: id && match ? { id: match[2], page: match[1] === 'p' } : undefined }
}
function Mark() {
  return (
    <span className="app-mark">
      <Layers2 size={20} strokeWidth={2.4} />
      RGOS
    </span>
  )
}
function useMatch(query: string) {
  const [value, set] = useState(() => matchMedia(query).matches)
  useEffect(() => {
    const m = matchMedia(query)
    const changed = () => set(m.matches)
    m.addEventListener('change', changed)
    changed()
    return () => m.removeEventListener('change', changed)
  }, [query])
  return value
}
function read<T>(k: string, defaultValue: T): T {
  try {
    return JSON.parse(localStorage.getItem(k) ?? 'null') ?? defaultValue
  } catch {
    return defaultValue
  }
}
function write(k: string, value: unknown) {
  try {
    localStorage.setItem(k, JSON.stringify(value))
  } catch {
    // Preferences can also live in memory when local storage is unavailable.
  }
}
const pageSize = 30
const hitDate = new Intl.DateTimeFormat([], {
  month: 'short',
  day: 'numeric',
  hour: 'numeric',
  minute: '2-digit',
})
function SearchDialog({
  state,
  threadId,
  initialScope,
  shortcuts,
  newBot,
  newGroup,
  details,
  roster,
  select,
  close,
  settings,
  connect,
  unread,
  create,
  openRoutine,
  teamRoutines,
}: {
  state: Snapshot
  threadId?: string
  initialScope: boolean
  shortcuts: () => void
  newBot: () => void
  newGroup: () => void
  details: () => void
  roster: ReturnType<typeof useRoster>
  select: (id: string, focus?: MessageFocus) => void
  close: () => void
  settings: () => void
  connect: (to?: Destination) => void
  unread: ReadonlySet<string>
  create: () => void
  openRoutine: (routine: Routine) => void
  teamRoutines: () => void
}) {
  const [local, scope] = useState(initialScope)
  const [query, search] = useState('')
  const [index, focus] = useState(0)
  const [limit, setLimit] = useState(pageSize)
  const input = useRef<HTMLInputElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const text = query.trim()
  const matches = (s: string) => s.toLowerCase().includes(text.toLowerCase())
  const hits = useMemo(() => {
    const text = query.trim()
    if (!text) return []
    // Match literal text, including punctuation, without changing source string offsets.
    const pattern = new RegExp(text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'iu')
    const results = []
    for (let i = state.messages.length - 1; i >= 0; i--) {
      const message = state.messages[i]
      if (local && message.threadId !== threadId) continue
      const match = pattern.exec(message.text)
      if (match) {
        results.push({ message, snippet: message.text, offset: match.index, pattern })
      } else {
        const file = message.attachments?.find((f) => pattern.test(f.name))
        if (file) results.push({ message, snippet: file.name, offset: file.name.search(pattern), pattern })
      }
    }
    return results
  }, [state.messages, query, local, threadId])
  const options: {
    key: string
    category: string
    title: string
    detail?: ReactNode
    time?: number
    icon: ReactNode
    action: () => void
    shortcut?: string
  }[] = []
  const visible = roster.list
  const searchable = local ? [] : text ? [...visible, ...roster.hidden] : visible
  searchable.forEach((t, i) => {
    if (!matches(t.title)) return
    const hidden = i >= visible.length
    const slot = roster.visible.slice(0, 9).findIndex((row) => row.id === t.id)
    options.push({
      key: t.id,
      category: hidden ? 'Hidden chats' : 'Bots and chats',
      title: t.title,
      icon: <Portrait bots={state.bots} thread={t} size={32} />,
      action: () => select(t.id),
      shortcut: slot >= 0 ? mod + (slot + 1) : undefined,
    })
  })
  const actions = [
    { key: 'connect', title: 'Connect apps', icon: <Blocks />, action: () => connect() },
    { key: 'pc', title: 'Shared computer', icon: <Monitor />, action: () => connect('computer') },
    { key: 'settings', title: 'Settings', icon: <Cog />, action: settings },
    { key: 'team-routines', title: 'Team routines', icon: <CalendarClock />, action: teamRoutines },
    { key: 'new', title: 'New conversation', icon: <Plus />, action: create },
    { key: 'bot-new', title: 'New bot', icon: <BotIcon />, action: newBot },
    ...(state.bots.length >= 2
      ? [{ key: 'group-new', title: 'New group chat', icon: <Users />, action: newGroup }]
      : []),
    { key: 'shortcuts', title: 'Keyboard shortcuts', icon: <Keyboard />, action: shortcuts },
    ...(threadId
      ? [{ key: 'detail', title: 'View chat details', icon: <PanelLeft />, action: details }]
      : []),
    ...models.map((id) => ({
      key: id,
      title: names[id] + ' subscription',
      icon: <ProviderLogo id={id} />,
      action: () => connect(id),
    })),
  ]
  actions.forEach((o) => {
    if (!local && matches(o.title)) options.push({ ...o, category: 'Actions' })
  })
  if (text && !local) {
    for (const routine of state.routines ?? []) {
      if (!matches(routine.title) && !matches(routine.prompt) && !matches(routine.webhook?.event ?? '') && !/^routines?$/i.test(text)) continue
      const thread = state.threads.find((t) => t.id === routine.threadId)
      if (!thread || thread.group) continue
      options.push({
        key: routine.id,
        category: 'Routines',
        title: routine.title,
        detail:
          thread.title +
          ' · ' +
          (routine.ended
            ? 'Schedule ended'
            : routine.paused
              ? 'Paused'
              : routine.webhook
                ? 'Webhook · ' + routine.webhook.event
                : routine.cron
                  ? 'Cron ' + routine.cron + ' ' + routine.timezone
                  : routine.everyMinutes
                    ? 'Every ' + routine.everyMinutes + ' minutes'
                    : (routine.date ? routine.date + ' ' : '') + routine.time + ' ' + routine.timezone),
        icon: <CalendarClock />,
        action: () => openRoutine(routine),
      })
    }
  }
  const category = 'Messages · ' + hits.length
  for (const { message, snippet, offset, pattern } of hits.slice(0, limit)) {
    const thread = state.threads.find((t) => t.id === message.threadId)
    if (!thread) continue
    const author = message.botId ? state.bots.find((b) => b.id === message.botId)?.name : 'You'
    const from = Math.max(0, offset - 13)
    const end = offset + text.length
    options.push({
      key: message.id,
      category,
      title: thread.title + (author && (thread.group || !message.botId) ? ' · ' + author : ''),
      detail: (
        <>
          {from > 0 && '…'}
          {snippet.slice(from, offset)}
          <mark>{snippet.slice(offset, end)}</mark>
          {snippet.slice(end, end + 90)}
        </>
      ),
      time: message.createdAt,
      icon: <Portrait bots={state.bots} thread={thread} size={32} />,
      action: () => select(thread.id, { id: message.id, pattern }),
    })
  }
  if (hits.length > limit)
    options.push({
      key: 'more',
      category,
      title: 'Show more messages',
      icon: <Plus />,
      action: () => setLimit(limit + pageSize),
    })
  const active = Math.min(index, options.length - 1)
  useEffect(() => {
    input.current?.focus()
  }, [limit])
  useLayoutEffect(() => {
    panel.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [active, text, limit])
  return (
    <Overlay label="Search" variant="finder" close={close}>
      <div className="finder-bar">
        <Search size={18} />
        <input
          ref={input}
          role="combobox"
          aria-expanded="true"
          aria-controls="found"
          aria-activedescendant={options.length ? 'result-' + active : undefined}
          autoComplete="off"
          maxLength={1024}
          aria-label={local ? 'Find in chat' : 'Search chats'}
          value={query}
          onChange={(e) => {
            focus(0)
            setLimit(pageSize)
            search(e.target.value)
          }}
          placeholder={local ? 'Find in chat…' : 'Search chats, messages, actions…'}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'Enter') {
              e.preventDefault()
              options[active]?.action()
            }
            if (options.length && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
              e.preventDefault()
              focus((active + (e.key === 'ArrowUp' ? -1 : 1) + options.length) % options.length)
            }
          }}
        />
        {threadId && (
          <button
            type="button"
            className="rg-search-scope"
            aria-label={local ? 'Search all chats' : 'Find in chat'}
            onClick={() => {
              scope(!local)
              focus(0)
              setLimit(pageSize)
              input.current?.focus()
            }}
          >
            {local ? 'All chats' : 'This chat'}
          </button>
        )}
        <button aria-label="Close search" className="icon" onClick={close}>
          <X size={17} />
        </button>
      </div>
      <div id="found" role="listbox" ref={panel} className="matches">
        {options.map((o, i) => (
          <div key={o.key}>
            {options[i - 1]?.category !== o.category && <div className="caption">{o.category}</div>}
            <button
              className="match"
              id={'result-' + i}
              role="option"
              aria-selected={i === active}
              onMouseMove={() => focus(i)}
              tabIndex={-1}
              onClick={o.action}
            >
              <span className="match-icon">{o.icon}</span>
              <span>
                {o.time !== undefined && <time>{hitDate.format(o.time)}</time>}
                <span>{o.title}</span>
                {o.detail && <small>{o.detail}</small>}
              </span>
              {unread.has(o.key) && <i className="dot" />}
              {o.shortcut && <kbd>{o.shortcut}</kbd>}
            </button>
          </div>
        ))}
        {!options.length && (
          <p className="empty-match" role="option" aria-disabled="true" aria-selected="false">
            {local && !text
              ? 'Search messages and file names in this chat.'
              : 'No results for “' + query + '”'}
          </p>
        )}
      </div>
    </Overlay>
  )
}
function Welcome({
  create,
  connect,
  settings,
}: {
  create: () => void
  connect: () => void
  settings: () => void
}) {
  return (
    <main className="welcome">
      <div className="welcome-top">
        <Mark />
        <button aria-label="Settings" title="Settings" className="icon" onClick={settings}>
          <Cog size={20} />
        </button>
      </div>
      <div className="welcome-marks">
        {(['claude', 'chatgpt', 'gemini', 'grok'] as const).map((id) => (
          <div key={id}>
            <ProviderLogo id={id} size={29} />
          </div>
        ))}
      </div>
      <h1>Create your first bot</h1>
      <p>Pick a name, a role and a preferred model.</p>
      <div className="welcome-actions">
        <button className="pill primary" onClick={create}>
          <Plus size={17} />
          New bot
        </button>
        <button className="pill" onClick={connect}>
          <Blocks size={16} />
          Connect apps
        </button>
      </div>
    </main>
  )
}

function Workspace({ state: known, refresh }: { state: Snapshot; refresh: () => Promise<void> }) {
  // What the owner just did, shown over the server's state until it catches up.
  const [previews, setPreviews] = useState<Preview[]>([])
  const state = useMemo(() => previews.reduce((view, apply) => apply(view), known), [known, previews])
  const [current, setCurrent] = useState(route)
  const [launch] = useState(() => new URLSearchParams(location.search).get('connect'))
  const [modal, show] = useState<Modal | undefined>(launch ? 'connections' : undefined)
  const [detailsFor, setDetailsFor] = useState<{ id: string; tab?: 'Members' }>()
  const [editor, editing] = useState<{ id: string; avatar: boolean }>()
  const [deleting, deleteBot] = useState<Pick<Bot, 'id' | 'name'>>()
  const [routineId, setRoutineId] = useState<string>()
  const [destination, setDestination] = useState<Destination | undefined>(
    launch && [...models, 'computer', 'integrations'].includes(launch) ? (launch as Destination) : undefined,
  )
  useEffect(() => {
    if (launch) history.replaceState({}, '', location.pathname + location.hash)
  }, [launch])
  const [wide, toggle] = useState(() => read('rgos.rail', false))
  const [railWidth, resize] = useState(() => {
    const saved = read('rgos.rail.width', 320)
    return Number.isFinite(saved) ? Math.max(228, Math.min(440, saved)) : 320
  })
  const priorChat = useRef('')
  useEffect(() => {
    if (current.id) priorChat.current = current.id
  }, [current.id])
  useEffect(() => {
    const timer = window.setTimeout(() => write('rgos.rail.width', railWidth), 160)
    return () => window.clearTimeout(timer)
  }, [railWidth])
  useEffect(() => write('rgos.rail', wide), [wide])
  const [pageSessions] = useState(() => new Map<string, PageSession>())
  const [canvases] = useState(() => new Map<string, { name: string; text: string }>())
  const drafts = useDraftBook(state.csrf)
  const [outbox] = useState(() => new Outbox(drafts))
  useLayoutEffect(() => outbox.observe(known.runs, known.messages), [outbox, known])
  const outbound = useSyncExternalStore(outbox.subscribe, outbox.snapshot)
  const unsent = useMemo(
    () => new Set(outbound.filter((row) => row.error && !row.arrived).map((row) => row.thread)),
    [outbound],
  )
  const [update, setUpdate] = useState(false)
  // Leave at least 400px for chat beside the narrowest expanded sidebar.
  const mobile = useMatch('(max-width: 627px)')
  const selected = state.threads.find((t) => t.id === current.id)
  const phoneRail = mobile && !!selected
  const expanded = mobile ? !selected : wide
  const roster = useRoster(state.threads, expanded)
  function changeSidebar(open: boolean) {
    if (mobile) {
      if (open && selected) select('')
      else if (!open && !selected) {
        const resume = roster.list.find((t) => t.id === priorChat.current) ?? roster.visible[0]
        if (resume) select(resume.id)
      }
    } else toggle(open)
  }
  const recentChat = state.threads.find((t) => roster.placement[t.id] !== 'hidden')
  const thread = selected || (!mobile ? recentChat : undefined)
  const agent = state.bots.find((b) => b.id === thread?.botIds[0])
  const editingBot = state.bots.find((b) => b.id === editor?.id)
  useEffect(() => {
    if (modal === 'edit' && !editingBot) show(undefined)
    if (deleting && !state.bots.some((b) => b.id === deleting.id)) deleteBot(undefined)
    if (!selected && current.id && !thread) {
      history.replaceState({}, '', chatPath(''))
      setCurrent({ id: '' })
    }
  }, [current.id, thread, selected, modal, editingBot, deleting, state.bots])
  const last = new Map<string, Message>()
  for (const m of state.messages) {
    if (m.text || m.attachments?.length) last.set(m.threadId, m)
  }
  const results = useUnread(known, thread?.id)
  const fromTeammates = useTeammateUnread(known, thread?.id)
  const automatic = useMemo(() => new Set([...results, ...fromTeammates]), [results, fromTeammates])
  const unread = useRosterUnread(automatic, thread?.id)
  const otherUnread = phoneRail && roster.list.some((t) => t.id !== thread?.id && unread.has(t.id))
  useLayoutEffect(() => {
    if (phoneRail) document.getElementById('roster-chat-' + current.id)?.scrollIntoView({ block: 'nearest' })
  }, [phoneRail, current.id])
  useTheme(agent, thread)
  const [alertLink, deferAlert] = useState<{ id: string; focus?: MessageFocus }>()
  const alertChat = state.threads.find((t) => t.id === alertLink?.id)
  // Pin the default desktop conversation so incoming work cannot switch chats.
  if (!mobile && thread && !selected) setCurrent({ id: thread.id })
  useEffect(() => {
    if (!mobile && thread && route().id !== thread.id) {
      history.replaceState({}, '', chatPath(thread.id))
    }
  }, [mobile, thread])
  // Apply queued taps after pinning so the initial thread cannot erase a message link.
  useTaskAlerts(known, (id, messageId) => {
    const focus = messageId ? { id: messageId } : undefined
    const known = state.threads.some((t) => t.id === id)
    if (!known || (messageId && !state.messages.some((m) => m.threadId === id && m.id === messageId)))
      void refresh()
    // An alert must never close an unsent voice note or open form.
    if (modal || document.querySelector('dialog[open],[role="dialog"],[role="alertdialog"]') || !known) {
      deferAlert({ id, focus })
      return
    }
    select(id, focus)
  })
  useEffect(() => {
    document.title = state.phoneAlerts === undefined && thread?.title ? thread.title + ' · RGOS' : 'RGOS'
    return () => {
      document.title = 'RGOS'
    }
  }, [thread?.title, state.phoneAlerts])
  const navigation = useRef({ index: 0, last: 0 })
  function select(id: string, focus?: MessageFocus, fromRoster = false) {
    if (id) clearThreadUnread(id)
    if (id !== thread?.id) {
      // Keep the docked inspector alongside the new chat. A phone sheet closes on navigation.
      setDetailsFor((open) =>
        fromRoster && open && id && matchMedia('(min-width: 1180px)').matches ? { id } : undefined,
      )
    }
    deferAlert(undefined)
    const path = chatPath(id, focus?.id, focus?.page)
    if (location.pathname + location.hash !== path) {
      const next = navigation.current.index + 1
      navigation.current = { index: next, last: next }
      history.pushState({ step: next }, '', path)
    }
    setCurrent({ id, focus })
    show(undefined)
  }
  function edit(bot?: Bot, avatar = false) {
    editing(bot ? { id: bot.id, avatar } : undefined)
    show(bot ? 'edit' : 'create')
  }
  function connect(to?: Destination) {
    setDestination(to)
    show('connections')
  }
  const close = () => show(undefined)
  const create = () => show(state.bots.length ? 'new' : 'create')
  const settings = () => show('settings')
  function openRoutine(routine?: Routine) {
    if (routine) select(routine.threadId)
    setRoutineId(routine?.id)
    show('routines')
  }
  useEffect(() => {
    const change = (event: PopStateEvent) => {
      navigation.current.index = Math.min(navigation.current.last, event.state?.step ?? 0)
      setDetailsFor(undefined)
      setCurrent(route())
      close()
    }
    window.addEventListener('popstate', change)
    const off = onUpdateReady(() => setUpdate(true))
    void navigator.serviceWorker?.getRegistration().then((reg) => {
      if (reg?.waiting) setUpdate(true)
    })
    return () => {
      window.removeEventListener('popstate', change)
      off()
    }
  }, [])
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      // A selected menu can stay mounted briefly for its exit animation.
      // Only an open menu owns the next keyboard shortcut.
      if (
        modal ||
        document.querySelector(
          'dialog[open], [role="dialog"], [role="alertdialog"], [role="menu"]:not([data-closed])',
        )
      )
        return
      const command = binding(e)
      if (!command) return
      const target = e.target instanceof HTMLElement ? e.target : null
      if (target?.closest('input,textarea,select,[contenteditable=true]') && !target.closest('.composer'))
        return
      if (
        (command === 'previous' || command === 'next') &&
        target?.closest('textarea') &&
        (target as HTMLTextAreaElement).value
      )
        return
      const list = roster.visible
      const index = list.findIndex((t) => t.id === thread?.id)
      const stop = () => e.preventDefault()
      if (typeof command === 'number') {
        const dest = list[command - 1]
        if (dest) {
          stop()
          select(dest.id)
        }
        return
      }
      if (command === 'previous' || command === 'next') {
        if (!list.length) return
        stop()
        const n =
          command === 'previous' ? (index <= 0 ? list.length - 1 : index - 1) : (index + 1) % list.length
        select(list[n].id)
        return
      }
      if (command === 'forward' || command === 'back') {
        if (
          command === 'back'
            ? navigation.current.index > 0
            : navigation.current.index < navigation.current.last
        ) {
          stop()
          history.go(command === 'back' ? -1 : 1)
        }
        return
      }
      if (command === 'details' || command === 'focus' || command === 'find' || command === 'unread') {
        if (!thread) return
        stop()
        if (command === 'details' && !e.repeat)
          setDetailsFor((value) => (value?.id === thread.id ? undefined : { id: thread.id }))
        if (command === 'focus') document.querySelector<HTMLTextAreaElement>('.composer textarea')?.focus()
        if (command === 'find') show('find')
        if (command === 'unread') markThreadUnread(thread.id)
        return
      }
      stop()
      if (e.repeat) return
      if (command === 'group') show(state.bots.length >= 2 ? 'group' : 'create')
      else if (command === 'apps') connect()
      else if (command === 'create') edit()
      else if (command === 'sidebar') {
        changeSidebar(!expanded)
      } else show(command)
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  })
  const reacting = useRef<Promise<unknown>>(Promise.resolve())
  const action: Action = async (payload) => {
    const post = () =>
      request<Awaited<ReturnType<Action>>>(
        '/api/action',
        payload,
        state.csrf,
        ['saveRoutine', 'runRoutineNow', 'saveWebhook', 'removeWebhook'].includes(String(payload.type))
          ? AbortSignal.timeout(20000)
          : undefined,
      )
    const shown = preview(payload)
    if (!shown) {
      const result = await post()
      await refresh()
      return result
    }
    const drop = () => setPreviews((rows) => rows.filter((row) => row !== shown))
    setPreviews((rows) => [...rows, shown])
    let result
    try {
      // Quick taps on one reaction must reach the server in the order made.
      if (payload.type === 'react') {
        const turn = reacting.current.then(post)
        reacting.current = turn.catch(() => {})
        result = await turn
      } else result = await post()
    } catch (error) {
      drop()
      throw error
    }
    const caughtUp = refresh().finally(drop)
    if (!finishesEarly(payload)) await caughtUp
    return result
  }
  const openHidden = () => show('hidden')
  const showNew = () => show('search')
  function railButton(label: string, icon: ReactNode, fn: () => void) {
    return (
      <button className="rail-tool" aria-label={label} onClick={fn} data-tip={label}>
        {icon}
      </button>
    )
  }
  return (
    <>
      {state.bots.length === 0 ? (
        <Welcome create={() => edit()} connect={() => connect()} settings={settings} />
      ) : (
        <div
          style={{ '--rail-width': railWidth + 'px' } as React.CSSProperties}
          className={'workspace' + (expanded ? ' expanded' : '') + (thread ? ' viewing' : '')}
        >
          <aside className="roster" aria-label="Conversations">
            <div className="rail-top">
              {expanded ? (
                <>
                  <Mark />
                  <button className="icon rail-search" aria-label="Search" title={'Search · ' + mod + 'K'} onClick={showNew}>
                    <Search size={18} />
                  </button>
                  {!mobile && (
                    <button
                      aria-label="Collapse sidebar"
                      className="icon"
                      onClick={() => changeSidebar(false)}
                    >
                      <PanelLeft size={17} />
                    </button>
                  )}
                  <button className="icon" aria-label="New conversation" onClick={create}>
                    <Plus size={18} />
                  </button>
                </>
              ) : null}
            </div>
            <RosterList
              state={state}
              roster={roster}
              current={thread?.id}
              editBot={(id) => edit(state.bots.find((bot) => bot.id === id))}
              deleteBot={deleteBot}
              last={last}
              unread={unread}
              unsent={unsent}
              select={(id) => select(id, undefined, true)}
              openHidden={openHidden}
              expanded={expanded}
            />
            <SidebarEdge
              expanded={expanded}
              compact={mobile}
              width={railWidth}
              resize={resize}
              change={changeSidebar}
            />
            {expanded ? (
              <SidebarFooter
                settings={settings}
                connect={() => connect()}
                install={() => show(update ? 'update' : 'install')}
              />
            ) : phoneRail ? (
              <div className="phone-rail-tools">
                <button
                  className="rail-tool"
                  aria-label="Conversations"
                  aria-description={otherUnread ? 'Unread activity in another chat' : undefined}
                  onClick={() => select('')}
                >
                  <PanelLeft />
                  {otherUnread && <i className="dot" aria-hidden="true" />}
                </button>
              </div>
            ) : (
              <div className="rail-tools">
                {railButton('Expand sidebar', <PanelLeft />, () => changeSidebar(true))}
                {railButton('New conversation', <Plus />, create)}
                {railButton('Search', <Search />, showNew)}
                {railButton('Connect apps', <Blocks />, () => connect())}
                {state.vaultEnabled && railButton('Vault', <Vault />, () => show('vault'))}
                {railButton('Computer', <Monitor />, () => connect('computer'))}
                {railButton('Settings', <Cog />, settings)}
              </div>
            )}
          </aside>
          {!thread && !mobile && !roster.list.length && (
            <main className="intro">
              <h1>All chats are hidden</h1>
              <button className="pill" onClick={openHidden}>
                Show hidden chats
              </button>
            </main>
          )}
          {thread && (
            <Chat
              state={state}
              thread={thread}
              key={thread.id}
              focus={current.focus}
              select={select}
              drafts={drafts}
              outbox={outbox}
              canvases={canvases}
              pageSessions={pageSessions}
              importMemory={() => show('chat-import')}
              connectionsOpen={modal === 'connections'}
              action={action}
              edit={edit}
              editGroup={() => show('group-profile')}
              members={() => {
                setDetailsFor(undefined)
                show('members')
              }}
              connect={connect}
              settings={settings}
              routines={(id) =>
                openRoutine(
                  id ? state.routines?.find((r) => r.id === id && r.threadId === thread.id) : undefined,
                )
              }
              detailsTab={detailsFor?.id === thread.id ? (detailsFor.tab ?? 'Overview') : undefined}
              changeDetails={(open) => setDetailsFor(open ? { id: thread.id } : undefined)}
              find={() => show('find')}
            />
          )}
        </div>
      )}
      {modal === 'vault' && <SharedVault enabled={!!state.vaultEnabled} csrf={state.csrf} close={close} />}
      {modal === 'connections' && (
        <Suspense
          fallback={
            <div className="connection" role="status">
              Loading connections…
            </div>
          }
        >
          <Connections start={destination} state={state} refresh={refresh} close={close} />
        </Suspense>
      )}
      {(modal === 'memory-import' || (modal === 'chat-import' && thread && !thread.group)) && (
        <Suspense fallback={<div className="connection" role="status">Opening memory import…</div>}>
          <MemoryImport
            state={state}
            refresh={refresh}
            threadId={modal === 'chat-import' ? thread?.id : undefined}
            close={close}
          />
        </Suspense>
      )}
      {(modal === 'settings' || modal === 'install') && (
        <Suspense
          fallback={
            <div className="connection" role="status">
              Loading settings…
            </div>
          }
        >
          <Settings
            install={modal === 'install'}
            vault={() => show('vault')}
            importMemory={() => show('memory-import')}
            thread={thread}
            action={action}
            drafts={drafts}
            state={state}
            close={close}
            edit={edit}
            connect={connect}
            select={select}
            group={() => show('group')}
            shortcuts={() => show('shortcuts')}
          />
        </Suspense>
      )}
      {modal === 'routines' && thread && !thread.group && (
        <Suspense
          fallback={
            <div className="connection" role="status">
              Loading routines…
            </div>
          }
        >
          <Routines
            jump={(id: string) => select(thread.id, { id, fromPanel: true })}
            state={state}
            thread={thread}
            action={action}
            close={close}
            routineId={routineId}
            team={() => show('team-routines')}
          />
        </Suspense>
      )}
      {modal === 'team-routines' && (
        <Suspense
          fallback={
            <div className="connection" role="status">
              Loading routines…
            </div>
          }
        >
          <TeamRoutines state={state} action={action} close={close} open={openRoutine} />
        </Suspense>
      )}
      {modal === 'hidden' && (
        <HiddenChats state={state} unread={unread} roster={roster} close={close} select={select} />
      )}
      {modal === 'shortcuts' && <Shortcuts close={close} />}
      {(modal === 'search' || modal === 'find') && (
        <SearchDialog
          threadId={thread?.id}
          initialScope={modal === 'find'}
          shortcuts={() => show('shortcuts')}
          newBot={() => edit()}
          newGroup={() => show('group')}
          details={() => {
            close()
            setDetailsFor(thread && { id: thread.id })
          }}
          state={state}
          roster={roster}
          openRoutine={openRoutine}
          teamRoutines={() => show('team-routines')}
          unread={unread}
          select={select}
          close={close}
          settings={settings}
          connect={connect}
          create={create}
        />
      )}
      {modal === 'new' && (
        <Panel title="New conversation" close={close}>
          <button className="new-choice" onClick={() => edit()}>
            <BotIcon />
            <b>New bot</b>
            <ChevronRight />
          </button>
          <button className="new-choice" onClick={() => show('group')} disabled={state.bots.length < 2}>
            <Users />
            <b>New group</b>
            {state.bots.length < 2 ? <small>Add a second bot</small> : <ChevronRight />}
          </button>
        </Panel>
      )}
      {modal === 'members' && thread && (
        <Panel
          title={thread.title}
          description="Open a direct chat or choose whose replies to hear about."
          close={close}
        >
          <button
            className="new-choice"
            onClick={() => {
              close()
              setDetailsFor({ id: thread.id, tab: 'Members' })
            }}
          >
            <Bell size={20} />
            <b>Group notifications</b>
            <ChevronRight />
          </button>
          {thread.botIds.map((id) => {
            const b = state.bots.find((b) => b.id === id)!
            return (
              <button
                key={id}
                className="new-choice"
                onClick={() => select(state.threads.find((t) => !t.group && t.botIds[0] === id)!.id)}
              >
                <Avatar bot={b} size={32} />
                <b>{b.name}</b>
                <ChevronRight />
              </button>
            )
          })}
        </Panel>
      )}
      {deleting && (
        <DeleteBotDialog
          bot={deleting}
          action={action}
          close={() => deleteBot(undefined)}
          removed={() => {
            deleteBot(undefined)
            if (modal === 'edit') close()
          }}
        />
      )}
      {(modal === 'create' || (modal === 'edit' && editingBot)) && (
        <Panel key={modal} title={modal === 'edit' ? 'Bot settings' : 'New bot'} close={close}>
          <BotEditor
            bot={modal === 'edit' ? editingBot : undefined}
            initialAvatar={modal === 'edit' && editor?.avatar}
            deleteBot={deleteBot}
            action={action}
            select={select}
            csrf={state.csrf}
            providers={state.providers}
          />
        </Panel>
      )}
      {modal === 'group-profile' && thread?.group && (
        <Suspense
          fallback={
            <span className="connection" role="status">
              Opening group profile…
            </span>
          }
        >
          <GroupProfile key={thread.id} thread={thread} bots={state.bots} action={action} close={close} />
        </Suspense>
      )}
      {modal === 'group' && (
        <Panel title="New group" close={close}>
          <GroupEditor bots={state.bots} action={action} select={select} />
        </Panel>
      )}
      {alertChat && !modal && (
        <div className="update alert-link" role="status">
          <button onClick={() => select(alertChat.id, alertLink?.focus)}>Open {alertChat.title}</button>
          <button aria-label="Dismiss notification link" onClick={() => deferAlert(undefined)}>
            <X size={16} />
          </button>
        </div>
      )}
      {modal === 'update' && (
        <UpdatePanel close={close} unfinished={!!(drafts.size || canvases.size)} />
      )}
      {update && !alertChat && !modal && (
        <button className="update" onClick={() => show('update')}>
          <RefreshCw size={14} /> Update available
        </button>
      )}
    </>
  )
}
function App() {
  useLayoutEffect(() => {
    // iOS resizes the visual viewport while the layout viewport stays full height.
    const viewport = window.visualViewport
    if (!viewport) return
    const style = document.documentElement.style
    const fit = () => {
      if (viewport.scale === 1 && viewport.height < window.innerHeight - 1) {
        document.documentElement.dataset.keyboard = viewport.height < 280 ? 'short' : 'open'
        style.setProperty('--visible-height', viewport.height + 'px')
        style.setProperty('--visible-top', viewport.offsetTop + 'px')
      } else {
        delete document.documentElement.dataset.keyboard
        style.removeProperty('--visible-height')
        style.removeProperty('--visible-top')
      }
    }
    fit()
    viewport.addEventListener('resize', fit)
    viewport.addEventListener('scroll', fit)
    return () => {
      viewport.removeEventListener('resize', fit)
      viewport.removeEventListener('scroll', fit)
    }
  }, [])

  const [state, set] = useState<Snapshot>()
  const [login, lock] = useState<false | 'phone' | 'owner'>(false)
  const [error, showError] = useState('')
  const [refresh] = useState(() => {
    // This is the sync cursor for one serial request queue. It is never read by rendering.
    let cache: Snapshot | undefined
    return coalesce(async () => {
      const previous = cache
      try {
        const query = previous?.cursor ? '?since=' + encodeURIComponent(previous.cursor) : ''
        const data = await request<Snapshot>(
          '/api/state' + query,
          undefined,
          undefined,
          previous?.remote ? AbortSignal.timeout(15000) : undefined,
        )
        const fresh = mergeSnapshot(previous, data)
        cache = fresh
        lock(false)
        showError('')
        set(fresh)
      } catch (e) {
        cache = undefined
        if (failure(e) === 'Sign in again.') {
          void clearOnSignOut()
          set(undefined)
          lock(e instanceof PairingRequired ? 'phone' : 'owner')
          showError('')
        } else {
          if (previous?.phoneAlerts !== undefined) set(undefined)
          showError('Offline. Reconnect to sync your conversations.')
        }
      }
    })
  })
  useEffect(() => {
    let disposed = false
    queueMicrotask(() => {
      if (!disposed) void refresh()
    })
    return () => {
      disposed = true
    }
  }, [refresh])
  const connected = !!state
  useEffect(() => {
    if (!error || connected || login) return
    const retry = () => {
      if (!document.hidden) void refresh()
    }
    window.addEventListener('online', retry)
    document.addEventListener('visibilitychange', retry)
    return () => {
      window.removeEventListener('online', retry)
      document.removeEventListener('visibilitychange', retry)
    }
  }, [error, connected, login, refresh])
  useEffect(() => {
    if (!connected) return
    const stream = new EventSource('/api/events?writing=1')
    const release = connectAnswers(stream)
    stream.onmessage = () => void refresh()
    stream.onerror = () => void refresh()
    const sync = () => {
      if (!document.hidden) void refresh()
    }
    document.addEventListener('visibilitychange', sync)
    window.addEventListener('online', sync)
    window.addEventListener('pageshow', sync)
    return () => {
      release()
      stream.close()
      document.removeEventListener('visibilitychange', sync)
      window.removeEventListener('online', sync)
      window.removeEventListener('pageshow', sync)
    }
  }, [connected, refresh, state?.csrf])
  return (
    <>
      {error && (
        <button className="connection" onClick={refresh}>
          {error} Retry
        </button>
      )}
      {state ? (
        <Workspace key={state.remote ? state.csrf : 'local'} state={state} refresh={refresh} />
      ) : login === 'phone' ? (
        <Suspense
          fallback={
            <div className="welcome">
              <Mark />
            </div>
          }
        >
          <PairDevice refresh={refresh} />
        </Suspense>
      ) : login ? (
        <div className="welcome">
          <form
            className="stack signin"
            onSubmit={async (e) => {
              e.preventDefault()
              try {
                await request('/api/login', { key: new FormData(e.currentTarget).get('key') })
                await refresh()
              } catch (error) {
                const message = failure(error)
                showError(
                  message === 'Please wait a minute before trying again.' ||
                    message === 'Sign out an older login in Settings → Account on another device.'
                    ? message
                    : 'Unable to sign in. Check the owner key.',
                )
              }
            }}
          >
            <Mark />
            <h1>Sign in to RGOS</h1>
            <input
              aria-label="Owner key"
              type="password"
              name="key"
              autoComplete="current-password"
              placeholder="Owner key"
              required
            />
            <button className="pill primary" type="submit">
              Sign in
            </button>
          </form>
        </div>
      ) : (
        <div className="welcome">
          <Mark />
        </div>
      )}
    </>
  )
}
void registerServiceWorker()
createRoot(document.getElementById('root')!).render(<App />)
