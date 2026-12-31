import { useLayoutEffect, useMemo, useState, useSyncExternalStore } from 'react'
import type { Run, Snapshot } from './client'

// The run order is append-only, including across incremental snapshots. Track
// the last observed ID plus unresolved tasks, since an old pause can be resumed
// after many newer messages. No names, excerpts or provider details are stored.
const key = 'rgos.unread.v1'
const limit = 256
type RecordIds = {
  first: string | null
  through: string | null
  working: string[]
  paused: string[]
  unread: string[]
}
const valid = (value: unknown): value is string =>
  typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/.test(value)
function decode(raw: string | null): RecordIds | null {
  if (!raw || raw.length > 70000) return null
  try {
    const data = JSON.parse(raw)
    if ((data.first !== null && !valid(data.first)) || (data.through !== null && !valid(data.through)))
      return null
    if (
      [data.working, data.paused, data.unread].every(
        (ids) => Array.isArray(ids) && ids.length <= limit && ids.every(valid),
      )
    )
      return data
  } catch {
    // Seed from the next snapshot if browser storage is empty or corrupt.
  }
  return null
}

// Preserve at least one recent result per chat before filling the remaining
// slots. A burst of work in one chat must not displace another chat's dot.
function bounded(ids: string[], byId: Map<string, Run>) {
  if (ids.length <= limit) return ids
  const kept = new Set<string>()
  const chats = new Set<string>()
  for (let i = ids.length - 1; i >= 0 && kept.size < limit; i--) {
    const run = byId.get(ids[i])
    if (!run) continue
    // A pause can later be stopped. Preserve a separate completed result.
    const slot = run.threadId + (run.status === 'paused' ? ':paused' : '')
    if (!chats.has(slot)) {
      kept.add(run.id)
      chats.add(slot)
    }
  }
  for (let i = ids.length - 1; i >= 0 && kept.size < limit; i--) kept.add(ids[i])
  return ids.filter((id) => kept.has(id))
}

function observe(
  previous: RecordIds | null,
  runs: Run[],
  filesOnly: Set<string>,
  byId: Map<string, Run>,
): RecordIds {
  if (previous?.first && runs.length && runs[0].id !== previous.first) previous = null
  const through = previous?.through ? runs.findIndex((r) => r.id === previous?.through) : -1
  // Another tab can be ahead of this snapshot. Never roll back its progress.
  if (previous?.through && through === -1) return previous
  const tracking = new Set(previous?.working)
  const paused = new Set(previous?.paused)
  const unread = new Set(previous?.unread)
  const workingIds: string[] = [],
    pausedIds: string[] = []
  for (const [index, run] of runs.entries()) {
    const { id, status } = run
    if (filesOnly.has(id)) continue
    const added = !!previous && index > through
    if (previous && !added && !tracking.has(id) && !paused.has(id)) continue
    if (status === 'working' || status === 'stopped') {
      if (status === 'working') workingIds.push(id)
      unread.delete(id)
    } else {
      if (status === 'paused') pausedIds.push(id)
      if (added || tracking.has(id) || (paused.has(id) && status !== 'paused')) unread.add(id)
    }
  }
  return {
    first: runs[0]?.id ?? null,
    through: runs.at(-1)?.id ?? null,
    working: bounded(workingIds, byId),
    paused: bounded(pausedIds, byId),
    unread: bounded([...unread], byId),
  }
}

function createTracker() {
  let saved: RecordIds | null = null
  let local = true
  const listeners = new Set<() => void>()
  function read() {
    if (local) {
      try {
        return decode(localStorage.getItem(key))
      } catch {
        local = false
      }
    }
    return saved
  }
  saved = read()
  function update(change: (prev: RecordIds | null) => RecordIds | null) {
    const previous = read()
    const next = change(previous)
    const value = JSON.stringify(next)
    if (local && next && value !== JSON.stringify(previous)) {
      try {
        localStorage.setItem(key, value)
      } catch {
        local = false
      }
    }
    if (value !== JSON.stringify(saved)) {
      saved = next
      listeners.forEach((listener) => listener())
    }
  }
  return {
    snapshot: () => saved,
    subscribe(listener: () => void) {
      listeners.add(listener)
      function sync(event: StorageEvent) {
        if (event.key === key || event.key === null) update((data) => data)
      }
      window.addEventListener('storage', sync)
      return () => {
        window.removeEventListener('storage', sync)
        listeners.delete(listener)
      }
    },
    update,
  }
}

export function useUnread(state: Snapshot, selected?: string): ReadonlySet<string> {
  const [tracker] = useState(createTracker)
  const saved = useSyncExternalStore(tracker.subscribe, tracker.snapshot)
  const byId = useMemo(() => new Map(state.runs.map((run) => [run.id, run])), [state.runs])
  useLayoutEffect(() => {
    const filesOnly = new Set<string>()
    for (const message of state.messages) {
      if (!message.botId && !message.text && message.attachments?.length) filesOnly.add(message.runId)
    }
    tracker.update((previous) => observe(previous, state.runs, filesOnly, byId))
  }, [state.messages, state.runs, tracker, byId])

  useLayoutEffect(() => {
    if (!selected || !saved?.unread.length) return
    function acknowledge() {
      if (document.hidden) return
      tracker.update((previous) => {
        if (!previous) return null
        const paused = new Set(previous.paused)
        return {
          ...previous,
          unread: previous.unread.filter((id) => {
            const run = byId.get(id)
            if (!run || run.threadId !== selected) return true
            // A stale tab still seeing the pause must not acknowledge a newer
            // result arriving from the same run in another tab.
            return paused.has(id) ? run.status !== 'paused' : run.status !== 'done' && run.status !== 'error'
          }),
        }
      })
    }
    acknowledge()
    document.addEventListener('visibilitychange', acknowledge)
    return () => document.removeEventListener('visibilitychange', acknowledge)
  }, [byId, saved, selected, tracker])
  return useMemo(() => {
    const unread = new Set<string>()
    for (const id of saved?.unread ?? []) {
      const run = byId.get(id)
      if (run) unread.add(run.threadId)
    }
    return unread
  }, [byId, saved])
}

// A bot that asks a teammate for work leaves a message in the teammate's own
// chat, while the run belongs to the chat where the owner asked. Keep the time
// of the last such message seen in each chat, starting with everything so far.
const seenKey = 'rgos.unread.teammates.v1'
type Seen = Record<string, number>
function decodeSeen(raw: string | null): Seen | null {
  if (!raw || raw.length > 70000) return null
  try {
    const data = JSON.parse(raw)
    if (data && typeof data === 'object' && Number.isFinite(data.from) && Object.values(data).every(Number.isFinite))
      return data
  } catch {
    // Start again from the current messages.
  }
  return null
}
let fallback: string | null = null
let stored = true
function rawSeen() {
  if (!stored) return fallback
  try {
    return localStorage.getItem(seenKey)
  } catch {
    stored = false
    return fallback
  }
}
const seenListeners = new Set<() => void>()
function subscribeSeen(listener: () => void) {
  seenListeners.add(listener)
  window.addEventListener('storage', listener)
  return () => {
    seenListeners.delete(listener)
    window.removeEventListener('storage', listener)
  }
}
function saveSeen(next: Seen) {
  fallback = JSON.stringify(next)
  try {
    localStorage.setItem(seenKey, fallback)
  } catch {
    stored = false // Full or blocked. Kept for this page only.
  }
  seenListeners.forEach((listener) => listener())
}

export function useTeammateUnread(state: Snapshot, selected?: string): ReadonlySet<string> {
  const raw = useSyncExternalStore(subscribeSeen, rawSeen)
  const latest = useMemo(() => {
    const origin = new Map(state.runs.map((run) => [run.id, run.threadId]))
    const latest = new Map<string, number>()
    for (const m of state.messages) {
      const from = m.handoffTo && origin.get(m.runId)
      if (from && from !== m.threadId) latest.set(m.threadId, Math.max(latest.get(m.threadId) ?? 0, m.createdAt))
    }
    return latest
  }, [state.messages, state.runs])
  const ready = state.threads.length > 0
  useLayoutEffect(() => {
    function acknowledge() {
      if (!ready) return
      const seen = decodeSeen(rawSeen())
      if (!seen) return saveSeen({ from: Math.max(0, ...latest.values()) })
      const at = selected && !document.hidden ? latest.get(selected) : undefined
      if (selected && at && at > (seen[selected] ?? seen.from)) saveSeen({ ...seen, [selected]: at })
    }
    acknowledge()
    document.addEventListener('visibilitychange', acknowledge)
    return () => document.removeEventListener('visibilitychange', acknowledge)
  }, [latest, raw, ready, selected])
  return useMemo(() => {
    const seen = decodeSeen(raw)
    return new Set(seen ? [...latest].filter(([id, at]) => at > (seen[id] ?? seen.from)).map(([id]) => id) : [])
  }, [latest, raw])
}
