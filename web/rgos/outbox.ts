import { failure, type Action, type Message, type Run } from './client'
import { departure, type DraftBook } from './draft-book'
import type { Draft } from './chat'
import { uploadFiles } from './media'

export type Outbound = {
  key: string
  thread: string
  at: number
  // Exactly what was submitted. Its request ID is fixed, so trying again can
  // never start the same task twice.
  draft: Draft & { outgoing: NonNullable<Draft['outgoing']> }
  uploaded: number
  // Set while the request is on its way: the newest task known when it left.
  // Its own copy in the chat can only come after that one.
  after?: string | null
  // Hidden, because the chat already shows the server's copy.
  arrived?: boolean
  // The server says the look-alike in the chat is another message.
  distinct?: boolean
  error?: string
}

export function submission(threadId: string, draft: Draft) {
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

// Browsers report a dropped connection in their own words, as a TypeError.
const reason = (error: unknown) =>
  error instanceof TypeError ? 'Check your connection.' : failure(error) || 'Please try again.'

// The server's copy of a message this window sent, once a read includes it.
export function landed(row: Outbound, runs: Run[], messages: Message[]) {
  if (row.after === undefined) return false
  const from = row.after === null ? 0 : runs.findIndex((run) => run.id === row.after) + 1
  if (row.after !== null && !from) return false
  const later = new Set(runs.slice(from).map((run) => run.id))
  const text = row.draft.text.trim()
  return messages.some(
    (message) =>
      !message.botId &&
      message.threadId === row.thread &&
      later.has(message.runId) &&
      message.text === text &&
      (message.attachments?.length ?? 0) === (row.draft.files?.length ?? 0),
  )
}

// Messages leave the composer the moment they are sent and are delivered here,
// one at a time per chat, whichever chat is open. A message that fails stays
// in its chat until the owner sends it again or takes it back.
export class Outbox {
  private rows: Outbound[] = []
  private listeners = new Set<() => void>()
  private queues = new Map<string, Promise<void>>()
  private newest: string | null = null
  private book: DraftBook
  constructor(book: DraftBook) {
    this.book = book
  }
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  snapshot = () => this.rows
  private set(rows: Outbound[]) {
    this.rows = rows
    for (const notify of this.listeners) notify()
  }
  private change(key: string, update: Partial<Outbound>) {
    this.set(this.rows.map((row) => (row.key === key ? { ...row, ...update } : row)))
  }
  private find(key: string) {
    return this.rows.find((row) => row.key === key)
  }
  private finish(key: string) {
    this.set(this.rows.filter((row) => row.key !== key))
    this.book.update(key)
  }
  send(thread: string, draft: Outbound['draft'], csrf: string, action: Action) {
    const key = departure(thread, draft.outgoing.id)
    if (this.find(key)) return
    this.book.move(thread, key, draft)
    this.set([...this.rows, { key, thread, draft, at: Date.now(), uploaded: 0 }])
    this.deliver(key, csrf, action)
  }
  retry(key: string, csrf: string, action: Action) {
    if (!this.find(key)?.error) return
    this.change(key, { error: undefined, uploaded: 0 })
    this.deliver(key, csrf, action)
  }
  // Put a message that failed back into an empty composer.
  recall(key: string) {
    const row = this.find(key)
    if (!row?.error || this.book.has(row.thread)) return
    this.book.move(key, row.thread, row.draft)
    this.set(this.rows.filter((item) => item !== row))
    return row.draft
  }
  private deliver(key: string, csrf: string, action: Action) {
    const thread = this.find(key)!.thread
    const work = async () => {
      const row = this.find(key)
      if (!row) return
      const { draft } = row
      try {
        await this.book.beforeSend(key, draft)
        const attachmentIds = draft.files?.length
          ? await uploadFiles(draft.files, csrf, draft.outgoing.id, (uploaded) =>
              this.change(key, { uploaded }),
            )
          : undefined
        // Keep the first mark through retries. An earlier attempt may have
        // reached the server even though its reply was lost.
        if (row.after === undefined) this.change(key, { after: this.newest })
        await action({ ...submission(thread, draft).payload, attachmentIds, requestId: draft.outgoing.id })
        this.finish(key)
      } catch (error) {
        this.change(key, { error: reason(error), arrived: false })
        void this.confirm(key)
      }
    }
    const queue = (this.queues.get(thread) ?? Promise.resolve()).then(work)
    this.queues.set(thread, queue)
  }
  // A lost reply looks like a failure. When the message is in the chat after
  // all, show only that one while asking the server whether they are the same.
  private async confirm(key: string) {
    const row = this.find(key)
    if (!row?.error || row.arrived || row.distinct || !this.seen(row)) return
    this.change(key, { arrived: true })
    const accepted = await this.book.accepted(row.thread, row.draft.outgoing.id).catch(() => undefined)
    if (!this.find(key)?.error) return
    if (accepted) this.finish(key)
    else this.change(key, { arrived: false, distinct: accepted === false })
  }
  private runs: Run[] = []
  private messages: Message[] = []
  private seen(row: Outbound) {
    return landed(row, this.runs, this.messages)
  }
  // Called with every server read, before it is painted. The real message
  // replaces its stand-in on the same frame.
  observe(runs: Run[], messages: Message[]) {
    this.runs = runs
    this.messages = messages
    this.newest = runs.at(-1)?.id ?? null
    for (const row of this.rows) {
      if (row.error) void this.confirm(row.key)
      else if (!row.arrived && this.seen(row)) this.change(row.key, { arrived: true })
    }
  }
}
