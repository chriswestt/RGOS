import type { Message, QuoteRange } from './client'
import type { DocumentMeta } from './documents-client'

export function pageTitle(text: string) {
  return (
    Array.from(
      text
        .trim()
        .split('\n', 1)[0]
        .replace(/^#{1,6}\s+/, '')
        .replace(/[*_`~]/g, '')
        .replace(/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/gu, ' ')
        .trim(),
    )
      .slice(0, 64)
      .join('')
      .slice(0, 80)
      .replace(/[\uD800-\uDBFF]$/, '')
      .trimEnd() || 'Untitled page'
  )
}

export function canOpenPage(m: Message) {
  return !!m.botId && m.status === 'done' && !m.clarification && !!m.text.trim()
}

// Surface documents in the transcript without turning short answers into cards.
export function isPage(m: Message) {
  return canOpenPage(m) && (/^\s*#{1,3}\s+\S/.test(m.text) || m.text.length >= 800)
}

export type PagePart = { title: string; range?: QuoteRange; id: string; gap: string }
const normalized = (text: string) => text.replace(/\r\n?/g, '\n')

// Preserve offsets into an immutable reply. An edit can quote the exact body
// of one section without copying it into the owner's request.
export function sections(message: Message): PagePart[] {
  const text = normalized(message.text)
  // A definition may resolve a link in a different section. Keep this
  // Markdown in one parser context so cross-references remain usable.
  if (/^ {0,3}\[[^\]\n]+\]:/m.test(text)) return [{ id: message.id, title: 'Full page', gap: '' }]
  const starts = [0]
  const firstContent = text.search(/\S/)
  let code = ''
  for (const match of text.matchAll(/^ {0,3}(`{3,}|~{3,}|#{1,3}[ \t]+)(.*)$/gm)) {
    const marker = match[1]
    if (marker.startsWith('#')) {
      if (!code && match.index > firstContent) starts.push(match.index)
      if (starts.length > 100) return [{ id: message.id, title: 'Full page', gap: '' }]
    } else if (!code) code = marker
    else if (marker.startsWith(code) && !match[2].trim()) code = ''
  }
  if (starts.length === 1) return [{ id: message.id, title: 'Full page', gap: '' }]
  return starts.map((start, i) => {
    const content = text.slice(start, starts[i + 1])
    const body = content.trimEnd()
    return {
      id: message.id,
      title: pageTitle(body),
      range: [start, start + body.length],
      gap: content.slice(body.length),
    }
  })
}

export function partText(part: PagePart, messages: Map<string, Message>) {
  const text = normalized(messages.get(part.id)?.text ?? '')
  return part.range ? text.slice(...part.range) : text
}

export function combine(parts: PagePart[], messages: Map<string, Message>) {
  return parts.map((part) => partText(part, messages) + part.gap).join('')
}

type Request = { key: string; runId?: string; error?: string }
type PageState = {
  history: PagePart[][]
  selected: number
  edit: string
  request?: Request
  saved?: DocumentMeta
  savedParts?: PagePart[]
}
// Tab-scoped like canvas drafts. Keep only version references, not another
// transcript. A late request settles on its own page even if the owner left.
export class PageSession {
  width?: number
  private state: PageState
  private listeners = new Set<() => void>()
  constructor(message: Message) {
    const parts = sections(message)
    this.state = { history: [parts], selected: parts.length > 1 ? -1 : 0, edit: '' }
  }
  read = () => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  update(patch: Partial<PageState>) {
    this.state = { ...this.state, ...patch }
    for (const listener of this.listeners) listener()
  }
}
