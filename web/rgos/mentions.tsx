import { createContext, useContext, useMemo, type ReactNode } from 'react'
import type { Bot, Thread } from './client'
import { getBotColor } from './preferences'

type Lookup = {
  pattern: RegExp
  targets: Map<string, { thread: string; bot: Bot }>
  select: (id: string) => void
}
const Directory = createContext<Lookup | null>(null)

export function MentionLinks({
  bots,
  threads,
  select,
  children,
}: {
  bots: Bot[]
  threads: Thread[]
  select: (id: string) => void
  children: ReactNode
}) {
  // Every message moves its chat's clock. Only a changed address matters here.
  const addresses = JSON.stringify(threads.filter((t) => !t.group).map((t) => [t.botIds[0], t.id]))
  const index = useMemo(() => {
    const direct = new Map<string, string>(JSON.parse(addresses))
    const targets: Lookup['targets'] = new Map()
    const seen = new Set<string>()
    for (const bot of bots) {
      const key = bot.name.toLowerCase()
      const thread = direct.get(bot.id)
      if (!thread || !key || key === 'everyone') continue
      if (seen.has(key)) targets.delete(key)
      else if (targets.size < 512) targets.set(key, { thread, bot })
      seen.add(key)
    }
    const names = Array.from(targets.values(), (v) => v.bot.name)
      .sort((a, b) => b.length - a.length)
      .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    if (!names.length) return null
    return {
      targets,
      select,
      pattern: new RegExp(
        String.raw`(?<![\p{L}\p{N}_@./])(@?)(${names.join('|')})(?![\p{L}\p{N}_@/])`,
        'giu',
      ),
    }
  }, [bots, addresses, select])
  return <Directory.Provider value={index}>{children}</Directory.Provider>
}
export function Mentions({ text, sender }: { text: string; sender?: string }) {
  const index = useContext(Directory)
  if (!index) return text
  let last = 0
  const parts: ReactNode[] = []
  for (const hit of text.matchAll(index.pattern)) {
    if (parts.length >= 80) break
    const item = index.targets.get(hit[2].toLowerCase())
    if (!item || item.bot.id === sender) continue
    // Bare names must match the displayed capitalization. Short names are
    // common words, so require an explicit @ for those.
    if (!hit[1] && (hit[2] !== item.bot.name || hit[2].length < 3)) continue
    const color = getBotColor(item.bot.id, item.bot.appearance) || 'var(--blue)'
    parts.push(
      text.slice(last, hit.index),
      <button
        className="rg-mention"
        key={hit.index}
        type="button"
        aria-label={'Open chat with ' + item.bot.name}
        title={'Chat with ' + item.bot.name}
        onClick={() => index.select(item.thread)}
      >
        <i style={{ backgroundColor: color }} />
        {hit[0]}
      </button>,
    )
    last = hit.index + hit[0].length
  }
  return last ? [...parts, text.slice(last)] : text
}
