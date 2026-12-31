import type { BotAvatar, SharedAppearance } from './preferences'
export const names = { claude: 'Claude', gemini: 'Gemini', grok: 'Grok', chatgpt: 'ChatGPT' }
export type Model = keyof typeof names
export type Attachment = { id: string; name: string; type: string; size: number }
export const models = Object.keys(names) as Model[]
export type Bot = {
  id: string
  name: string
  library?: { sources: number; enabled: boolean; isolated: boolean }
  roleTitle?: string
  roleShared?: boolean
  reportsTo?: string
  instructions: string
  order: Model[]
  appearance?: SharedAppearance
}
export type GroupNotifications = Record<string, 'all' | 'mine' | 'mute'>
export type Thread = {
  id: string
  title: string
  botIds: string[]
  group: boolean
  updatedAt: number
  alerts?: GroupNotifications
  groupAvatar?: Required<Pick<BotAvatar, 'icon' | 'shape'>> & { color: string }
}
type State = 'working' | 'paused' | 'error' | 'done' | 'stopped'
export type Comparison = { models: Model[]; writer?: Model }
export type Run = {
  alertTargets?: { botId?: string; messageId?: string }[]
  boardTask?: { sync: 'pending' | 'synced' | 'check'; started: boolean }
  queued?: true
  importedNote?: true
  specialistReview?: true
  visual?: boolean
  imageProvider?: 'claude' | 'chatgpt'
  comparison?: Comparison & { answers: { id: string; model: Model }[]; final?: string }
  id: string
  threadId: string
  createdAt: number
  status: State
  excluded?: boolean
  revisionOf?: string
  recallBlocked?: boolean
  retiredSource?: true
  blockedBy?: string
}
export type Routine = {
  id: string
  threadId: string
  title: string
  prompt: string
  frequency: 'daily' | 'weekdays' | 'weekly' | 'once' | 'selected' | 'webhook'
  webhook?: { event: string; configured: boolean }
  weekdays?: number[]
  date?: string
  ended?: boolean
  revision?: number
  time: string
  weekday: number | null
  timezone: string
  paused: boolean
  nextAt: number | null
  lastAt: number | null
  history: {
    manual?: boolean
    event?: boolean
    at: number
    runId?: string
    status: State | 'missed' | 'duplicate' | 'busy' | 'storage' | 'restricted'
  }[]
}
export type QuoteRange = [number, number]
export type QuestionCard = {
  question: string
  options: string[]
  multiSelect?: boolean
  allowFreeText?: boolean
  allowSkip?: boolean
  hints?: Record<number, { description?: string; recommended?: boolean; danger?: boolean }>
}
export type Message = {
  handoffFrom?: string
  handoffTo?: string
  avatarReview?: {
    items: {
      id: string
      name: string
      shape: BotAvatar['shape']
      color: string
      version: string | null
      letters?: string
    }[]
    batch: boolean
    attachment?: string
  }
  botRemoval?: { id: string; name: string }
  formerBotName?: string
  appRequest?: string
  computer?:
    | 'login'
    | 'studio'
    | 'youtube'
    | 'screen'
    | 'drive'
    | 'docs'
    | 'gmail'
    | 'canva'
    | 'github'
    | 'notion'
    | 'wikipedia'
  reactions?: { botId?: string; emoji: string }[]
  clarification?: { questions: QuestionCard[]; answeredBy: string | null; remind?: true }
  progress?: {
    writingId?: string
    phase: 'board' | 'memory' | 'answer' | 'handoff' | 'step' | 'review' | 'image' | 'compare'
    provider?: Model
    fallback?: boolean
    started: number
    step?: number
    total?: number
  }
  queued?: true
  quoteRange?: QuoteRange
  id: string
  threadId: string
  createdAt: number
  status: State
  runId: string
  botId: string | null
  provider: Model | null
  draftState?: 'saving' | 'saved' | 'unknown'
  route?: Model[]
  context?: string[]
  attachments?: Attachment[]
  text: string
}
export type StudioExport = {
  id: string
  threadId: string
  name: string
  status: 'queued' | 'rendering' | 'ready' | 'failed' | 'cancelled'
  progress: number
  size?: number
  error?: string
  createdAt: number
  expiresAt: number
}
export type Skill = {
  id: string
  name: string
  description: string
  body: string
  revision: number
  archived: boolean
}
export type Snapshot = {
  planUsage?: boolean
  ownerComputer?: boolean
  profileRevisions?: Record<string, string>
  skills?: Skill[]
  backgroundExports?: boolean
  cursor?: string
  bots: Bot[]
  threads: Thread[]
  runs: Run[]
  routines?: Routine[]
  messages: Message[]
  storage?: { state: 'ok' | 'low' | 'critical' | 'unknown'; freeBytes: number | null }
  remote: boolean
  sessionControls?: boolean
  sessionAlerts?: boolean
  browserEnabled?: boolean
  vaultEnabled?: boolean
  macAlerts?: boolean
  canPair?: boolean
  sharing?: boolean
  phoneAlerts?: boolean
  publicKey: string | null
  csrf: string
  providers: Record<
    Model,
    {
      reason: string
      ready: boolean
      quotaHold?: { since: number }
      lastAttempt?: { outcome: string; ended: number }
    }
  >
}
export type Action = (
  payload: Record<string, unknown>,
) => Promise<{ id?: string; revision?: number; threadId?: string; runId?: string; botId?: string }>
export type Computer = {
  assigned?: boolean
  configured: boolean
  managed?: 'env' | 'memory'
  legacy?: true
  legacyUnavailable?: true
  state: string
  diskGB?: number
  ramGB?: number
  screens?: number
}

export class PairingRequired extends Error {}
export async function request<T>(
  path: string,
  data?: object,
  csrf?: string,
  signal?: AbortSignal,
): Promise<T> {
  const response = await fetch(
    path,
    data
      ? {
          method: 'POST',
          signal,
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': csrf || '' },
          body: JSON.stringify(data),
        }
      : { signal },
  )
  if (response.status === 401) {
    const body = await response.json().catch(() => null)
    if (body?.pairing) throw new PairingRequired('Sign in again.')
    throw Error('Sign in again.')
  }
  const result = await response.json()
  if (!response.ok) throw Error(result.error || 'Check your connection and try again.')
  return result
}
export function failure(error: unknown) {
  return error instanceof Error ? error.message : 'Please try again.'
}

// A changed exchange replaces its messages as a unit. Keep the order of
// surviving rows and drop pause markers removed by resume. The first read,
// a worker restart or a stale cursor always returns a complete snapshot.
export function mergeSnapshot(
  previous: Snapshot | undefined,
  next: Snapshot & { delta?: boolean },
): Snapshot {
  // An older host or an incomplete probe can omit an account entirely.
  // Keep local tools available and fail closed for every omitted provider.
  if (models.some((id) => !next.providers?.[id])) {
    const providers = { ...next.providers }
    for (const id of models) providers[id] ??= { ready: false, reason: 'Account status unavailable.' }
    next = { ...next, providers }
  }
  if (!next.delta) return next
  if (!previous) throw Error('Missing initial conversation state.')
  if (!next.skills && previous.skills) next = { ...next, skills: previous.skills }
  if (!next.runs.length && !next.messages.length)
    return { ...next, runs: previous.runs, messages: previous.messages }
  const changed = new Set(next.runs.map((run) => run.id))
  const keep = new Set(next.messages.map((message) => message.id))
  const messages = new Map(
    previous.messages.filter((m) => !changed.has(m.runId) || keep.has(m.id)).map((m) => [m.id, m]),
  )
  const runs = new Map(previous.runs.map((run) => [run.id, run]))
  for (const run of next.runs) runs.set(run.id, run)
  for (const message of next.messages) messages.set(message.id, message)
  return { ...next, runs: [...runs.values()], messages: [...messages.values()] }
}

// Any events arriving during a request get one trailing read, including
// events during that read. Waiters must see updates that follow their action.
export function coalesce(read: () => Promise<void>) {
  let running: Promise<void> | undefined
  let dirty = false
  async function drain() {
    try {
      do {
        dirty = false
        await read()
      } while (dirty)
    } finally {
      running = undefined
    }
  }
  return () => {
    dirty = true
    return (running ??= drain())
  }
}
