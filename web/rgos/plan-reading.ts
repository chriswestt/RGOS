import { useCallback, useSyncExternalStore } from 'react'
import { request, type Model, type Snapshot } from './client'

export type PlanWindow = { label: string; usedPercent: number; windowMinutes?: number; resetsAt?: number }
type Reading = { checkedAt?: number; windows: PlanWindow[] }
type Status = { data?: Reading; now: number; busy: boolean; offline: boolean }
const waiting: Status = { now: 0, busy: true, offline: false }
const readers = new Map<string, ReturnType<typeof start>>()

// One subscription per connection, shared by the roster, profile and Settings.
// Drop the data when the last view closes or the account changes.
function start(provider: Model, csrf: string) {
  const controller = new AbortController()
  const listeners = new Set<() => void>()
  let status = waiting
  let active = false
  let offset = 0
  let timer: ReturnType<typeof setTimeout>
  const publish = (next: Status) => {
    status = next
    listeners.forEach((notify) => notify())
  }
  async function load(refresh = false) {
    if (controller.signal.aborted || active || document.hidden) return
    clearTimeout(timer)
    active = true
    let delay = 180000
    if (!status.busy) publish({ ...status, busy: true })
    try {
      const next = await request<Reading & { serverNow: number }>(
        '/api/subscriptions/usage',
        { provider, refresh },
        csrf,
        AbortSignal.any([controller.signal, AbortSignal.timeout(16000)]),
      )
      if (controller.signal.aborted) return
      const now = next.serverNow
      offset = now - Date.now()
      const windows = next.windows.filter((row) => !row.resetsAt || row.resetsAt > now)
      delay = Math.max(1000, Math.min(
        delay, next.checkedAt ? next.checkedAt + 180000 - now : 30000,
        ...windows.map((row) => row.resetsAt ? row.resetsAt - now + 1000 : Infinity),
      ))
      publish({ data: { checkedAt: next.checkedAt, windows }, now, busy: false, offline: false })
    } catch {
      if (!controller.signal.aborted) publish({ now: Date.now() + offset, busy: false, offline: true })
    } finally {
      active = false
      if (!controller.signal.aborted) timer = setTimeout(() => void load(), delay)
    }
  }
  const wake = () => {
    if (document.hidden) return
    publish({ ...status, now: Date.now() + offset })
    void load()
  }
  const clock = setInterval(() => {
    if (!document.hidden) publish({ ...status, now: Date.now() + offset })
  }, 15000)
  document.addEventListener('visibilitychange', wake)
  queueMicrotask(() => void load())
  return {
    listeners,
    current: () => status,
    refresh: () => void load(true),
    stop() {
      controller.abort()
      clearTimeout(timer)
      clearInterval(clock)
      document.removeEventListener('visibilitychange', wake)
    },
  }
}

export function usePlanReading(state: Snapshot, id: Model) {
  const csrf = state.csrf
  const key = JSON.stringify([id, csrf, state.profileRevisions?.[id], state.providers[id]?.quotaHold?.since])
  const subscribe = useCallback((notify: () => void) => {
    const reader = readers.get(key) ?? start(id, csrf)
    readers.set(key, reader)
    reader.listeners.add(notify)
    return () => {
      reader.listeners.delete(notify)
      // Allow another view of the same provider to take over in this render.
      queueMicrotask(() => {
        if (!reader.listeners.size && readers.get(key) === reader) {
          reader.stop()
          readers.delete(key)
        }
      })
    }
  }, [key, id, csrf])
  const status = useSyncExternalStore(subscribe, () => readers.get(key)?.current() ?? waiting)
  const windows = status.data?.windows.filter((row) => !row.resetsAt || row.resetsAt > status.now)
  return { ...status, windows, refresh: () => readers.get(key)?.refresh() }
}
