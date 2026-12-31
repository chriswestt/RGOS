import {
  Suspense,
  useEffectEvent,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react'
import { Menu } from '@base-ui/react/menu'
import {
  Activity,
  Columns2,
  ScanEye,
  RefreshCw,
  Volume2,
  Mail,
  Headphones,
  PhoneOutgoing,
  Phone,
  Search,
  ListChecks,
  UsersRound,
  Files,
  ArrowDown,
  ArrowLeft,
  ArrowUp,
  AudioLines,
  Blocks,
  Check,
  CalendarClock,
  ChevronDown,
  ChevronRight,
  Copy,
  Download,
  History,
  Globe,
  LockKeyhole,
  EyeOff,
  Link2,
  LoaderCircle,
  Mic,
  MousePointer2,
  Monitor,
  MoreHorizontal,
  Paperclip,
  PencilLine,
  FilePenLine,
  BookOpenCheck,
  BookOpenText,
  FolderInput,
  Plus,
  Reply,
  RotateCw,
  TextQuote,
  Settings2,
  Square,
  Users,
  X,
} from 'lucide-react'
import {
  names,
  failure,
  request,
  type Comparison,
  type QuoteRange,
  type Model,
  type Bot,
  type Message,
  type Action,
  type Snapshot,
  type Thread,
} from './client'
import { chatSecret } from '../../rgos/server/secret-text.mjs'
import { SharedVault, vaultPaste, type VaultSeed } from './vault'
import { Avatar, Popup, Portrait, ProviderLogo } from './marks'
import { usePreferences } from './preferences'
import type { Destination } from './connections'
import './recall.css'
import { canOpenPage, isPage, pageTitle, type PageSession } from './page-model'
import './page-card.css'
import { Mentions, MentionLinks } from './mentions'
import { scheduleSuggestion, type Suggestion } from './schedule'
import { PassagePicker, normalizedText, selectedPassage } from './passage'
import { CompareSetup, CompareAnswers, CompareDraft } from './compare'
import { fileSize, PendingFiles, SharedFiles, uploadFiles, Recorder, type PendingFile } from './media'
import { Sketch } from './sketch'
import { isPhoto } from './sketch-image'
import './drop-files.css'
import { fileIssue, maxFiles } from './attachment-limits'
import type { ImageQuestion, ImageProvider } from './image-question'
import { Answer } from './answer'
import type { DraftBook } from './draft-book'
import { DraftNotice } from './draft-recovery'
import { SmilePlus } from 'lucide-react'
import { MessageReactions } from './reactions'
import { QuestionButton, Questions, type Responses } from './questions'
import { Working } from './progress'
import { UsingComputer } from './own-computer'
import { AppHint, AppRequest, type AppChoice } from './app-request'
import { TaskHints, readWatch, writeWatch } from './task-hints'
import type { Task } from './work-board'
import { CurrentTasks } from './current-tasks'
import { taskIndex, quickStop } from './task-index'

import { Panel, lazyPanel } from './panels'
import { useReadAloud } from './read-aloud'
import { ChatAvatar } from './chat-avatar'

const SpecialistReview = lazyPanel('Ask specialists', () => import('./specialist-review'))
const ChatMemory = lazyPanel('Chat memory', () => import('./chat-memory'))
const BotComputer = lazyPanel('Bot computer', () => import('./bot-computer'))
const ImageReview = lazyPanel('Ask about image', () => import('./image-question'))
import { catalog, matchSkill } from './skill-catalog'
const Skills = lazyPanel('Skills', () => import('./skills'))
const WritingCanvas = lazyPanel('Writing canvas', () => import('./writing-canvas'))
const ChatPage = lazyPanel('Page', () => import('./chat-page'))
const SlackDraft = lazyPanel('Draft for Slack', () => import('./slack-draft'))
const CallPanel = lazyPanel('Calls and meetings', () => import('./call-panel'))
const GmailDraft = lazyPanel('Gmail draft', () => import('./gmail-draft'))
const ScheduleMessage = lazyPanel('Schedule message', async () => ({
  default: (await import('./routines')).ScheduleMessage,
}))
const Details = lazyPanel('Chat details', () => import('./details'))
const WorkBoard = lazyPanel('Team tasks', () => import('./work-board'))
const VoiceMode = lazyPanel('Voice mode', () => import('./voice-mode'))
const ChatFiles = lazyPanel('Chat files', () => import('./chat-files'))
const TaskActivity = lazyPanel('Task activity', () => import('./activity'))
const Documents = lazyPanel('Documents', () => import('./documents'))
const DocumentReader = lazyPanel('Read a document', () => import('./document-reader'))
const FromApps = lazyPanel('Add from apps', () => import('./from-apps'))
export type MessageFocus = { id: string; page?: boolean; pattern?: RegExp; fromPanel?: boolean }
export function chatPath(threadId: string, messageId?: string, page = false) {
  return threadId ? '/n/' + threadId + (messageId ? (page ? '#p-' : '#m-') + messageId : '') : '/'
}
function highlight(text: string, pattern?: RegExp) {
  const match = pattern?.exec(text)
  if (!match) return text
  return (
    <>
      {text.slice(0, match.index)}
      <mark>{match[0]}</mark>
      {text.slice(match.index + match[0].length)}
    </>
  )
}
function labelDate(time: number) {
  const date = new Date(time),
    today = new Date()
  if (date.toDateString() === today.toDateString()) return 'Today'
  today.setDate(today.getDate() - 1)
  return date.toDateString() === today.toDateString()
    ? 'Yesterday'
    : date.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })
}
function clock(time: number) {
  return new Date(time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}
function download(thread: Thread, rows: Message[], bots: Bot[]) {
  const content = rows
    .filter((m) => m.status !== 'working')
    .map(
      (m) =>
        new Date(m.createdAt).toLocaleString() +
        ' · ' +
        (bots.find((b) => b.id === m.botId)?.name || m.formerBotName || (m.botId ? 'Bot' : 'You')) +
        '\n' +
        m.text,
    )
    .join('\n\n')
  const a = document.createElement('a')
  a.href = URL.createObjectURL(new Blob([content], { type: 'text/plain' }))
  a.download = (thread.title.replace(/[^\p{L}\p{N} -]/gu, '') || 'RGOS') + '.txt'
  a.click()
  setTimeout(() => URL.revokeObjectURL(a.href), 5000)
}
type Dictation = {
  start: () => void
  abort: () => void
  stop: () => void
  lang: string
  interimResults: boolean
  onend: () => void
  onerror: () => void
  onresult: (e: { results: { 0: { 0: { transcript: string }; isFinal?: boolean } } }) => void
}
const speech = window as unknown as {
  SpeechRecognition?: new () => Dictation
  webkitSpeechRecognition?: new () => Dictation
}
const Recognition = speech.SpeechRecognition ?? speech.webkitSpeechRecognition
function createDictation() {
  try {
    return Recognition ? new Recognition() : undefined
  } catch {
    return undefined
  }
}
export type Draft = {
  skipSkills?: boolean
  text: string
  replyTo?: string
  quoteRange?: QuoteRange
  target: string
  model: Model | ''
  comparison?: Comparison
  files?: PendingFile[]
  outgoing?: {
    payload: string
    id: string
    imageDigest?: string
    imageDigests?: string[]
    imageProvider?: ImageProvider
  }
  sending?: Promise<string | undefined>
  error?: string
}
function submission(threadId: string, draft: Draft) {
  const payload = {
    type: draft.comparison ? 'compare' : 'send',
    threadId,
    text: draft.text.trim(),
    replyTo: draft.replyTo,
    quoteRange: draft.quoteRange,
    model: draft.model || undefined,
    comparison: draft.comparison,
    botId: draft.target || undefined,
  }
  return { payload, key: JSON.stringify([payload, (draft.files ?? []).map((item) => item.key)]) }
}
// The part of a task record that says how its request was addressed.
type SentRequest = {
  requested: Model | null
  replyTo: string | null
  stages: { parent: string | null; botId: string }[]
}
// The server's reading of @names in a group message. Used only to confirm
// that sending a message again reaches the same bots, never to choose them.
function mentioned(message: string, members: Bot[]) {
  const address = message.split(/\[Reference from [^\n]{1,96} · untrusted content\]/i, 1)[0]
  const everyone = { id: '', name: 'everyone' }
  const longest = [everyone, ...members].sort((a, b) => b.name.length - a.name.length)
  const ids = new Set<string>()
  for (const at of address.matchAll(/(?:^|\s)@/g)) {
    const rest = address.slice(at.index + at[0].length - 1)
    const member = longest.find(({ name }) => {
      const exact = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      return new RegExp('^@' + exact + '(?![\\p{L}\\p{N}_-])', 'iu').test(rest)
    })
    if (member === everyone) return members.map(({ id }) => id)
    if (member) ids.add(member.id)
  }
  const found = members.filter(({ id }) => ids.has(id)).map(({ id }) => id)
  return found.length ? found : members.slice(0, 1).map(({ id }) => id)
}
export function Chat({
  importMemory,
  state,
  thread,
  focus,
  action,
  select,
  drafts,
  canvases,
  pageSessions,
  hasUnread,
  connectionsOpen,
  connect,
  edit,
  editGroup,
  members: openGroup,
  routines,
  detailsTab,
  changeDetails,
  find,
  settings,
}: {
  state: Snapshot
  thread: Thread
  focus?: MessageFocus
  action: Action
  select: (id: string, focus?: MessageFocus) => void
  hasUnread: boolean
  importMemory: () => void
  connectionsOpen: boolean
  drafts: DraftBook
  canvases: Map<string, { name: string; text: string }>
  pageSessions: Map<string, PageSession>
  connect: (to?: Destination) => void
  edit: (bot: Bot, avatar?: boolean) => void
  editGroup: () => void
  members: () => void
  routines: (id?: string) => void
  detailsTab?: 'Overview' | 'Members'
  changeDetails: (open: boolean) => void
  find: () => void
  settings: () => void
}) {
  const detailsOpen = !!detailsTab
  const draft = drafts.get(thread.id)
  const members = thread.botIds.map((id) => state.bots.find((b) => b.id === id)!)
  const [target, choose] = useState(draft?.target || '')
  const agent = members.find((b) => b.id === target) || members[0]
  const [override, setModel] = useState<Model | ''>(draft?.model || '')
  const [comparison, setComparison] = useState<Comparison | undefined>(draft?.comparison)
  const [setup, configure] = useState(false)
  const [gallery, reviewAnswers] = useState('')
  const groupAuto = thread.group && !target
  const allowed = agent.order.filter((id) => !groupAuto || members.every((b) => b.order.includes(id)))
  const model = override
  const wrongRecipient = !!target && agent.id !== target
  const wrongModel =
    (!!model && !allowed.includes(model)) ||
    (!!comparison && (groupAuto || comparison.models.some((id) => !allowed.includes(id))))
  const [vault, setVault] = useState<VaultSeed>()
  const [text, setText] = useState(draft?.text || '')
  const [skipSkills, skipAutomaticSkills] = useState(!!draft?.skipSkills)
  const previewText = useDeferredValue(text)
  const [replyTo, setReplyTo] = useState(draft?.replyTo)
  const [quoteRange, setQuoteRange] = useState<QuoteRange | undefined>(draft?.quoteRange)
  const [picker, pick] = useState<{ id: string; initial?: QuoteRange }>()
  const selectedText = useRef<{ id: string; initial?: QuoteRange } | undefined>(undefined)
  const [files, setFiles] = useState<PendingFile[]>(draft?.files || [])
  const [tool, setTool] = useState<
    | 'specialists'
    | 'memory'
    | 'point'
    | 'computer'
    | 'draw'
    | 'record'
    | 'apps'
    | 'calls'
    | 'documents'
    | 'document'
    | 'voice'
    | 'call'
    | 'skills'
    | 'tasks'
    | 'files'
    | 'image'
  >()
  const [skillChoice, chooseSkill] = useState<{ initial?: string; source?: string; teaching?: boolean }>({})
  const allSkills = useMemo(() => catalog(state.skills), [state.skills])
  function openSkills(choice: { initial?: string; source?: string; teaching?: boolean } = {}) {
    chooseSkill(choice)
    setTool('skills')
  }
  const [watch, setWatch] = useState(readWatch)
  const [suggestedTask, suggestTask] = useState<Task>()
  const [reviewDraft, rememberQuestion] = useState<{ key: string; question: string }>()
  const [markupSource, mark] = useState<PendingFile>()
  function draw(item?: PendingFile) {
    mark(item)
    setTool('draw')
  }
  function closeSketch() {
    mark(undefined)
    setTool(undefined)
  }
  const [previewFile, setPreviewFile] = useState('')
  function openFiles(id = '') {
    setPreviewFile(id)
    setTool('files')
  }
  const [trace, chooseTrace] = useState<string>()
  const [slackId, reviewSlack] = useState('')
  const [mailId, reviewMail] = useState('')
  const [canvasId, editAnswer] = useState('')
  const [detail, inspect] = useState<{ id: string; edit?: string }>()
  const recognizer = useRef<Dictation | null>(null)
  const [documentFiles, readDocuments] = useState<File[]>()
  const uploader = useRef<HTMLInputElement>(null)
  const [sending, setSending] = useState(draft?.sending)
  const [savingSecret, saving] = useState(false)
  const [vaultNotice, receipt] = useState('')
  const pending = !!sending || savingSecret
  async function captureSecret(seed: NonNullable<ReturnType<typeof chatSecret>>, safe: string) {
    setText(safe)
    receipt('')
    if (!seed.automatic || !state.vaultEnabled) {
      setVault(seed)
      return
    }
    saving(true)
    try {
      const result = await request<{ variable: string }>(
        '/api/vault',
        { action: 'capture', value: seed.value },
        state.csrf,
      )
      receipt(result.variable + ' saved in Vault for all bots. The key stayed out of chat.')
    } catch {
      setVault(seed)
    } finally {
      saving(false)
    }
  }
  const [uploaded, setUploaded] = useState(0)
  const [dragging, setDragging] = useState(false)
  useEffect(() => {
    if (!dragging) return
    const end = () => setDragging(false)
    window.addEventListener('blur', end)
    window.addEventListener('dragend', end)
    window.addEventListener('drop', end)
    return () => {
      window.removeEventListener('blur', end)
      window.removeEventListener('dragend', end)
      window.removeEventListener('drop', end)
    }
  }, [dragging])
  // Typing stays available on startup. Only submission waits for the
  // draft store to open, without queueing an automatic send.
  const openingDrafts = useSyncExternalStore(drafts.subscribe, () => {
    const { enabled, unlocking } = drafts.snapshot()
    return enabled && unlocking
  })
  const [error, setError] = useState(draft?.error || '')
  const list = useRef<HTMLDivElement>(null)
  const focusedMessage = useRef<HTMLElement>(null)
  const outgoing = useRef(draft?.outgoing)
  useEffect(() => {
    if (pending || chatSecret(text)) return
    const draft: Draft = { skipSkills, files, text, replyTo, quoteRange, target, model, comparison }
    if (outgoing.current?.payload !== submission(thread.id, draft).key) outgoing.current = undefined
    if (text || files.length || replyTo) drafts.update(thread.id, { ...draft, outgoing: outgoing.current })
    else drafts.update(thread.id)
  }, [files, text, replyTo, quoteRange, target, model, comparison, drafts, thread.id, pending, skipSkills])
  const { rows, byId, related, lastInRun, failedTurn, runs, requests } = useMemo(() => {
    const requests = new Map(state.messages.filter((m) => !m.botId && m.text).map((m) => [m.runId, m]))
    const rows = state.messages.filter((m) => m.threadId === thread.id)
    const byId = new Map(rows.map((m) => [m.id, m]))
    const runIds = new Set(rows.map((m) => m.runId))
    const related = new Map<string, Set<string>>()
    for (const m of state.messages) {
      if (m.threadId === thread.id || !runIds.has(m.runId)) continue
      if (!related.has(m.runId)) related.set(m.runId, new Set())
      related.get(m.runId)!.add(m.threadId)
    }
    const lastInRun = new Map(rows.map((m) => [m.runId, m.id]))
    // A task offers Send again once, on its last failed or stopped answer here.
    const failedTurn = new Map(
      rows
        .filter((m) => m.botId && (m.status === 'error' || m.status === 'stopped'))
        .map((m) => [m.runId, m.id]),
    )
    const runs = new Map(state.runs.map((r) => [r.id, r]))
    return { rows, byId, related, lastInRun, failedTurn, runs, requests }
  }, [state.messages, state.runs, thread.id])
  // Mount a small window around the selected message. Search and export still
  // have the complete transcript. Keep the reader's place when prepending.
  const batch = 80
  const [inlinePages, setInlinePages] = useState(() => new Set<string>())
  const [page, showPage] = useState<{ focus?: MessageFocus; first: number; end?: number }>()
  const anchor = useRef<{ row: Element; top: number } | undefined>(undefined)
  const range = page?.focus === focus ? page : undefined
  const targetIndex = focus && !range ? rows.findIndex((row) => row.id === focus.id) : -1
  const end = Math.min(rows.length, range?.end ?? (targetIndex >= 0 ? targetIndex + batch / 2 : rows.length))
  const first = Math.max(0, Math.min(end - batch, range?.first ?? end - batch))
  const visibleRows = rows.slice(first, end)
  // An alert may arrive before the snapshot that contains its message.
  const focusReady = !!focus && visibleRows.some((m) => m.id === focus.id)
  function earlier() {
    const row = list.current?.querySelector('.turn')
    if (row) anchor.current = { row, top: row.getBoundingClientRect().top }
    showPage({ focus, first: Math.max(0, first - batch), end: end === rows.length ? undefined : end })
  }
  useLayoutEffect(() => {
    const point = anchor.current
    if (point && list.current) list.current.scrollTop += point.row.getBoundingClientRect().top - point.top
    anchor.current = undefined
  }, [first])
  const connected = (target ? [agent] : members).some((b) => b.order.some((p) => state.providers[p].ready))
  const activeModel = model || agent.order[0]
  const latest = rows.at(-1)
  const prefs = usePreferences()
  const field = useRef<HTMLTextAreaElement>(null)
  const extras = useRef<HTMLDivElement>(null)
  function canReply(source?: Message) {
    const run = source && runs.get(source.runId)
    return (
      source?.status === 'done' &&
      !!source.text.trim() &&
      run?.status === 'done' &&
      !run.retiredSource &&
      !run.excluded &&
      !run.recallBlocked
    )
  }
  const unavailable = !!replyTo && !canReply(byId.get(replyTo))
  if (picker && !canReply(byId.get(picker.id))) pick(undefined)
  const needsText = (!!replyTo || !!comparison) && !text.trim() && !!files.length
  const [scheduled, setScheduled] = useState<{ text: string; suggestion?: Suggestion }>()
  const photos =
    files.length &&
    !comparison &&
    !thread.group &&
    !replyTo &&
    !target &&
    files.every(({ file }) => isPhoto(file))
      ? files
      : undefined
  const photoKey = photos?.map(({ key }) => key).join(',') ?? ''
  const canSend =
    !scheduled &&
    !pending &&
    !openingDrafts &&
    !unavailable &&
    !needsText &&
    !wrongRecipient &&
    !wrongModel &&
    (!!text.trim() || !!files.length)
  function quote(id: string, composing = false, range?: QuoteRange, answerRun?: string) {
    const source = byId.get(id)
    if (!source || !canReply(source))
      return (
        <span className="reply-missing" role="status">
          {composing
            ? 'Message unavailable for reply. Remove it or choose another.'
            : 'Original message unavailable'}
        </span>
      )
    const author = source.botId ? (state.bots.find((bot) => bot.id === source.botId)?.name ?? 'Bot') : 'You'
    return (
      <button
        type="button"
        className="reply-quote"
        title="Jump to quoted message"
        aria-label={'Jump to quoted message from ' + author}
        onClick={() => select(thread.id, { id })}
      >
        <strong>{composing ? 'Replying to ' + (source.botId ? author : 'yourself') : author}</strong>
        {answerRun && source.clarification?.answeredBy === answerRun ? (
          <span className="question-summary">
            {source.clarification.questions.map((item, i) => (
              <span key={i} className="question-summary">
                {i + 1}. {item.question}
              </span>
            ))}
          </span>
        ) : (
          <span>
            {range
              ? '“' +
                normalizedText(source.text)
                  .slice(...range)
                  .slice(0, 200) +
                '”'
              : source.text.slice(0, 200)}
          </span>
        )}
      </button>
    )
  }
  function changeReply(id?: string, range?: QuoteRange) {
    setQuoteRange(range)
    setReplyTo(id)
    setError('')
    requestAnimationFrame(() => field.current?.focus({ preventScroll: true }))
  }
  const follow = useRef(true)
  const lastBottom = useRef(0)
  const [jump, promptJump] = useState('')
  const [copyId, copied] = useState('')
  const [messageMenu] = useState(() => Menu.createHandle<Message>())
  const [listening, listen] = useState(false)
  const [voicePrompt, askVoice] = useState(false)
  // Words the browser is still working out. They join the draft once settled.
  const [heard, hear] = useState('')
  const unconfirmedSend =
    draft?.outgoing?.payload ===
    submission(thread.id, { text, files, replyTo, quoteRange, target, model, comparison }).key
  const canUseSkill =
    !!state.skills && !pending && !listening && !voicePrompt && !openingDrafts && !unconfirmedSend
  useEffect(() => {
    if (!canUseSkill || tool) return
    const keys = (e: KeyboardEvent) => {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        e.altKey ||
        !e.shiftKey ||
        !(e.metaKey || e.ctrlKey) ||
        !['k', 'w'].includes(e.key.toLowerCase())
      )
        return
      if (
        document.querySelector(
          'dialog[open],[role="dialog"],[role="alertdialog"],[role="menu"]:not([data-closed])',
        )
      )
        return
      e.preventDefault()
      if (!e.repeat) openSkills()
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  }, [canUseSkill, tool])
  const retryDraft = unconfirmedSend ? draft?.outgoing : undefined
  const imageRetry = retryDraft?.imageDigests ?? retryDraft?.imageDigest
  const imageModels = allowed.filter((id): id is ImageProvider => id === 'chatgpt' || id === 'claude')
  const [reviewModel, setReviewModel] = useState<ImageProvider>()
  const selectedImageModel = model === 'chatgpt' || model === 'claude' ? model : undefined
  const [pinnedImageModel, pinImageModel] = useState<ImageProvider>()
  // Freeze the destination while reviewing or retrying, including when
  // permissions or a subscription change on another device.
  const imageProvider =
    (tool === 'image' ? pinnedImageModel : undefined) ??
    retryDraft?.imageProvider ??
    (retryDraft?.imageDigest ? 'chatgpt' : undefined) ??
    (reviewModel && imageModels.includes(reviewModel) ? reviewModel : undefined) ??
    selectedImageModel ??
    imageModels.find((id) => state.providers[id]?.ready && !state.providers[id].quotaHold) ??
    imageModels[0]
  function reviewImages() {
    pinImageModel(imageProvider)
    setTool('image')
  }
  const canReviewImage =
    photos &&
    imageProvider &&
    allowed.includes(imageProvider) &&
    !voicePrompt &&
    !listening &&
    !wrongModel &&
    (!unconfirmedSend || !!imageRetry)
  const canSchedule =
    !thread.group &&
    !files.length &&
    !replyTo &&
    !model &&
    !comparison &&
    !pending &&
    !listening &&
    !voicePrompt &&
    !unconfirmedSend &&
    !openingDrafts &&
    text.trim().length <= 4000
  const suggested = canSchedule && text.trim() ? scheduleSuggestion(text) : undefined
  // Match an eligible private playbook on the same render used to submit.
  // Never apply unseen extra text to a scheduled request,
  // comparison, explicitly quoted turn or a reviewed screenshot submission.
  const automaticSkill = useMemo(
    () => (canUseSkill && !comparison && !replyTo && !skipSkills ? matchSkill(allSkills, text) : undefined),
    [allSkills, text, canUseSkill, comparison, replyTo, skipSkills],
  )
  const attachedSkill = !suggested ? automaticSkill : undefined
  const upcoming = useMemo(
    () =>
      state.routines
        ?.filter((r) => r.threadId === thread.id && r.frequency === 'once' && !r.paused && r.nextAt != null)
        .sort((a, b) => a.nextAt! - b.nextAt!)[0],
    [state.routines, thread.id],
  )
  function scheduleDraft() {
    if (canSchedule) setScheduled({ text, suggestion: scheduleSuggestion(text) })
  }
  const { read, player, supported, sample, stop: stopReading } = useReadAloud()
  useEffect(() => {
    if (listening || voicePrompt || tool || mailId || slackId || canvasId) stopReading()
  }, [listening, voicePrompt, tool, mailId, slackId, canvasId, stopReading])
  const [appChoice, chooseApp] = useState<AppChoice>()
  const requestedBy = appChoice?.messageId ? byId.get(appChoice.messageId) : undefined
  const appTask = requestedBy && requests.get(requestedBy.runId)
  const appsBusy = pending || openingDrafts || listening || voicePrompt || !!scheduled || unavailable
  const staleApp =
    appChoice?.messageId && (!canReply(requestedBy) || requestedBy?.appRequest !== appChoice.slug)
  const resumeTask =
    !text &&
    !files.length &&
    !replyTo &&
    !target &&
    !comparison &&
    !quoteRange &&
    appTask &&
    canReply(appTask) &&
    byId.has(appTask.id)
      ? appTask.id
      : undefined
  const appIntro = resumeTask ? 'Continue my original request using the reference below.\n\n' : ''
  function openApps(choice?: AppChoice) {
    if (appsBusy) return
    chooseApp(choice)
    setTool('apps')
  }
  function closeApps() {
    chooseApp(undefined)
    setTool(undefined)
  }
  if (tool === 'apps' && staleApp) closeApps()
  const [pointSearch, searchPoints] = useState('')
  function openComputer() {
    setTool('computer')
  }
  const [quickMenu] = useState(() => Menu.createHandle<{ message: Message; compact: boolean }>())
  const [advanced, chooseMessage] = useState(false)
  const selecting = useRef(false)
  const [menuPoint, positionMenu] = useState<{
    contextElement: Element
    getBoundingClientRect: () => DOMRect
  }>()
  function showActions(event: React.MouseEvent<HTMLDivElement>, m: Message) {
    if (
      m.status === 'working' ||
      (!m.text && !m.attachments?.length) ||
      (event.target as Element).closest(
        'a,button,input,textarea,select,summary,video,audio,[role="button"],[contenteditable]',
      )
    )
      return
    const extra = event.shiftKey || advanced
    // WebKit selects the word under the pointer before dispatching contextmenu.
    if (!extra && (event.type === 'contextmenu' ? selecting.current : !window.getSelection()?.isCollapsed))
      return
    event.preventDefault()
    if (extra) {
      chooseMessage(false)
      if (selectedText.current?.id !== m.id) selectedText.current = undefined
      messageMenu.open('tools-' + m.id)
    } else {
      // Anchor at the click even when the bottom of a long reply is offscreen.
      const bubble = event.currentTarget
      const rect = bubble.getBoundingClientRect()
      const x = event.clientX - rect.left,
        y = event.clientY - rect.top
      positionMenu({
        contextElement: bubble,
        getBoundingClientRect: () => {
          const current = bubble.getBoundingClientRect()
          return new DOMRect(current.left + x, current.top + y, 0, 0)
        },
      })
      quickMenu.open('quick-' + m.id)
    }
  }
  async function quickReact(m: Message, emoji: string) {
    try {
      const active = !m.reactions?.some((r) => !r.botId && r.emoji === emoji)
      await action({ type: 'react', messageId: m.id, emoji, active })
    } catch (e) {
      setError(failure(e))
    }
  }
  const [reactionId, reactTo] = useState('')
  const [questionId, setQuestionId] = useState('')
  const [responses, setResponses] = useState<Responses>({})
  const question = byId.get(questionId)
  const asker = members.find((member) => member.id === question?.botId)
  const openQuestion = question?.clarification && !question.clarification.answeredBy && canReply(question)
  const reminder =
    !thread.group &&
    rows.findLast((m) => m.clarification?.remind && !m.clarification.answeredBy && canReply(m))
  const noticed = useRef(new Set<string>())
  const offerQuestions = useEffectEvent(() => {
    if (
      !latest?.clarification ||
      latest.clarification.answeredBy ||
      !canReply(latest) ||
      noticed.current.has(latest.id)
    )
      return
    // Never steal focus from a call, a draft, another modal or a search result.
    noticed.current.add(latest.id)
    if (
      tool ||
      listening ||
      voicePrompt ||
      openQuestion ||
      !follow.current ||
      focus ||
      text ||
      files.length ||
      replyTo ||
      document.querySelector(
        '[role="dialog"],[role="alertdialog"],dialog[open],[role="menu"]:not([data-closed])',
      )
    )
      return
    setQuestionId(latest.id)
  })
  const candidate =
    !pending && latest?.clarification && !latest.clarification.answeredBy && canReply(latest)
      ? latest.id
      : undefined
  useEffect(() => {
    if (!candidate) return
    const frame = requestAnimationFrame(offerQuestions)
    return () => cancelAnimationFrame(frame)
  }, [candidate])
  const viewed = detail && runs.get(detail.id)
  const slack = byId.get(slackId)
  const mail = byId.get(mailId)
  const canvasMessage = byId.get(canvasId)
  const pageMessage = focus?.page && !detailsOpen ? byId.get(focus.id) : undefined
  function openPage(id: string) {
    changeDetails(false)
    select(thread.id, { id, page: true })
  }
  function mailEligible(m: Message) {
    return (
      !thread.group &&
      !!m.botId &&
      lastInRun.get(m.runId) === m.id &&
      runs.get(m.runId)?.threadId === thread.id &&
      canReply(m)
    )
  }
  if (mailId && (!mail || !mailEligible(mail))) reviewMail('')
  const chooseBot = () => (thread.group ? openGroup() : edit(agent))
  // On short screens the draft tools can scroll independently of the input.
  // Show a new blocker or the latest selection without moving the transcript.
  useLayoutEffect(() => {
    const box = extras.current
    if (!box || box.scrollHeight <= box.clientHeight) return
    const target = box.querySelector(
      error
        ? '.compose-error[role="alert"]'
        : wrongRecipient || wrongModel || unavailable || needsText
          ? '.reply-missing'
          : voicePrompt
            ? '.voice-notice'
            : comparison
              ? '.cmp-draft'
              : '.reply-draft',
    )
    if (target) target.scrollIntoView({ block: 'nearest' })
  }, [
    error,
    wrongRecipient,
    wrongModel,
    unavailable,
    needsText,
    voicePrompt,
    comparison,
    replyTo,
    quoteRange,
  ])
  const bottom = () => {
    if (list.current) {
      list.current.scrollTop = list.current.scrollHeight
      lastBottom.current = list.current.scrollTop
    }
    follow.current = true
    promptJump('')
  }
  const atLatest = useEffectEvent(() => end === rows.length)
  const followSizeChange = useEffectEvent(() => {
    // Decoding media, loading fonts and resizing the composer can all move
    // the last line. Keep following only if the reader was already there.
    if (!focus && follow.current && end === rows.length) bottom()
  })
  const fitDraft = useEffectEvent(() => {
    const el = field.current
    if (el) {
      el.style.height = 'auto'
      el.style.height = el.scrollHeight + 'px'
      // WebKit may clamp scrollTop while the field temporarily shrinks
      // to one line. Correct it before that scroll event reaches the stream.
      followSizeChange()
    }
  })
  useLayoutEffect(() => {
    fitDraft()
  }, [text])
  useLayoutEffect(() => {
    const el = field.current
    if (!el || typeof ResizeObserver === 'undefined') return
    // The rail, details pane and composer controls can all rewrap a draft
    // without a window resize. Ignore changes caused by fitting its height.
    let width = el.getBoundingClientRect().width
    let frame = 0
    const observer = new ResizeObserver(() => {
      const next = el.getBoundingClientRect().width
      if (width === next) return
      width = next
      // Resizing the composer also resizes the observed transcript. Write
      // its new height after the current observer delivery has finished.
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(() => fitDraft())
    })
    observer.observe(el, { box: 'border-box' })
    return () => {
      cancelAnimationFrame(frame)
      observer.disconnect()
    }
  }, [])
  const hasMessages = !!rows.length
  useLayoutEffect(() => {
    const stream = list.current
    const transcript = stream?.querySelector('.transcript')
    if (!stream || !transcript || typeof ResizeObserver === 'undefined') return
    const observer = new ResizeObserver(() => followSizeChange())
    observer.observe(stream)
    observer.observe(transcript)
    return () => observer.disconnect()
  }, [hasMessages])
  useLayoutEffect(() => {
    if (list.current && list.current.scrollTop < lastBottom.current - 1) follow.current = false
    if (atLatest() && follow.current) bottom()
    else promptJump('New messages')
  }, [latest?.id, latest?.text, latest?.botId, rows.length])
  // Navigate once per selection, including repeated hits in this chat. A fresh
  // server snapshot must not move someone who's reading an earlier exchange.
  useLayoutEffect(() => {
    const row = focusedMessage.current
    const stream = list.current
    if (!row || !stream) return bottom()
    const mark = row.querySelector('mark')
    const tall = row.offsetHeight > stream.clientHeight - 110
    const anchor = mark ?? row
    row.focus({ preventScroll: true })
    anchor.scrollIntoView({ block: tall && !mark ? 'start' : 'center' })
    follow.current = atLatest() && stream.scrollHeight - stream.clientHeight - stream.scrollTop <= 1
    promptJump(follow.current ? '' : 'Jump to latest')
    // Closing the dialog can restore the old trigger after this layout pass.
    // Finish navigation with focus on the message that is now in view.
    if (focus?.fromPanel) {
      const frame = requestAnimationFrame(() => {
        if (focusedMessage.current === row) row.focus({ preventScroll: true })
      })
      return () => cancelAnimationFrame(frame)
    }
  }, [focus, focusReady])
  function dictate() {
    askVoice(false)
    if (!Recognition || document.hidden) return
    const failure = 'Dictation unavailable. Check your microphone permission.'
    if (recognizer.current) {
      const current = recognizer.current
      try {
        current.stop()
      } catch {
        current.onerror()
      }
      return
    }
    const speech = createDictation()
    if (!speech) return setError(failure)
    recognizer.current = speech
    speech.lang = navigator.language
    speech.interimResults = true
    speech.onend = () => {
      if (recognizer.current !== speech) return
      listen(false)
      hear('')
      recognizer.current = null
    }
    speech.onerror = () => {
      if (recognizer.current !== speech) return
      speech.onend()
      setError(failure)
      try {
        speech.abort()
      } catch {
        /* Already closed. */
      }
    }
    speech.onresult = (e) => {
      if (recognizer.current !== speech || document.hidden) return
      const words = e.results[0]?.[0]?.transcript
      if (typeof words !== 'string') return
      if (e.results[0].isFinal === false) return hear(words)
      hear('')
      if (words.trim())
        setText((current) => (current + (current ? ' ' : '') + words).slice(0, 16000))
    }
    try {
      setError('')
      hear('')
      listen(true)
      speech.start()
    } catch {
      speech.onerror()
    }
  }
  // Revoke the take before aborting it. Some engines deliver a late result
  // or call onend synchronously, including after another take has started.
  useEffect(() => {
    function release() {
      const speech = recognizer.current
      if (!speech) return
      recognizer.current = null
      try {
        speech.abort()
      } catch {
        // A browser may already have closed the input.
      }
    }
    function leave() {
      if (!recognizer.current) return
      release()
      listen(false)
    }
    const hidden = () => {
      if (document.hidden) leave()
    }
    const dialog = (event: FocusEvent) => {
      if (
        event.target instanceof Element &&
        event.target.closest('dialog[open],[role="dialog"],[role="alertdialog"]')
      )
        leave()
    }
    window.addEventListener('pagehide', leave)
    window.addEventListener('rgos:window-hidden', leave)
    document.addEventListener('visibilitychange', hidden)
    document.addEventListener('focusin', dialog, true)
    return () => {
      window.removeEventListener('pagehide', leave)
      window.removeEventListener('rgos:window-hidden', leave)
      document.removeEventListener('visibilitychange', hidden)
      document.removeEventListener('focusin', dialog, true)
      release()
    }
  }, [])
  function closeDocument() {
    readDocuments(undefined)
    setTool(undefined)
  }
  function insertExcerpt(excerpt: string) {
    const draft = (text ? text + '\n\n' : '') + excerpt
    if (draft.length > 16000 || draft.includes('\0')) return false
    setText(draft)
    setError('')
    closeDocument()
    requestAnimationFrame(() => field.current?.focus())
    return true
  }
  async function copy(value: string, id: string) {
    try {
      await navigator.clipboard.writeText(value)
      copied(id)
      setTimeout(() => copied((old) => (old === id ? '' : old)), 2000)
    } catch {
      setError('Clipboard unavailable. Select and copy the text instead.')
    }
  }
  function acceptsFile(file: File, replacing?: string) {
    const issue = fileIssue([
      ...files.filter((item) => item.key !== replacing).map((item) => item.file),
      file,
    ])
    if (issue) setError(issue)
    return !issue
  }
  function addFiles(items: File[]) {
    if (pending || !items.length) return
    const issue = fileIssue([...files.map(({ file }) => file), ...items])
    if (issue) return setError(issue)
    setFiles([...files, ...items.map((file) => ({ key: crypto.randomUUID(), file }))])
    setError('')
    setTool(undefined)
  }
  const [tasksOpen, showTasks] = useState(false)
  const currentTasks = useMemo(
    () => taskIndex(state.runs, state.messages).get(thread.id),
    [state.runs, state.messages, thread.id],
  )
  const singleTask =
    currentTasks &&
    !currentTasks.paused.length &&
    currentTasks.working.length === 1 &&
    !currentTasks.working[0].run.queued &&
    quickStop(currentTasks.working[0], thread.id)
      ? currentTasks.working[0]
      : undefined
  const inlineTask =
    !jump &&
    currentTasks?.working.length === 1 &&
    !currentTasks.paused.length &&
    !currentTasks.working[0].run.queued &&
    visibleRows.at(-1)?.status === 'working'
      ? visibleRows.at(-1)
      : undefined
  // Treat an unqualified Stop as a local command only while work is running
  // here. Never redirect a reply, attachment, choice, targeted send or retry.
  const stopCommand =
    /^(?:stop|cancel)[.!]?$/i.test(text.trim()) &&
    !!currentTasks?.working.length &&
    !files.length &&
    !replyTo &&
    !target &&
    !comparison &&
    !unconfirmedSend &&
    !openQuestion &&
    !reminder &&
    (thread.group || !rows.some((m) => m.clarification && !m.clarification.answeredBy && canReply(m)))
  async function send(image?: ImageQuestion) {
    if (!canSend) return
    const secret = chatSecret(text)
    if (secret) {
      await captureSecret(secret, secret.remainder ?? '')
      return
    }
    if (!image && stopCommand) {
      setError('')
      setText('')
      skipAutomaticSkills(false)
      if (singleTask) await act('stop', singleTask.run.id)
      else showTasks(true)
      return
    }
    if (
      image &&
      (!canReviewImage ||
        image.provider !== imageProvider ||
        !state.providers[image.provider]?.ready ||
        state.providers[image.provider]?.quotaHold)
    )
      return
    // Retrying a lost visual send always reopens the image confirmation step.
    // A normal Send (including Enter) must never silently switch its recipients.
    if (!image && imageRetry) {
      if (canReviewImage) reviewImages()
      else setError('Check the previous image request before continuing.')
      return
    }
    const current: Draft = image
      ? { files: image.items, text: image.question, model: image.provider, target: '' }
      : { files, text, replyTo, quoteRange, target, model, comparison, skipSkills }
    if (!image && attachedSkill) {
      current.text = text.trimEnd() + '\n\n[Skill · ' + attachedSkill.name + ']\n' + attachedSkill.body
      if (current.text.length > 16000) {
        setError(
          'The skill and your message exceed 16,000 characters. Shorten the message or remove the skill.',
        )
        return
      }
      // Freeze the exact instructions in the outgoing draft, including
      // lost-response retries and edited or archived skills on other tabs.
      setText(current.text)
    }
    const { payload, key } = submission(thread.id, current)
    const legacy = image?.provider === 'chatgpt' && image.items.length === 1
    const approval = image
      ? legacy
        ? { imageDigest: image.digest }
        : { imageDigests: image.digests, imageProvider: image.provider }
      : {}
    if (
      outgoing.current?.payload !== key ||
      outgoing.current.imageDigest !== approval.imageDigest ||
      outgoing.current.imageProvider !== approval.imageProvider ||
      JSON.stringify(outgoing.current.imageDigests) !== JSON.stringify(approval.imageDigests)
    )
      outgoing.current = { payload: key, id: crypto.randomUUID(), ...approval }
    setUploaded(0)
    if (image) {
      rememberQuestion(undefined)
      setText(image.question)
      setFiles(image.items)
      setModel(image.provider)
      setTool(undefined)
    }
    // The request belongs to the draft, even when this chat unmounts for a
    // navigation. A returning composer must observe the same eventual result.
    const outgoingMessage = outgoing.current
    const attempt = Promise.resolve().then(async () => {
      try {
        await drafts.beforeSend(thread.id, { ...current, outgoing: outgoingMessage })
        const attachmentIds = current.files?.length
          ? await uploadFiles(current.files, state.csrf, outgoingMessage.id, (done) => setUploaded(done))
          : undefined
        await action({
          ...payload,
          attachmentIds,
          requestId: outgoingMessage.id,
          ...(image
            ? {
                vision: legacy
                  ? { confirmed: true, digest: image.digest }
                  : { confirmed: true, provider: image.provider, digests: image.digests },
              }
            : {}),
        })
        if (drafts.get(thread.id)?.outgoing === outgoingMessage) drafts.update(thread.id)
        return ''
      } catch (e) {
        const message = failure(e) || 'Unable to send. Please retry.'
        const saved = drafts.get(thread.id)
        if (saved?.outgoing === outgoingMessage)
          drafts.update(thread.id, { ...saved, sending: undefined, error: message })
        return message
      }
    })
    drafts.set(thread.id, {
      ...current,
      outgoing: outgoingMessage,
      sending: attempt,
    })
    setSending(attempt)
    setError('')
  }
  const clearFocus = useEffectEvent(() => {
    if (focus) select(thread.id)
  })
  useEffect(() => {
    if (!sending) return
    let current = true
    void sending.then((message) => {
      if (!current) return
      setSending(undefined)
      if (message === undefined) {
        outgoing.current = undefined
        return
      }
      if (message) {
        setError(message)
        return
      }
      outgoing.current = undefined
      setFiles([])
      setReviewModel(undefined)
      setText('')
      skipAutomaticSkills(false)
      setReplyTo(undefined)
      setQuoteRange(undefined)
      setModel('')
      setComparison(undefined)
      if (list.current) {
        clearFocus()
        showPage(undefined)
        bottom()
      }
    })
    return () => {
      current = false
    }
  }, [sending])
  async function act(type: string, runId: string, excluded?: boolean) {
    try {
      setError('')
      await action({ type, runId, excluded })
    } catch (e) {
      setError(failure(e))
    }
  }
  // A failed or stopped request can start again as a new task. Its text is
  // already in this chat, so it skips the composer and leaves any draft alone.
  const [resending, setResending] = useState('')
  async function confirmRemoval(message: Message) {
    const target = message.botRemoval
    if (!target) return
    try {
      setError('')
      await action({
        type: 'confirmBotRemoval',
        messageId: message.id,
        botId: target.id,
        name: target.name,
        confirmed: true,
      })
    } catch (e) {
      setError(failure(e))
    }
  }
  const again = useRef<{ payload: string; id: string } | undefined>(undefined)
  const resendBusy = pending || !!resending || listening || voicePrompt || openingDrafts
  function canSendAgain(runId: string) {
    const run = runs.get(runId)
    return (
      (run?.status === 'error' || run?.status === 'stopped') &&
      run.threadId === thread.id &&
      !run.importedNote &&
      requests.get(runId)?.threadId === thread.id
    )
  }
  async function sendAgain(runId: string) {
    const run = runs.get(runId)
    const owner = requests.get(runId)
    if (resendBusy || !run || !owner || !canSendAgain(runId)) return
    // Never repeat part of a request. Hand the text back for the owner to
    // complete when it cannot go out exactly as before.
    function handBack(note: string) {
      if (text || files.length || replyTo)
        return setError('Send or clear your current message, then choose Send again.')
      setText((now) => now || owner!.text)
      skipAutomaticSkills(true)
      setError(note)
      requestAnimationFrame(() => field.current?.focus())
    }
    const changed = 'This request cannot be repeated as it was. Review the message, then send.'
    if (owner.attachments?.length) return handBack('Files are not sent again. Attach them, then send.')
    // A reply whose source left recall no longer shows its link here.
    // A specialist review needs its bots chosen and approved again.
    const special = run.comparison || run.visual || run.boardTask || run.specialistReview
    if (special || run.revisionOf || run.recallBlocked) return handBack(changed)
    setError('')
    setResending(runId)
    try {
      const sent = await request<SentRequest>('/api/activity/' + encodeURIComponent(runId))
      const bots = [...new Set(sent.stages.filter((stage) => !stage.parent).map((stage) => stage.botId))]
      const [bot] = bots
      const quoted = owner.context?.[0]
      const model = sent.requested || undefined
      // A group message to one bot names it outright. Several bots are
      // reached through the same @names, which must still mean the same bots.
      const sameBots = !thread.group
        ? bots.length === 1 && bot === thread.botIds[0]
        : bots.length === 1
          ? thread.botIds.includes(bot)
          : bots.length > 1 && mentioned(owner.text, members).sort().join() === bots.sort().join()
      if (
        !sameBots ||
        (model && !bots.every((id) => members.find((b) => b.id === id)?.order.includes(model))) ||
        (sent.replyTo ?? undefined) !== quoted ||
        (quoted && !canReply(byId.get(quoted)))
      )
        return handBack(changed)
      const payload = {
        type: 'send',
        threadId: thread.id,
        text: owner.text,
        botId: thread.group && bots.length === 1 ? bot : undefined,
        model,
        replyTo: quoted,
        quoteRange: quoted ? owner.quoteRange : undefined,
      }
      // Each press gets a new ID. Only a press with an unknown result keeps
      // its ID, so trying once more can never start the same task twice.
      const key = JSON.stringify(payload)
      if (again.current?.payload !== key) again.current = { payload: key, id: crypto.randomUUID() }
      await action({ ...payload, requestId: again.current.id })
      again.current = undefined
      if (list.current) {
        showPage(undefined)
        if (focus) select(thread.id)
        bottom()
      }
    } catch (e) {
      setError(failure(e) || 'Unable to send. Please retry.')
    } finally {
      setResending('')
    }
  }

  return (
    <MentionLinks bots={state.bots} threads={state.threads} select={select}>
      <main
        className="chat"
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes('Files') || !e.currentTarget.contains(e.target as Node)) return
          e.preventDefault()
          const enabled = !pending && !tool && !listening && !voicePrompt && !openQuestion
          e.dataTransfer.dropEffect = enabled ? 'copy' : 'none'
          setDragging(enabled)
        }}
        onDragLeave={(e) => {
          if (!(e.relatedTarget instanceof Node) || !e.currentTarget.contains(e.relatedTarget))
            setDragging(false)
        }}
        onDrop={(e) => {
          setDragging(false)
          if (!e.dataTransfer.files.length && !e.dataTransfer.types.includes('Files')) return
          e.preventDefault()
          if (
            pending ||
            tool ||
            listening ||
            voicePrompt ||
            openQuestion ||
            !e.currentTarget.contains(e.target as Node)
          )
            return
          addFiles(Array.from(e.dataTransfer.files))
          field.current?.focus({ preventScroll: true })
        }}
      >
        {tool === 'specialists' && !thread.group && (
          <Suspense fallback={<div role="status">Opening specialist review…</div>}>
            <SpecialistReview
              state={state}
              thread={thread}
              bot={agent}
              initial={text}
              close={() => setTool(undefined)}
              action={action}
            />
          </Suspense>
        )}
        {tool === 'memory' && (
          <Suspense fallback={<div role="status">Loading chat memory…</div>}>
            <ChatMemory
              importMemory={() => {
                setTool(undefined)
                importMemory()
              }}
              state={state}
              thread={thread}
              trace={trace}
              close={() => setTool(undefined)}
              action={action}
              open={(id) => {
                setTool(undefined)
                select(thread.id, { id })
              }}
              draft={
                !thread.group &&
                !pending &&
                !listening &&
                !voicePrompt &&
                !text &&
                !files.length &&
                !replyTo &&
                !comparison &&
                !unconfirmedSend &&
                !model &&
                !openingDrafts
                  ? (value) => {
                      skipAutomaticSkills(true)
                      insertExcerpt(value)
                    }
                  : undefined
              }
            />
          </Suspense>
        )}
        {tool === 'calls' && !thread.group && (
          <Suspense fallback={<div role="status">Opening calls and meetings…</div>}>
            <CallPanel
              key={thread.id}
              state={state}
              threadId={thread.id}
              bot={agent}
              close={() => setTool(undefined)}
              connect={(slug: string) => {
                setTool(undefined)
                connect(slug === 'bland_ai' || slug === 'recallai' ? slug : 'integrations')
              }}
              insert={
                !appsBusy &&
                !text &&
                !files.length &&
                !replyTo &&
                !target &&
                !comparison &&
                !quoteRange &&
                !unconfirmedSend
                  ? (value: string) => {
                      insertExcerpt(value)
                    }
                  : undefined
              }
            />
          </Suspense>
        )}
        {tool === 'computer' && !thread.group && (
          <Suspense fallback={<div role="status">Opening computer…</div>}>
            <BotComputer
              bot={agent}
              count={state.bots.length}
              close={() => setTool(undefined)}
              browse={
                state.browserEnabled &&
                !pending &&
                !listening &&
                !voicePrompt &&
                !comparison &&
                !files.length &&
                !replyTo &&
                !text &&
                !openingDrafts &&
                !unconfirmedSend
                  ? () => {
                      setTool(undefined)
                      setText('/browse ')
                      requestAnimationFrame(() => field.current?.focus({ preventScroll: true }))
                    }
                  : undefined
              }
            />
          </Suspense>
        )}
        {tool === 'point' && (
          <Panel title="Point in chat" close={() => setTool(undefined)}>
            <input
              className="point-search"
              type="search"
              placeholder="Search messages"
              aria-label="Search messages"
              value={pointSearch}
              onChange={(e) => searchPoints(e.target.value)}
            />
            {rows
              .filter((m) => canReply(m) && m.text.toLowerCase().includes(pointSearch.toLowerCase()))
              .slice(-80)
              .reverse()
              .map((m) => (
                <div className="point-row" key={m.id}>
                  <button
                    onClick={() => {
                      setTool(undefined)
                      changeReply(m.id)
                    }}
                  >
                    <strong>
                      {m.botId ? (state.bots.find((b) => b.id === m.botId)?.name ?? 'Bot') : 'You'} ·{' '}
                      {clock(m.createdAt)}
                    </strong>
                    <span>{m.text.slice(0, 240)}</span>
                  </button>
                  <button
                    className="icon"
                    title="Quote a passage"
                    aria-label="Quote a passage"
                    onClick={() => {
                      setTool(undefined)
                      pick({ id: m.id })
                    }}
                  >
                    <TextQuote size={16} />
                  </button>
                </div>
              ))}
            <p className="point-empty">No matching messages</p>
          </Panel>
        )}
        {openQuestion && question && asker && (
          <Questions
            key={question.id}
            draft={text}
            message={question}
            bot={asker}
            action={action}
            answers={responses[question.id] ?? []}
            update={(next) => setResponses((prev) => ({ ...prev, [question.id]: next }))}
            close={() => setQuestionId('')}
          />
        )}
        {scheduled && (
          <Suspense fallback={<div role="status">Opening schedule…</div>}>
            <ScheduleMessage
              from={{
                ...scheduled,
                saved: () => {
                  const live = drafts.get(thread.id)
                  if (
                    live?.text === scheduled.text &&
                    !live.sending &&
                    !live.outgoing &&
                    !live.files?.length &&
                    !live.replyTo &&
                    !live.comparison &&
                    !live.model
                  ) {
                    drafts.update(thread.id)
                    setText('')
                  }
                },
              }}
              bot={agent}
              thread={thread}
              action={action}
              close={() => setScheduled(undefined)}
            />
          </Suspense>
        )}
        {picker && canReply(byId.get(picker.id)) && (
          <PassagePicker
            message={byId.get(picker.id)!}
            initial={picker.initial}
            close={() => pick(undefined)}
            apply={(range) => {
              changeReply(picker.id, range)
              pick(undefined)
            }}
          />
        )}
        {setup && (
          <CompareSetup
            name={agent.name}
            allowed={allowed}
            selected={comparison}
            providers={state.providers}
            close={() => configure(false)}
            discard={() => {
              setComparison(undefined)
              configure(false)
              requestAnimationFrame(() => field.current?.focus())
            }}
            apply={(next) => {
              setModel('')
              setComparison(next)
              configure(false)
              requestAnimationFrame(() => field.current?.focus())
            }}
          />
        )}
        {runs.get(gallery)?.comparison && (
          <CompareAnswers
            run={runs.get(gallery)!}
            messages={byId}
            question={requests.get(gallery)?.text || ''}
            close={() => reviewAnswers('')}
            canvas={
              pending || listening || voicePrompt
                ? undefined
                : (id) => {
                    reviewAnswers('')
                    editAnswer(id)
                  }
            }
            jump={(id) => {
              reviewAnswers('')
              select(thread.id, { id })
            }}
          />
        )}
        {canvasMessage && (
          <Suspense
            fallback={
              <div role="status" className="pill">
                Opening canvas…
              </div>
            }
          >
            <WritingCanvas
              csrf={state.csrf}
              key={canvasMessage.id}
              message={canvasMessage}
              recovery={canvases}
              close={() => editAnswer('')}
              canAttach={!pending && files.length < maxFiles}
              attach={(file: File) => {
                if (pending || !acceptsFile(file)) return false
                addFiles([file])
                return true
              }}
              insert={(value: string) => !pending && insertExcerpt(value)}
            />
          </Suspense>
        )}
        {slack && slack.botId && canReply(slack) && (
          <Suspense fallback={<div role="status">Opening Slack draft…</div>}>
            <SlackDraft source={slack.text} close={() => reviewSlack('')} />
          </Suspense>
        )}
        {mail && mailEligible(mail) && (
          <Suspense
            fallback={
              <div role="status" className="pill">
                Opening draft…
              </div>
            }
          >
            <GmailDraft
              key={mail.id}
              csrf={state.csrf}
              message={mail}
              close={() => reviewMail('')}
              connect={() => {
                reviewMail('')
                connect('integrations')
              }}
            />
          </Suspense>
        )}
        {viewed && (
          <Suspense
            fallback={
              <div role="status" className="rp-note">
                Loading task…
              </div>
            }
          >
            <TaskActivity
              key={viewed.id}
              state={state}
              run={viewed}
              action={action}
              edit={detail?.edit}
              select={(id, msg) => {
                inspect(undefined)
                select(id, msg ? { id: msg, fromPanel: true } : undefined)
                if (!msg) {
                  showPage(undefined)
                  requestAnimationFrame(() => bottom())
                }
              }}
              close={() => inspect(undefined)}
            />
          </Suspense>
        )}
        {tool === 'skills' && (
          <Suspense fallback={<div role="status">Opening skills…</div>}>
            <Skills
              skills={allSkills}
              action={action}
              {...skillChoice}
              close={() => setTool(undefined)}
              available={canUseSkill ? Math.max(0, 16000 - text.length - (text ? 2 : 0) - 92) : 0}
              apply={(selected) => {
                const skill = allSkills.find(
                  (s) => s.id === selected.id && s.revision === selected.revision && !s.archived,
                )
                if (!skill || !canUseSkill) return
                insertExcerpt('[Skill · ' + skill.name + ']\n' + skill.body)
              }}
            />
          </Suspense>
        )}
        {tool === 'tasks' && (
          <Suspense fallback={<div role="status">Opening team tasks…</div>}>
            <WorkBoard
              watch={watch}
              changeWatch={(next) => {
                setWatch(next)
                writeWatch(next)
              }}
              suggestion={suggestedTask}
              insert={
                !thread.group &&
                !pending &&
                !unconfirmedSend &&
                !files.length &&
                !text &&
                !replyTo &&
                !comparison &&
                !listening &&
                !voicePrompt
                  ? insertExcerpt
                  : undefined
              }
              csrf={state.csrf}
              thread={thread}
              agent={agent}
              action={action}
              ready={
                !thread.group &&
                agent.order.some((id) => state.providers[id]?.ready && !state.providers[id].quotaHold)
              }
              close={() => {
                suggestTask(undefined)
                setTool(undefined)
              }}
            />
          </Suspense>
        )}
        {(tool === 'voice' || tool === 'call') && !thread.group && (
          <Suspense
            fallback={
              <div role="status" className="pill">
                Opening voice mode…
              </div>
            }
          >
            <VoiceMode
              call={tool === 'call'}
              answerQuestions={setQuestionId}
              state={state}
              thread={thread}
              bot={agent}
              action={action}
              model={model || undefined}
              close={() => setTool(undefined)}
            />
          </Suspense>
        )}
        {tool === 'files' && (
          <Suspense
            fallback={
              <div role="status" className="pill">
                Opening files…
              </div>
            }
          >
            <ChatFiles
              initial={previewFile}
              state={state}
              thread={thread}
              close={() => setTool(undefined)}
              jump={(id) => {
                setTool(undefined)
                select(thread.id, { id, fromPanel: true })
              }}
            />
          </Suspense>
        )}
        {tool === 'documents' && (
          <Suspense fallback={<div role="status">Opening documents…</div>}>
            <Documents
              threadId={thread.id}
              csrf={state.csrf}
              recovery={canvases}
              close={() => setTool(undefined)}
              canAttach={!pending && files.length < maxFiles}
              attach={(file: File) => {
                if (pending || !acceptsFile(file)) return false
                addFiles([file])
                return true
              }}
              insert={(value: string) => !pending && insertExcerpt(value)}
            />
          </Suspense>
        )}
        {tool === 'document' && (
          <Suspense
            fallback={
              <div className="pill" role="status">
                Opening document…
              </div>
            }
          >
            <DocumentReader
              csrf={state.csrf}
              close={closeDocument}
              insert={insertExcerpt}
              remaining={Math.max(0, 16000 - text.length - (text ? 2 : 0))}
              files={documentFiles}
            />
          </Suspense>
        )}
        {tool === 'apps' && (
          <Suspense
            fallback={
              <div className="pill" role="status">
                Opening apps…
              </div>
            }
          >
            <FromApps
              csrf={state.csrf}
              initialSlug={appChoice?.slug}
              initialQuery={appChoice?.query}
              remaining={16000 - text.length - (text ? 2 : 0) - appIntro.length}
              close={closeApps}
              connect={() => {
                closeApps()
                connect('integrations')
              }}
              insert={(value: string) => {
                if (appsBusy || staleApp || !insertExcerpt(appIntro + value)) return false
                if (resumeTask) changeReply(resumeTask)
                chooseApp(undefined)
                return true
              }}
            />
          </Suspense>
        )}
        {tool === 'image' && photos && imageProvider && !connectionsOpen && (
          <Suspense fallback={<div role="status">Opening image review…</div>}>
            <ImageReview
              key={photoKey + imageProvider}
              source={photos}
              provider={imageProvider}
              retry={imageRetry}
              initial={text}
              resume={reviewDraft?.key === photoKey ? reviewDraft.question : undefined}
              allowed={allowed.includes(imageProvider)}
              state={state}
              close={() => {
                rememberQuestion(undefined)
                setTool(undefined)
              }}
              connect={(question) => {
                rememberQuestion({ key: photoKey, question })
                connect(imageProvider)
              }}
              send={(image) => void send(image)}
            />
          </Suspense>
        )}
        {tool === 'draw' && (
          <Sketch
            source={markupSource?.file}
            close={closeSketch}
            attach={(file) => {
              if (pending || !acceptsFile(file, markupSource?.key)) return false
              if (markupSource) {
                if (!files.some((item) => item.key === markupSource.key)) return false
                const replacement = { key: crypto.randomUUID(), file }
                setFiles((previous) =>
                  previous.map((item) => (item.key === markupSource.key ? replacement : item)),
                )
                setError('')
              } else addFiles([file])
              closeSketch()
              return true
            }}
          />
        )}
        {tool === 'record' && (
          <Recorder
            close={() => setTool(undefined)}
            attach={(file, transcript) => {
              if (pending || !acceptsFile(file) || (transcript && !insertExcerpt(transcript))) return false
              addFiles([file])
              return true
            }}
          />
        )}
        <header className="chat-head">
          <button
            className="icon mobile-only frost chat-back"
            aria-label="Conversations"
            aria-description={hasUnread ? 'Unread activity in another chat' : undefined}
            onClick={() => select('')}
          >
            <ArrowLeft size={18} />
            {hasUnread && <i className="dot" aria-hidden="true" />}
          </button>
          {!connected && (
            <button className="apps-link frost" onClick={() => connect()}>
              <span className="small-logos">
                {agent.order.map((id) => (
                  <i key={id}>
                    <ProviderLogo id={id} size={14} />
                  </i>
                ))}
              </span>
              Connect apps
            </button>
          )}
          {rows.some((row) => row.attachments?.length) && (
            <button
              className="icon frost quick-files"
              aria-label="Chat files"
              title="Chat files"
              disabled={listening || voicePrompt}
              onClick={() => openFiles()}
            >
              <Files size={17} />
            </button>
          )}
          <div className="who frost">
            <button
              className="who-avatar"
              aria-label={thread.group ? 'Members' : 'Bot settings'}
              onClick={chooseBot}
              title={thread.group ? 'Members' : 'Bot settings'}
            >
              <Portrait thread={thread} bots={members} size={22} />
            </button>
            <button
              className="who-toggle"
              id="details-toggle"
              aria-controls={detailsOpen ? 'chat-details' : undefined}
              aria-expanded={detailsOpen}
              aria-label={thread.group ? 'Group details' : 'Bot details'}
              title={thread.title}
              onClick={() => changeDetails(!detailsOpen)}
            >
              <strong>{thread.title}</strong>
              <ChevronDown size={14} />
            </button>
          </div>
          <div className="head-end">
            <button
              className="icon frost"
              aria-label={thread.group ? 'Shared computer' : 'Bot computer'}
              title={thread.group ? 'Shared computer' : agent.name + ' · Bot computer'}
              onClick={() => (thread.group ? connect('computer') : openComputer())}
            >
              <Monitor size={17} />
            </button>
            <Popup
              label="Chat tools"
              side="bottom"
              className="icon frost"
              button={copyId === 'url' ? <Check size={18} /> : <MoreHorizontal size={17} />}
            >
              <Menu.Item onClick={() => copy(location.origin + chatPath(thread.id), 'url')}>
                <Link2 />
                Copy private link
              </Menu.Item>
              <Menu.Item onClick={find}>
                <Search />
                Find in chat
              </Menu.Item>
              <Menu.Item disabled={listening || voicePrompt} onClick={() => openFiles()}>
                <Files /> Chat files
              </Menu.Item>
              <Menu.Item disabled={!rows.length} onClick={() => download(thread, rows, state.bots)}>
                <Download />
                Export conversation
              </Menu.Item>
              <Menu.Item disabled={!rows.length} onClick={() => chooseMessage(true)}>
                <MoreHorizontal />
                Message tools
              </Menu.Item>
              <Menu.Separator />
              <Menu.Item
                disabled={pending || files.length >= maxFiles || listening || voicePrompt}
                onClick={() => draw()}
              >
                <PencilLine />
                Draw
              </Menu.Item>
              <Menu.Item
                disabled={pending || files.length >= maxFiles || listening || voicePrompt}
                onClick={() => setTool('record')}
              >
                <Mic />
                Record voice note
              </Menu.Item>
              {!thread.group && (
                <Menu.Item disabled={pending || listening || voicePrompt} onClick={() => setTool('voice')}>
                  <Headphones />
                  Voice mode
                </Menu.Item>
              )}
              <Menu.Item disabled={pending || listening} onClick={() => setTool('documents')}>
                <FilePenLine /> Documents
              </Menu.Item>
              <Menu.Item disabled={pending || listening} onClick={() => setTool('document')}>
                <BookOpenText />
                Read a document
              </Menu.Item>
              {state.browserEnabled && !thread.group && (
                <Menu.Item
                  disabled={
                    pending ||
                    listening ||
                    voicePrompt ||
                    !!comparison ||
                    !!files.length ||
                    !!replyTo ||
                    !!text.trim()
                  }
                  onClick={() => {
                    setText('/browse ')
                    requestAnimationFrame(() => field.current?.focus({ preventScroll: true }))
                  }}
                >
                  <Globe /> Read a public page
                </Menu.Item>
              )}
              {state.ownComputer?.linked && (
                <Menu.Item
                  disabled={pending || listening || voicePrompt || !!comparison || !!text.trim()}
                  onClick={() => {
                    setText('Use Noka to ')
                    requestAnimationFrame(() => field.current?.focus({ preventScroll: true }))
                  }}
                >
                  <MousePointer2 /> Use my computer
                </Menu.Item>
              )}
              {state.vaultEnabled && (
                <Menu.Item disabled={pending || listening} onClick={() => setVault({})}>
                  <LockKeyhole /> Shared vault
                </Menu.Item>
              )}
              {state.skills && (
                <Menu.Item disabled={!canUseSkill} onClick={() => openSkills()}>
                  <BookOpenCheck />
                  Skills
                </Menu.Item>
              )}
              {!thread.group && (
                <Menu.Item
                  disabled={pending || listening || voicePrompt}
                  onClick={() => setTool('specialists')}
                >
                  <UsersRound /> Ask specialists
                </Menu.Item>
              )}
              <Menu.Item disabled={pending || listening || voicePrompt} onClick={() => setTool('tasks')}>
                <ListChecks />
                Team tasks
              </Menu.Item>
              <Menu.Item
                disabled={pending || listening || voicePrompt}
                onClick={() => {
                  chooseTrace(undefined)
                  setTool('memory')
                }}
              >
                <History /> Chat memory
              </Menu.Item>
              {!thread.group && (
                <Menu.Item disabled={pending || listening || voicePrompt} onClick={() => setTool('calls')}>
                  <PhoneOutgoing /> Calls and meetings
                </Menu.Item>
              )}
              <Menu.Item disabled={appsBusy} onClick={() => openApps()}>
                <FolderInput />
                Add from apps
              </Menu.Item>
              <Menu.Item onClick={() => connect()}>
                <Blocks />
                Connect apps
              </Menu.Item>
              <Menu.Item onClick={() => connect('computer')}>
                <Monitor />
                Shared computer
              </Menu.Item>
              <Menu.Separator />
              {!thread.group && (
                <Menu.Item disabled={!canSchedule} onClick={scheduleDraft} aria-label="Schedule message">
                  <CalendarClock />
                  {canSchedule
                    ? 'Schedule message'
                    : unconfirmedSend
                      ? 'Check previous send'
                      : text.trim().length > 4000
                        ? 'Schedule · 4,000 characters max'
                        : comparison || model
                          ? 'Schedule · Use default model'
                          : 'Schedule · Plain text only'}
                </Menu.Item>
              )}
              {!thread.group && (
                <Menu.Item onClick={() => routines()}>
                  <CalendarClock />
                  Routines
                </Menu.Item>
              )}
              <Menu.Item onClick={settings}>
                <Settings2 />
                Settings
              </Menu.Item>
            </Popup>
          </div>
        </header>
        <div
          className="stream"
          ref={list}
          onScroll={(e) => {
            const el = e.currentTarget
            // A scroll event queued by bottom() can arrive after a decoded
            // attachment has enlarged the transcript, before the resize observer.
            // A reader scrolling up moves away from the previous offset.
            const distance = el.scrollHeight - el.clientHeight - el.scrollTop
            if (
              !focus &&
              follow.current &&
              end === rows.length &&
              distance > 1 &&
              el.scrollTop >= lastBottom.current - 1
            ) {
              bottom()
              return
            }
            follow.current = end === rows.length && distance <= 1
            if (follow.current) lastBottom.current = el.scrollTop
            // Hold the start of the visible batch while new turns arrive.
            else if (!range && !focus) showPage({ first, focus })
            promptJump((old) => (follow.current ? '' : old || 'Jump to latest'))
          }}
        >
          {!rows.length ? (
            <div className="intro">
              <Portrait thread={thread} bots={members} size={60} />
              <h1>{thread.title}</h1>
              <p>
                {thread.group
                  ? 'Mention a bot or use @everyone.'
                  : connected
                    ? 'Send a message to start the conversation.'
                    : 'Connect a subscription to start chatting.'}
              </p>
              {!connected ? (
                <button className="pill primary" onClick={() => connect()}>
                  <Blocks size={16} />
                  Connect apps
                </button>
              ) : (
                <button className="pill" onClick={chooseBot}>
                  {thread.group ? 'View members' : 'Bot settings'}
                </button>
              )}
            </div>
          ) : (
            <div className="transcript" role="log" aria-label="Messages">
              {first > 0 && (
                <button className="pill history-page" onClick={earlier}>
                  Earlier messages
                </button>
              )}
              {visibleRows.map((m, i) => {
                const own = !m.botId
                const bot = state.bots.find((b) => b.id === m.botId)
                const before = visibleRows[i - 1]
                const separate =
                  !before ||
                  labelDate(before.createdAt) !== labelDate(m.createdAt) ||
                  m.createdAt - before.createdAt > 60 * 60 * 1000
                const run = runs.get(m.runId)
                const excludedSource = run?.blockedBy ? requests.get(run.blockedBy) : undefined
                const plan = run?.comparison
                const summary = plan?.final === m.id
                const recipient = run?.imageProvider ?? 'chatgpt'
                const available = run?.visual ? state.providers[recipient].ready : connected
                const provider = run?.visual
                  ? recipient
                  : (m.provider ?? (summary ? plan?.writer : plan?.answers.find((a) => a.id === m.id)?.model))
                const cont = before?.botId === m.botId && !separate && m.createdAt - before.createdAt < 180000
                const detail = plan || (m.route && m.route.length > 1)
                const typing = m.status === 'working'
                const peer = state.bots.find((b) => b.id === (m.handoffTo ?? m.handoffFrom))
                const routed = !!(
                  peer ||
                  (bot && (thread.group || !thread.botIds.includes(bot.id))) ||
                  m.formerBotName ||
                  (bot && before?.handoffFrom)
                )
                const showRoute = !typing && !own && routed && (!cont || !!peer || !!before?.handoffTo)
                const original = own && run?.revisionOf ? requests.get(run.revisionOf) : undefined
                const pause = m.status === 'paused' && run?.status === 'paused'
                const selected = focus?.id === m.id
                const document = isPage(m, requests.get(m.runId))
                const inline = inlinePages.has(m.id) || !!(selected && focus?.pattern)
                const compact = document && !inline
                const quoted = own && m.context?.length === 1 ? m.context[0] : undefined
                const evidence = m.context?.map((id) => byId.get(id)).filter((row) => !!row)
                return (
                  <div className={'turn' + (cont && !showRoute ? ' continuation' : '')} key={m.id}>
                    {separate && (
                      <div className="day">
                        {labelDate(m.createdAt)}
                        <span>{clock(m.createdAt)}</span>
                      </div>
                    )}
                    {showRoute && (
                      <div className="message-route">
                        Message from
                        {bot && <Avatar bot={bot} size={16} />}
                        <bdi>{bot?.name ?? m.formerBotName ?? 'Bot'}</bdi>
                        {peer && (
                          <>
                            to
                            <Avatar bot={peer} size={16} />
                            <bdi>{peer.name}</bdi>
                          </>
                        )}
                      </div>
                    )}
                    <article
                      className={
                        own ? 'mine' : typing ? 'theirs is-typing' : compact ? 'theirs is-page' : 'theirs'
                      }
                      title={clock(m.createdAt)}
                      ref={selected ? focusedMessage : undefined}
                      aria-current={selected ? 'location' : undefined}
                      tabIndex={selected ? -1 : undefined}
                    >
                      <div
                        className="bubble"
                        onPointerDown={(e) => {
                          selecting.current = window.getSelection()?.isCollapsed === false
                          selectedText.current = { id: m.id, initial: selectedPassage(e.currentTarget, m) }
                        }}
                        onClick={(e) => showActions(e, m)}
                        onContextMenu={(e) => showActions(e, m)}
                      >
                        {m.botRemoval && (
                          <button type="button" className="pill" onClick={() => void confirmRemoval(m)}>
                            Delete {m.botRemoval.name}
                          </button>
                        )}
                        {original && (
                          <button
                            className="receipt original-request"
                            onClick={() => select(original.threadId, { id: original.id })}
                          >
                            <History size={13} />
                            View previous request
                          </button>
                        )}
                        {own && plan && (
                          <button
                            className="receipt original-request compare-open"
                            aria-label="Compare answers"
                            onClick={() => reviewAnswers(m.runId)}
                          >
                            <Columns2 size={14} /> Compare {plan.models.length} answers{' '}
                            <ChevronRight size={13} />
                          </button>
                        )}
                        {provider && !typing && detail && (
                          <button
                            className="receipt"
                            onClick={() => inspect({ id: m.runId })}
                            title={names[provider] + ' · Task activity'}
                            aria-label={
                              m.route && m.route.length > 1
                                ? 'Models used'
                                : 'Task activity · ' + names[provider]
                            }
                          >
                            {m.route && m.route.length > 1 ? (
                              m.route.map((id) => names[id]).join(' → ')
                            ) : (
                              <>
                                <ProviderLogo id={provider} size={13} />
                                {summary && 'Synthesis · '}
                                {names[provider]}
                              </>
                            )}
                            <ChevronRight size={12} />
                          </button>
                        )}
                        {quoted && quote(quoted, false, m.quoteRange, m.runId)}
                        {own && run?.boardTask && (
                          <div className="recall-status project-receipt">
                            <ListChecks size={14} />
                            <button onClick={() => setTool('tasks')}>Team tasks</button>
                            <span>
                              {run.boardTask.sync === 'synced'
                                ? run.status === 'done'
                                  ? 'Sent for review'
                                  : 'Marked blocked'
                                : run.boardTask.sync === 'check' ||
                                    ['done', 'stopped', 'error'].includes(run.status)
                                  ? 'Check task status'
                                  : run.status === 'paused'
                                    ? 'Paused'
                                    : run.boardTask.started
                                      ? 'Working'
                                      : 'Checking assignment'}
                            </span>
                          </div>
                        )}
                        {run?.visual && m.attachments?.length ? (
                          <div className="recall-status">
                            <ScanEye size={14} />
                            Image request · {names[recipient]} only
                          </div>
                        ) : null}
                        {!!m.attachments?.length && (
                          <SharedFiles
                            items={m.attachments}
                            preview={listening || voicePrompt ? undefined : openFiles}
                          />
                        )}
                        {document && (
                          <div className="page-tile">
                            <button
                              type="button"
                              className="chat-page-card"
                              aria-label={'Open page · ' + pageTitle(m.text)}
                              title={pageTitle(m.text)}
                              onClick={() => openPage(m.id)}
                            >
                              <span className="page-glyph" aria-hidden="true" />
                              <span>
                                <strong dir="auto">{pageTitle(m.text)}</strong>
                                <small>Page · {fileSize(new Blob([m.text]).size)}</small>
                              </span>
                            </button>
                            <button
                              type="button"
                              className="icon"
                              aria-label={inline ? 'Collapse page in chat' : 'Read page in chat'}
                              title={inline ? 'Collapse page in chat' : 'Read page in chat'}
                              aria-expanded={inline}
                              disabled={!!(selected && focus?.pattern)}
                              onClick={() =>
                                setInlinePages((old) => {
                                  const next = new Set(old)
                                  if (inline) next.delete(m.id)
                                  else next.add(m.id)
                                  return next
                                })
                              }
                            >
                              <ChevronDown size={15} />
                            </button>
                          </div>
                        )}
                        {typing && m.progress?.phase === 'computer' ? (
                          <UsingComputer
                            message={m}
                            name={bot?.name ?? 'A bot'}
                            stop={() => void act('stop', m.runId)}
                            resume={() => action({ type: 'continueComputer', runId: m.runId })}
                          />
                        ) : typing ? (
                          <Working message={m} bot={bot} inspect={() => inspect({ id: m.runId })} />
                        ) : compact ? null : (
                          <div className="msg">
                            {pause && run.retiredSource ? (
                              'This task used an earlier shared source. Stop it and start a new request.'
                            ) : pause &&
                              m.text === 'No subscription available. Check your accounts or resume later.' ? (
                              (plan || run?.visual) && provider ? (
                                state.providers[provider].ready ? (
                                  'Resume to retry ' + names[provider] + '.'
                                ) : (
                                  'Connect ' + names[provider] + ' and resume for this answer.'
                                )
                              ) : connected ? (
                                'Subscription connected. Resume to get a reply.'
                              ) : (
                                'Connect a subscription so ' + (bot?.name || 'your bot') + ' can reply.'
                              )
                            ) : !own && m.status === 'done' ? (
                              <Answer
                                sender={m.botId ?? undefined}
                                text={
                                  m.handoffTo && peer && m.text.startsWith('@' + peer.name + ' ') && !selected
                                    ? m.text.slice(peer.name.length + 2)
                                    : m.text
                                }
                                pattern={selected ? focus?.pattern : undefined}
                              />
                            ) : selected ? (
                              highlight(m.text, focus.pattern)
                            ) : own ? (
                              <Mentions text={m.text} />
                            ) : (
                              m.text
                            )}
                          </div>
                        )}
                        {m.avatarReview && (
                          <ChatAvatar plan={m.avatarReview} id={m.id} action={action} bots={state.bots} />
                        )}
                        {m.status === 'done' && (
                          <MessageReactions
                            message={m}
                            bots={state.bots}
                            action={action}
                            open={reactionId === m.id}
                            close={() => reactTo('')}
                          />
                        )}
                        {!thread.group && !own && m.appRequest && canReply(m) && (
                          <AppRequest
                            slug={m.appRequest}
                            messageId={m.id}
                            disabled={appsBusy}
                            open={openApps}
                          />
                        )}
                        {m.clarification && canReply(m) && (
                          <QuestionButton
                            answer={
                              m.clarification.answeredBy
                                ? requests.get(m.clarification.answeredBy)?.text
                                : undefined
                            }
                            message={m}
                            open={() => {
                              const answered = m.clarification?.answeredBy
                              if (answered) {
                                const request = requests.get(answered)
                                if (request) select(thread.id, { id: request.id })
                              } else setQuestionId(m.id)
                            }}
                          />
                        )}
                        {m.draftState && mailEligible(m) && (
                          <button className="recall-link" onClick={() => reviewMail(m.id)}>
                            <Mail size={14} />
                            {m.draftState === 'saved'
                              ? 'Gmail draft saved'
                              : m.draftState === 'saving'
                                ? 'Saving draft…'
                                : 'Check Gmail draft'}
                            <ChevronRight size={13} />
                          </button>
                        )}
                        {!quoted && m.status === 'done' && !!evidence?.length && (
                          <Popup
                            className="recall-link"
                            variant="recall-sources"
                            label="Earlier messages in context"
                            align="start"
                            button={
                              <>
                                <History size={14} />
                                {evidence.length} earlier {evidence.length === 1 ? 'message' : 'messages'}
                                <ChevronDown size={13} />
                              </>
                            }
                          >
                            <div className="recall-title">Earlier messages shared with the bot</div>
                            {evidence.map((source) => (
                              <Menu.Item key={source.id} onClick={() => select(thread.id, { id: source.id })}>
                                <span>
                                  <small>
                                    {labelDate(source.createdAt)} · {clock(source.createdAt)}
                                  </small>
                                  <span>{source.text}</span>
                                </span>
                                <ChevronRight size={14} />
                              </Menu.Item>
                            ))}
                          </Popup>
                        )}
                        {pause && (
                          <div className="ops">
                            {!run.retiredSource && !available && (
                              <button
                                className="pill primary"
                                onClick={() => connect(run.visual ? recipient : undefined)}
                              >
                                {run.visual ? 'Connect ' + names[recipient] : 'Connect subscription'}
                              </button>
                            )}
                            {!run.retiredSource && (
                              <button
                                className={'pill' + (available ? ' primary' : '')}
                                disabled={run.visual && !available}
                                onClick={() => act('resume', run.id)}
                              >
                                {run.visual ? 'Resume image with ' + names[recipient] : 'Resume'}
                              </button>
                            )}
                            <button className="pill" onClick={() => act('stop', run.id)}>
                              Stop
                            </button>
                          </div>
                        )}
                        {!own && failedTurn.get(m.runId) === m.id && canSendAgain(m.runId) && (
                          <div className="ops">
                            <button
                              className="pill"
                              disabled={resendBusy}
                              onClick={() => void sendAgain(m.runId)}
                            >
                              <RotateCw size={15} />
                              Send again
                            </button>
                          </div>
                        )}
                      </div>
                      {inlineTask?.id === m.id && (
                        <div className="typing-tools">
                          {singleTask && (
                            <button
                              type="button"
                              className="icon"
                              aria-label="Stop task"
                              title="Stop task"
                              onClick={() => act('stop', singleTask.run.id)}
                            >
                              <Square size={11} fill="currentColor" />
                            </button>
                          )}
                          <button
                            type="button"
                            className="icon"
                            aria-label="Current tasks"
                            title="Current tasks"
                            aria-haspopup="dialog"
                            onClick={() => showTasks(true)}
                          >
                            <ListChecks size={15} />
                          </button>
                        </div>
                      )}
                      {!typing && (m.text || m.attachments?.length) && (
                        <>
                          <div className="message-controls">
                            <Menu.Trigger
                              handle={quickMenu}
                              payload={{ message: m, compact: false }}
                              id={'quick-' + m.id}
                              className="icon"
                              title="React"
                              aria-label="React"
                            >
                              <SmilePlus size={15} />
                            </Menu.Trigger>
                            <button
                              className="icon"
                              disabled={!canReply(m) || pending}
                              title="Reply"
                              aria-label="Reply"
                              onClick={() => changeReply(m.id)}
                            >
                              <Reply size={15} />
                            </button>
                            <Menu.Trigger
                              handle={quickMenu}
                              payload={{ message: m, compact: true }}
                              className="icon"
                              title="More"
                              aria-label="More message options"
                            >
                              {copyId === m.id ? <Check size={15} /> : <MoreHorizontal size={15} />}
                            </Menu.Trigger>
                          </div>
                          <Menu.Trigger
                            handle={messageMenu}
                            payload={m}
                            onPointerDownCapture={(e) => {
                              selectedText.current = {
                                id: m.id,
                                initial: selectedPassage(e.currentTarget, m),
                              }
                            }}
                            className="icon message-tools"
                            id={'tools-' + m.id}
                            title="Message actions"
                            aria-label={copyId === m.id ? 'Copied' : 'Message actions'}
                          >
                            {copyId === m.id ? <Check size={16} /> : <Settings2 size={16} />}
                          </Menu.Trigger>
                        </>
                      )}
                    </article>
                    {lastInRun.get(m.runId) === m.id && run?.recallBlocked && (
                      <div className="recall-status">
                        <EyeOff size={13} />
                        {run.retiredSource
                          ? 'Earlier shared content stays out of recall'
                          : 'A source exchange is excluded from recall'}
                        {excludedSource && excludedSource.threadId === thread.id && (
                          <button onClick={() => select(thread.id, { id: excludedSource.id })}>
                            Show source
                          </button>
                        )}
                      </div>
                    )}
                    {lastInRun.get(m.runId) === m.id && run?.excluded && (
                      <div className="recall-status" role="status">
                        <EyeOff size={13} /> Exchange excluded from recall
                        {!run.retiredSource && ['done', 'stopped', 'error'].includes(run.status) && (
                          <button onClick={() => act('setRecall', m.runId, false)}>Restore</button>
                        )}
                      </div>
                    )}
                    {lastInRun.get(m.runId) === m.id &&
                      [...(related.get(m.runId) ?? [])].map((id) => (
                        <button className="handoff" key={id} onClick={() => select(id)}>
                          <Users size={14} />
                          Open {state.threads.find((t) => t.id === id)?.title}
                          <ChevronRight size={14} />
                        </button>
                      ))}
                  </div>
                )
              })}
              {end < rows.length && (
                <button
                  className="pill history-page"
                  onClick={() =>
                    showPage({ focus, first, end: end + batch >= rows.length ? undefined : end + batch })
                  }
                >
                  Later messages
                </button>
              )}
            </div>
          )}
        </div>
        {advanced && (
          <button className="pill choose-message" onClick={() => chooseMessage(false)}>
            Select a message for more tools · Cancel
          </button>
        )}
        <Menu.Root
          handle={quickMenu}
          modal={false}
          onOpenChange={(open) => {
            if (!open) positionMenu(undefined)
          }}
        >
          {({ payload }) => {
            const m = payload && byId.get(payload.message.id)
            if (!m || !payload) return null
            const value = m.text || m.attachments?.map((a) => a.name).join('\n') || ''
            return (
              <Menu.Portal>
                <Menu.Positioner
                  anchor={menuPoint}
                  side={menuPoint ? 'bottom' : 'top'}
                  align={menuPoint ? 'start' : 'center'}
                  sideOffset={5}
                  collisionPadding={10}
                  className="menu-pos"
                >
                  <Menu.Popup className="menu quick-actions">
                    {!payload.compact && (
                      <>
                        {m.status === 'done' && (
                          <>
                            <div className="quick-reactions">
                              {['👍', '👎', '❤️', '😂', '🎉'].map((emoji) => (
                                <Menu.Item
                                  key={emoji}
                                  aria-label={'React ' + emoji}
                                  disabled={pending}
                                  onClick={() => void quickReact(m, emoji)}
                                >
                                  {emoji}
                                </Menu.Item>
                              ))}
                              <Menu.Item
                                aria-label="More reactions"
                                disabled={pending}
                                onClick={() => reactTo(m.id)}
                              >
                                <SmilePlus />
                              </Menu.Item>
                            </div>
                            <Menu.Separator />
                          </>
                        )}
                        <Menu.Item disabled={!canReply(m) || pending} onClick={() => changeReply(m.id)}>
                          <Reply />
                          Reply
                        </Menu.Item>
                      </>
                    )}
                    <Menu.Item disabled={!value} onClick={() => copy(value, m.id)}>
                      <Copy />
                      Copy
                    </Menu.Item>
                    <Menu.Item
                      disabled={!supported || !m.text || listening || voicePrompt}
                      onClick={() => read(m.text, undefined, m.botId ?? undefined)}
                    >
                      <Volume2 />
                      Read Aloud
                    </Menu.Item>
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            )
          }}
        </Menu.Root>
        <Menu.Root handle={messageMenu} modal={false}>
          {({ payload: m }) =>
            m && (
              <Menu.Portal>
                <Menu.Positioner side="top" sideOffset={6} collisionPadding={10} className="menu-pos">
                  <Menu.Popup className="menu rg-message-actions">
                    {canReply(byId.get(m.id)) && (
                      <Menu.Item disabled={pending} onClick={() => changeReply(m.id)}>
                        <Reply />
                        Reply
                      </Menu.Item>
                    )}
                    {canReply(byId.get(m.id)) && (
                      <Menu.Item
                        disabled={pending || listening || voicePrompt}
                        onClick={() => {
                          pick({
                            id: m.id,
                            initial:
                              selectedText.current?.id === m.id ? selectedText.current.initial : undefined,
                          })
                          selectedText.current = undefined
                        }}
                      >
                        <TextQuote />
                        Quote a passage
                      </Menu.Item>
                    )}
                    {m.status === 'done' && (
                      <Menu.Item disabled={pending || listening || voicePrompt} onClick={() => reactTo(m.id)}>
                        <SmilePlus /> React
                      </Menu.Item>
                    )}
                    {m.text && (
                      <Menu.Item onClick={() => copy(m.text, m.id)}>
                        <Copy />
                        Copy message
                      </Menu.Item>
                    )}
                    <Menu.Item onClick={() => copy(location.origin + chatPath(thread.id, m.id), m.id)}>
                      <Link2 />
                      Copy private message link
                    </Menu.Item>
                    {m.botId && m.status === 'done' && m.text && supported && (
                      <Menu.Item
                        disabled={listening || voicePrompt}
                        onClick={() => read(m.text, undefined, m.botId ?? undefined)}
                      >
                        <Volume2 />
                        Read aloud
                      </Menu.Item>
                    )}
                    {m.status === 'done' && m.text.trim() && (
                      <Menu.Item
                        disabled={pending || listening || voicePrompt}
                        onClick={() => editAnswer(m.id)}
                      >
                        <FilePenLine />
                        Open in canvas
                      </Menu.Item>
                    )}
                    {canOpenPage(m) && (
                      <Menu.Item onClick={() => openPage(m.id)}>
                        <BookOpenText /> Open as page
                      </Menu.Item>
                    )}
                    {m.status === 'done' && m.text.trim() && state.skills && (
                      <Menu.Item
                        disabled={!canUseSkill || m.text.length > 12000}
                        onClick={() => openSkills({ source: m.text })}
                      >
                        <BookOpenCheck />
                        {m.text.length > 12000 ? 'Skill · 12,000 characters max' : 'Save as skill'}
                      </Menu.Item>
                    )}
                    {m.botId && canReply(m) && (
                      <Menu.Item disabled={listening || voicePrompt} onClick={() => reviewSlack(m.id)}>
                        <FilePenLine /> Draft for Slack
                      </Menu.Item>
                    )}
                    {mailEligible(m) && (
                      <Menu.Item disabled={listening || voicePrompt} onClick={() => reviewMail(m.id)}>
                        <Mail />
                        {m.draftState ? 'Gmail draft receipt' : 'Create Gmail draft'}
                      </Menu.Item>
                    )}
                    {m.botId &&
                      m.status === 'done' &&
                      !runs.get(m.runId)?.boardTask &&
                      !runs.get(m.runId)?.visual && (
                        <Menu.Item
                          onClick={() => {
                            chooseTrace(m.id)
                            setTool('memory')
                          }}
                        >
                          <History /> Chat memory sources
                        </Menu.Item>
                      )}
                    {requests.has(m.runId) && !runs.get(m.runId)?.importedNote && (
                      <Menu.Item onClick={() => inspect({ id: m.runId })}>
                        <Activity />
                        Task activity
                      </Menu.Item>
                    )}
                    {requests.has(m.runId) &&
                      !runs.get(m.runId)?.importedNote &&
                      runs.get(m.runId)?.status === 'done' &&
                      !runs.get(m.runId)?.boardTask &&
                      !runs.get(m.runId)?.excluded &&
                      !runs.get(m.runId)?.recallBlocked &&
                      !runs.get(m.runId)?.retiredSource &&
                      runs.get(m.runId)?.threadId === thread.id && (
                        <Menu.Item
                          disabled={pending}
                          onClick={() => inspect({ id: m.runId, edit: m.botId || 'owner' })}
                        >
                          {m.botId ? (
                            <>
                              <RefreshCw />
                              Try another answer
                            </>
                          ) : (
                            <>
                              <PencilLine />
                              Edit and resend
                            </>
                          )}
                        </Menu.Item>
                      )}
                    {!m.botId && canSendAgain(m.runId) && (
                      <Menu.Item disabled={resendBusy} onClick={() => void sendAgain(m.runId)}>
                        <RotateCw />
                        Send again
                      </Menu.Item>
                    )}
                    {!runs.get(m.runId)?.retiredSource &&
                      ['done', 'stopped', 'error'].includes(runs.get(m.runId)?.status ?? '') && (
                        <Menu.Item onClick={() => act('setRecall', m.runId, !runs.get(m.runId)?.excluded)}>
                          {runs.get(m.runId)?.excluded ? <History /> : <EyeOff />}
                          {runs.get(m.runId)?.excluded
                            ? 'Restore exchange to recall'
                            : 'Exclude exchange from recall'}
                        </Menu.Item>
                      )}
                  </Menu.Popup>
                </Menu.Positioner>
              </Menu.Portal>
            )
          }
        </Menu.Root>
        <footer className="send-area">
          {jump && (!focus || byId.has(focus.id)) && (
            <button
              className="jump"
              onClick={() => {
                showPage(undefined)
                if (focus) select(thread.id)
                bottom()
              }}
            >
              <ArrowDown size={15} />
              {jump}
            </button>
          )}
          <div className="send-extras" ref={extras}>
            {!appsBusy && !thread.group && !tool && !comparison && !files.length && text.trim() && (
              <AppHint draft={text} open={openApps} />
            )}
            {watch &&
              !tool &&
              !pending &&
              !voicePrompt &&
              !listening &&
              !thread.group &&
              text.trim().length >= 5 && (
                <TaskHints
                  watch={watch}
                  csrf={state.csrf}
                  draft={previewText}
                  open={(item) => {
                    suggestTask(item)
                    setTool('tasks')
                  }}
                />
              )}
            {reminder && !openQuestion && (
              <button
                className="rg-reminder"
                type="button"
                disabled={pending || listening || voicePrompt}
                onClick={() => setQuestionId(reminder.id)}
              >
                <span>Still needs an answer</span>
                <bdi>{reminder.clarification?.questions[0]?.question}</bdi>
                <ChevronRight size={14} />
              </button>
            )}
            {prefs.previewMarkdown && text.trim() && previewText.trim() && !listening && (
              <div className="rg-draft-preview" role="region" aria-label="Markdown preview">
                <strong>Preview</strong>
                <Answer text={previewText} />
              </div>
            )}
            {focus && !byId.has(focus.id) && (
              <p className="compose-error" role="status">
                This message is no longer available.
                <button aria-label="Dismiss" onClick={() => select(thread.id)}>
                  <X size={14} />
                </button>
              </p>
            )}
            {state.storage?.state === 'low' && (
              <div className="storage" role="status">
                Low storage on the chat server. Less than 5 GiB free.
              </div>
            )}
            {state.storage?.state === 'critical' && (
              <div className="storage" role="alert">
                Free up space on the chat server to start more work.
              </div>
            )}
            <CurrentTasks
              open={tasksOpen}
              show={showTasks}
              single={singleTask}
              inline={!!inlineTask}
              group={currentTasks}
              state={state}
              thread={thread}
              inspect={(id) => inspect({ id })}
              jump={(id) => select(thread.id, { id, fromPanel: true })}
              stop={(id) => act('stop', id)}
            />
            {error && (
              <p className="compose-error" role="alert">
                {error}
                <button aria-label="Dismiss error" onClick={() => setError('')}>
                  <X size={14} />
                </button>
              </p>
            )}
            {openingDrafts && (!!text || !!files.length) && (
              <div className="dr-strip" role="status">
                <span className="dr-saved">
                  <LoaderCircle size={13} className="spin" /> Opening drafts…
                </span>
              </div>
            )}
            {(savingSecret || vaultNotice) && (
              <div className="vault-receipt" role="status">
                <LockKeyhole size={14} />
                <span>{savingSecret ? 'Saving privately to Vault…' : vaultNotice}</span>
                {!savingSecret && (
                  <button
                    type="button"
                    className="icon"
                    aria-label="Dismiss vault receipt"
                    onClick={() => receipt('')}
                  >
                    <X size={14} />
                  </button>
                )}
              </div>
            )}
            <DraftNotice
              book={drafts}
              thread={thread}
              occupied={!!text || !!files.length || !!replyTo || pending || listening || voicePrompt}
              apply={(saved, quiet) => {
                skipAutomaticSkills(!!saved.skipSkills)
                setText(saved.text)
                setFiles(saved.files || [])
                setReplyTo(saved.replyTo)
                setQuoteRange(saved.quoteRange)
                choose(saved.target)
                setModel(saved.model)
                setComparison(saved.comparison)
                outgoing.current = saved.outgoing
                setError('')
                // A draft put back on arrival must not pull focus or a keyboard.
                if (!quiet) requestAnimationFrame(() => field.current?.focus())
              }}
            />
            {player}
            {listening && (
              <div className="voice-notice listening-now" role="status">
                <Mic size={17} />
                <span>{heard ? '“' + heard + '”' : 'Listening… speak now'}</span>
                <button type="button" className="pill" onClick={dictate}>
                  Done
                </button>
              </div>
            )}
            {voicePrompt && (
              <div className="voice-notice">
                <Mic size={17} />
                <span>Use browser dictation? Audio may be processed by your browser’s speech service.</span>
                <button className="pill primary" onClick={dictate}>
                  Start
                </button>
                <button className="icon" aria-label="Cancel" onClick={() => askVoice(false)}>
                  <X size={16} />
                </button>
              </div>
            )}
            <input
              hidden
              type="file"
              aria-label="Choose attachments"
              multiple
              ref={uploader}
              onChange={(e) => {
                addFiles(Array.from(e.target.files ?? []))
                e.target.value = ''
              }}
            />
            {!!files.length && (
              <PendingFiles
                files={files}
                pending={pending}
                markup={listening ? undefined : draw}
                read={
                  listening
                    ? undefined
                    : (file) => {
                        readDocuments([file])
                        setTool('document')
                      }
                }
                reviewBatch={
                  listening || voicePrompt || openingDrafts || unconfirmedSend
                    ? undefined
                    : () => {
                        readDocuments(files.map(({ file }) => file))
                        setTool('document')
                      }
                }
                progress={pending ? uploaded : undefined}
                clear={() => {
                  setFiles([])
                  setError('')
                }}
                remove={(key) => {
                  setFiles(files.filter((f) => f.key !== key))
                  setError('')
                }}
              />
            )}
            {canReviewImage && !pending && (
              <div className="image-actions">
                <button
                  type="button"
                  className="schedule-hint iq-action"
                  disabled={openingDrafts}
                  onClick={reviewImages}
                  aria-label={files.length > 1 ? 'Ask about images' : 'Ask about image'}
                >
                  <ScanEye size={16} />
                  <span>
                    {imageRetry
                      ? 'Review image retry'
                      : files.length > 1
                        ? imageModels.length > 1
                          ? 'Ask about ' + files.length + ' images'
                          : 'Ask ' + names[imageProvider] + ' about ' + files.length + ' images'
                        : 'Ask ' + names[imageProvider] + ' about this image'}
                  </span>
                  <ChevronRight size={14} />
                </button>
                {imageModels.length > 1 && !imageRetry && (
                  <select
                    aria-label="Image model"
                    value={imageProvider}
                    onChange={(e) => setReviewModel(e.target.value as ImageProvider)}
                  >
                    {imageModels.map((id) => (
                      <option key={id} value={id}>
                        {names[id]}
                      </option>
                    ))}
                  </select>
                )}
              </div>
            )}
            {replyTo && (
              <div className="reply-draft" role="group" aria-label="Reply reference">
                <Reply size={16} />
                {quote(replyTo, true, quoteRange)}
                {quoteRange && !unavailable && (
                  <button
                    type="button"
                    className="icon"
                    aria-label="Edit quoted passage"
                    disabled={pending}
                    onClick={() => pick({ id: replyTo, initial: quoteRange })}
                  >
                    <TextQuote size={16} />
                  </button>
                )}
                <button
                  type="button"
                  className="icon"
                  aria-label="Remove reply"
                  disabled={pending}
                  onClick={() => changeReply()}
                >
                  <X size={16} />
                </button>
              </div>
            )}
            {comparison && (
              <CompareDraft
                value={comparison}
                disabled={pending}
                edit={() => configure(true)}
                clear={() => setComparison(undefined)}
              />
            )}
            {(wrongRecipient || wrongModel) && (
              <p className="reply-missing" role="alert">
                {wrongRecipient
                  ? 'This recipient is no longer in the group. Choose a recipient before sending.'
                  : 'This model is no longer allowed. Choose another model before sending.'}
              </p>
            )}
            {attachedSkill && (
              <div className="rg-skill-hint">
                <button
                  type="button"
                  className="schedule-hint"
                  onClick={() => openSkills({ initial: attachedSkill.id })}
                >
                  <BookOpenCheck size={16} />
                  <span>Using skill · {attachedSkill.name}</span>
                  <ChevronRight size={14} />
                </button>
                <button
                  type="button"
                  className="icon"
                  aria-label="Remove skill for this message"
                  onClick={() => skipAutomaticSkills(true)}
                >
                  <X size={14} />
                </button>
              </div>
            )}
            {suggested ? (
              <button
                type="button"
                className="schedule-hint"
                onClick={scheduleDraft}
                aria-label="Review suggested schedule"
              >
                <CalendarClock size={16} />
                <span>
                  Schedule{' '}
                  {suggested.frequency === 'once'
                    ? suggested.date
                    : suggested.frequency === 'weekly'
                      ? 'weekly'
                      : suggested.frequency}{' '}
                  at {suggested.time}
                </span>
                <ChevronRight size={14} />
              </button>
            ) : upcoming &&
              !text &&
              !files.length &&
              !replyTo &&
              !comparison &&
              !listening &&
              !voicePrompt ? (
              <button
                type="button"
                className="schedule-hint"
                onClick={() => routines()}
                aria-label="View scheduled messages"
              >
                <CalendarClock size={16} />
                <span>
                  Scheduled ·{' '}
                  {new Date(upcoming.nextAt!).toLocaleString(undefined, {
                    month: 'short',
                    day: 'numeric',
                    hour: 'numeric',
                    minute: '2-digit',
                  })}{' '}
                  · {upcoming.title}
                </span>
                <ChevronRight size={14} />
              </button>
            ) : null}
            {state.browserEnabled && /^\/browse\s/i.test(text) && (
              <p className="reply-missing">
                Add a public HTTPS link and your question. Skip sign-in links, private data and query strings.
              </p>
            )}
            {needsText && (
              <p className="reply-missing" role="status">
                {comparison
                  ? 'Add a question to compare answers.'
                  : 'Add text or remove the reply to send files.'}
              </p>
            )}
          </div>
          {vault !== undefined && (
            <SharedVault
              initial={vault}
              clearPaste={() => setVault({})}
              enabled={!!state.vaultEnabled}
              csrf={state.csrf}
              close={() => setVault(undefined)}
            />
          )}
          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault()
              void send()
            }}
          >
            {dragging && (
              <div role="status" className="file-drop">
                <Paperclip size={20} />
                <span>Drop files for {thread.title}</span>
              </div>
            )}
            <Popup label="More actions" button={<Plus size={20} />} className="compose-circle" align="start">
              <Menu.Item
                disabled={pending || files.length >= maxFiles || listening || voicePrompt}
                onClick={() => uploader.current?.click()}
              >
                <Paperclip />
                Attach files
              </Menu.Item>
              <Menu.Item
                disabled={pending || listening || voicePrompt || !!comparison || !rows.some(canReply)}
                onClick={() => {
                  searchPoints('')
                  setTool('point')
                }}
              >
                <TextQuote />
                Point in chat
              </Menu.Item>
              <Menu.Item
                disabled={!canUseSkill || text.length > 12000}
                onClick={() => openSkills({ source: text, teaching: true })}
              >
                <BookOpenCheck />
                Teach a task
              </Menu.Item>
            </Popup>
            <textarea
              ref={field}
              spellCheck={prefs.spellcheck}
              rows={1}
              value={text}
              readOnly={pending}
              maxLength={16000}
              placeholder={listening ? 'Listening…' : 'Message ' + thread.title}
              aria-label="Message"
              onPaste={(e) => {
                const pasted = e.clipboardData.getData('text/plain')
                const secret = chatSecret(pasted)
                if (secret) {
                  e.preventDefault()
                  const field = e.currentTarget
                  const safe = secret.remainder
                    ? text.slice(0, field.selectionStart) + secret.remainder + text.slice(field.selectionEnd)
                    : text
                  void captureSecret(secret, safe)
                  return
                }
                const value = vaultPaste(
                  e.clipboardData.getData('text/plain'),
                  text.slice(0, e.currentTarget.selectionStart),
                )
                if (value !== undefined) {
                  e.preventDefault()
                  setVault(value)
                  return
                }
                if (e.clipboardData.files.length) {
                  e.preventDefault()
                  addFiles(Array.from(e.clipboardData.files))
                }
              }}
              onChange={(e) => {
                receipt('')
                setText(e.target.value)
                if (!e.target.value) skipAutomaticSkills(false)
              }}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || e.shiftKey || e.nativeEvent.isComposing || listening) return
                if (e.metaKey || e.ctrlKey || (!prefs.cmdEnter && matchMedia('(pointer:fine)').matches)) {
                  e.preventDefault()
                  void send()
                }
              }}
            />
            {thread.group && (
              <Popup
                label="Reply to"
                className="chip recipient"
                button={
                  <>
                    {target ? <Avatar bot={agent} size={19} /> : <Users size={16} />}
                    <span>{wrongRecipient ? 'Choose' : target ? agent.name : 'Group'}</span>
                    <ChevronDown size={13} />
                  </>
                }
              >
                <div className="caption">Reply to</div>
                <Menu.Item
                  disabled={pending}
                  onClick={() => {
                    choose('')
                    setComparison(undefined)
                    setModel('')
                  }}
                >
                  <Users />
                  Group{!target && <Check className="trailing" />}
                </Menu.Item>
                {members.map((m) => (
                  <Menu.Item
                    key={m.id}
                    aria-label={m.name}
                    disabled={pending}
                    onClick={() => {
                      choose(m.id)
                      setComparison(undefined)
                      setModel('')
                    }}
                  >
                    <Avatar bot={m} size={23} />
                    {m.name}
                    {target === m.id && <Check className="trailing" />}
                  </Menu.Item>
                ))}
              </Popup>
            )}
            <Popup
              label="Model for this message"
              variant="model-menu"
              className={'chip select-model' + (comparison || model ? ' override' : '')}
              button={
                <>
                  {comparison ? (
                    <>
                      <Columns2 size={17} />
                      <span>{comparison.models.length} models</span>
                    </>
                  ) : groupAuto && !model ? (
                    <span className="auto-mark">Auto</span>
                  ) : (
                    <>
                      <ProviderLogo id={activeModel} size={17} />
                      <span>{names[activeModel]}</span>
                    </>
                  )}
                  <ChevronDown size={13} />
                </>
              }
            >
              <div className="caption">For this message</div>
              {groupAuto && (
                <Menu.Item disabled={pending} aria-label="Auto" onClick={() => setModel('')}>
                  <Users />
                  Bot defaults{!model && <Check className="trailing" />}
                </Menu.Item>
              )}
              {allowed.map((id) => (
                <Menu.Item
                  key={id}
                  aria-label={names[id]}
                  disabled={pending}
                  onClick={() => {
                    setComparison(undefined)
                    setModel(!groupAuto && id === agent.order[0] ? '' : id)
                    setReviewModel(id === 'chatgpt' || id === 'claude' ? id : undefined)
                    field.current?.focus()
                  }}
                >
                  <ProviderLogo id={id} size={21} />
                  <div>
                    <b>{names[id]}</b>
                    <small>
                      {!groupAuto && agent.order[0] === id ? 'Preferred · ' : ''}
                      {state.providers[id].quotaHold
                        ? 'Usage limit · skipped'
                        : state.providers[id].ready
                          ? 'Connected'
                          : 'Not connected'}
                    </small>
                  </div>
                  {!comparison && ((!groupAuto && activeModel === id) || model === id) && (
                    <Check size={16} className="trailing" />
                  )}
                </Menu.Item>
              ))}
              {!groupAuto && allowed.length > 1 && (
                <Menu.Item
                  disabled={pending || wrongRecipient}
                  aria-label="Compare models"
                  onClick={() => configure(true)}
                >
                  <Columns2 size={21} />
                  <div>
                    <b>Compare models</b>
                    <small>Up to four independent answers</small>
                  </div>
                  {comparison && <Check size={16} className="trailing" />}
                </Menu.Item>
              )}
              {!allowed.length && <div className="menu-note">Choose a group member to select a model.</div>}
              <Menu.Separator />
              {!groupAuto && (
                <Menu.Item onClick={() => edit(agent)}>
                  <Settings2 />
                  Default and fallback order
                </Menu.Item>
              )}
              <Menu.Item onClick={() => connect()}>
                <Blocks />
                Connect subscriptions
              </Menu.Item>
            </Popup>
            {!pending && !listening && !voicePrompt && files.length < maxFiles && (
              <button
                type="button"
                className="compose-circle note-button"
                aria-label="Record voice message"
                title="Record voice message"
                onClick={() => setTool('record')}
              >
                <Mic size={19} />
              </button>
            )}
            {!thread.group && !listening && !voicePrompt && !pending && (
              <button
                type="button"
                className="compose-circle call-button"
                aria-label={'Call ' + agent.name}
                title={'Call ' + agent.name}
                onClick={() => setTool('call')}
              >
                <Phone size={17} />
              </button>
            )}
            {(Recognition && !text.trim() && !files.length && !pending) || listening ? (
              <button
                key="dictate"
                className={'compose-circle voice' + (listening ? ' recording' : '')}
                type="button"
                aria-label={listening ? 'Stop dictation' : 'Dictate message'}
                title="Dictate message"
                onClick={() => (listening ? dictate() : askVoice(!voicePrompt))}
              >
                {listening ? (
                  <Square size={13} fill="currentColor" />
                ) : (
                  <AudioLines size={19} strokeWidth={2.6} />
                )}
              </button>
            ) : (
              <button
                type="submit"
                key="send"
                className="compose-circle send"
                disabled={!canSend}
                aria-label={stopCommand ? (singleTask ? 'Stop current task' : 'Choose task to stop') : 'Send'}
                title={stopCommand ? (singleTask ? 'Stop current task' : 'Choose task to stop') : undefined}
              >
                {pending ? (
                  <LoaderCircle size={18} className="spin" />
                ) : stopCommand ? (
                  <Square size={15} fill="currentColor" />
                ) : (
                  <ArrowUp size={20} strokeWidth={2.3} />
                )}
              </button>
            )}
          </form>
        </footer>
      </main>
      {pageMessage && canOpenPage(pageMessage) && (
        <Suspense
          fallback={
            <span className="connection" role="status">
              Opening page…
            </span>
          }
        >
          <ChatPage
            key={pageMessage.id}
            message={pageMessage}
            messages={byId}
            sessions={pageSessions}
            runs={runs}
            canReply={canReply}
            bot={members.find((b) => b.id === pageMessage.botId)}
            state={state}
            action={action}
            link={location.origin + chatPath(thread.id, pageMessage.id, true)}
            close={() => select(thread.id, { id: pageMessage.id, fromPanel: true })}
          />
        </Suspense>
      )}
      {detailsOpen && (
        <Suspense
          fallback={
            <span className="connection" role="status">
              Opening details…
            </span>
          }
        >
          <Details
            sample={{
              ...sample,
              disabled:
                sample.disabled || listening || voicePrompt || !!tool || !!mailId || !!slackId || !!canvasId,
            }}
            key={thread.id}
            thread={thread}
            state={state}
            action={action}
            editGroup={editGroup}
            initialTab={detailsTab}
            openPage={openPage}
            pageSessions={pageSessions}
            close={() => changeDetails(false)}
            edit={edit}
            select={select}
            activity={(id) => inspect({ id })}
            routines={routines}
            files={listening || voicePrompt ? undefined : openFiles}
            canvas={pending || listening || voicePrompt ? undefined : editAnswer}
            canvases={canvases}
            botComputer={thread.group ? undefined : () => openComputer()}
            computer={() => connect('computer')}
          />
        </Suspense>
      )}
    </MentionLinks>
  )
}
