import { useEffect, useState } from 'react'
import { failure, request } from './client'
import type { Draft } from './chat'
import {
  ChangedDraft,
  unlock,
  listDrafts,
  eraseDrafts,
  removeDraft,
  restoreDraft,
  storeDraft,
  type Slot,
  type Vault,
} from './draft-storage'

const preference = 'rgos.keep-drafts.v1'
const updated = 'rgos.drafts-changed.v1'
// Drafts are kept unless this device opted out. A missing choice means on.
const enabled = () => {
  try {
    return localStorage.getItem(preference) !== 'off'
  } catch {
    return true
  }
}
const supported = () => !!globalThis.indexedDB && !!globalThis.crypto?.subtle
const dataError = 'Drafts can’t be saved on this device right now. They stay while this tab is open.'
// A stuck browser store must not leave Send waiting forever.
const patience = 10000
class Stalled extends Error {}
function within<T>(work: Promise<T>) {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Stalled(dataError)), patience)
    work.then(resolve, reject).finally(() => clearTimeout(timer))
  })
}
const locks = (): LockManager | undefined => globalThis.navigator?.locks
const lockName = (id: string) => 'rgos.draft.' + id
type View = {
  enabled: boolean
  unlocking: boolean
  warning: string
  copies: Slot[]
  active: Map<string, Slot>
  saving: Set<string>
  problems: Map<string, string>
}
const blank = (): View => ({
  enabled: enabled(),
  unlocking: false,
  warning: '',
  copies: [],
  active: new Map(),
  saving: new Set(),
  problems: new Map(),
})
// A message on its way out is kept beside the composer's own draft. Its key
// names the chat first, so both are stored as drafts of the same chat.
export const departure = (thread: string, id: string) => thread + '\n' + id
const home = (key: string) => key.split('\n', 1)[0]
const explain = (e: unknown) => (e instanceof DOMException ? dataError : failure(e))

// A tab may hold its own unsent version of a conversation. Revision checks
// prevent one tab from silently overwriting a restored copy in another tab.
export class DraftBook extends Map<string, Draft> {
  private state = blank()
  private listeners = new Set<() => void>()
  private vault?: Vault
  private pending = new Map<string, Promise<void>>()
  private latest = new Map<string, number>()
  private load = 0
  private list = 0
  private epoch = 0
  private csrf = ''
  private held = new Map<string, () => void>()
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  snapshot = () => this.state
  private change(update: Partial<View>) {
    this.state = { ...this.state, ...update }
    if (update.active) this.hold(update.active)
    for (const notify of this.listeners) notify()
  }
  // A copy open in this tab holds a browser lock. Another tab can then tell
  // a copy in use from one left behind by a reload or a closed window.
  private hold(active: Map<string, Slot>) {
    const manager = locks()
    if (!manager) return
    const ids = new Set([...active.values()].map((slot) => slot.id))
    for (const [id, release] of this.held) {
      if (ids.has(id)) continue
      release()
      this.held.delete(id)
    }
    for (const id of ids) {
      if (this.held.has(id)) continue
      const stop = new AbortController()
      let dropped = false
      let release = () => {
        dropped = true
        stop.abort()
      }
      this.held.set(id, () => release())
      manager
        .request(lockName(id), { signal: stop.signal }, () => {
          if (dropped) return
          return new Promise<void>((free) => {
            release = free
          })
        })
        .catch(() => {
          /* released before the browser granted it */
        })
    }
  }
  private sync = async () => {
    const vault = this.vault
    if (!vault) return
    const serial = ++this.list
    try {
      const copies = await listDrafts(vault.scope)
      if (this.vault !== vault || this.list !== serial) return
      const active = new Map(this.state.active)
      const problems = new Map(this.state.problems)
      for (const [thread, copy] of active) {
        if (copies.some((s) => s.id === copy.id && s.revision === copy.revision)) continue
        active.delete(thread)
        if (this.has(thread))
          problems.set(thread, 'Another tab changed the saved copy. Edit to save your version.')
      }
      this.change({ copies, active, problems })
    } catch {
      if (this.vault === vault) this.change({ warning: dataError })
    }
  }
  private announce() {
    try {
      localStorage.setItem(updated, crypto.randomUUID())
    } catch {
      /* local save still succeeded */
    }
    void this.sync()
  }
  start(csrf: string) {
    this.csrf = csrf
    const change = (event: StorageEvent) => {
      if (event.key === updated) {
        void this.sync()
        return
      }
      if (event.key !== preference && event.key !== null) return
      if (!enabled()) this.reset()
      else if (!this.vault) {
        this.change({ enabled: true })
        void this.open()
      }
    }
    // Storage that failed at launch is tried again when the owner returns.
    const retry = () => {
      const waiting = !this.vault && !this.state.unlocking && !!this.state.warning
      if (document.visibilityState === 'visible' && waiting && enabled() && supported()) void this.open(true)
    }
    window.addEventListener('storage', change)
    window.addEventListener('online', retry)
    document.addEventListener('visibilitychange', retry)
    if (enabled()) void this.open()
    return () => {
      window.removeEventListener('storage', change)
      window.removeEventListener('online', retry)
      document.removeEventListener('visibilitychange', retry)
      // A late unlock after a sign-out must never reopen the saved copies.
      this.load++
      this.epoch++
      this.vault = undefined
      this.hold(new Map())
    }
  }
  // Opening needs no choice from the owner. A browser that cannot store
  // drafts keeps them in this tab and never holds up typing or sending.
  private open = async (quiet = false) => {
    const n = ++this.load
    if (!supported()) {
      this.change({ unlocking: false, warning: dataError })
      return
    }
    if (!quiet) this.change({ unlocking: true, warning: '' })
    try {
      const opened = await within(
        unlock(this.csrf).then(async (vault) => ({ vault, copies: await listDrafts(vault.scope) })),
      )
      if (n !== this.load) return
      this.vault = opened.vault
      this.change({ unlocking: false, warning: '', copies: opened.copies, active: this.state.active })
      for (const [thread, draft] of this.entries()) void this.save(thread, draft)
    } catch {
      if (n === this.load) this.change({ unlocking: false, warning: dataError })
    }
  }
  enable = () => {
    try {
      localStorage.removeItem(preference)
    } catch {
      /* on is the default */
    }
    this.change({ enabled: true })
    return this.open()
  }
  private reset() {
    this.load++
    this.epoch++
    this.vault = undefined
    this.latest.clear()
    this.pending.clear()
    this.change({ ...blank(), enabled: false })
  }
  // Sign-out erases the saved copies and keeps the owner's choice.
  forget = async () => {
    this.reset()
    // A browser without a draft store has nothing to erase.
    if (!globalThis.indexedDB) return
    try {
      await eraseDrafts()
    } catch {
      this.change({
        warning: 'Could not clear stored drafts. Check browser storage before leaving this device.',
      })
    }
  }
  disable = async () => {
    try {
      localStorage.setItem(preference, 'off')
    } catch {
      /* still off until this window reloads */
    }
    await this.forget()
  }
  private async save(thread: string, draft?: Draft, required = false) {
    const vault = this.vault
    if (!vault) return
    const epoch = this.epoch
    if (
      !draft &&
      !this.state.active.has(thread) &&
      !this.pending.has(thread) &&
      !this.state.problems.has(thread)
    )
      return
    const n = (this.latest.get(thread) || 0) + 1
    this.latest.set(thread, n)
    const saving = new Set(this.state.saving)
    saving.add(thread)
    this.change({ saving })
    // An intervening send is a barrier. Wait for its version to be durable
    // before any POST that can create a run. Skip superseded keystrokes.
    const active = () => this.vault === vault && this.epoch === epoch && enabled()
    const work = async () => {
      if (!active()) {
        if (required) throw Error('Draft saving changed. Check this draft before sending.')
        return
      }
      if (!required && this.latest.get(thread) !== n) return
      const prior = this.state.active.get(thread)
      let slot: Slot | undefined
      try {
        if (draft) slot = await storeDraft(vault, home(thread), draft, prior, active)
        else if (prior) await removeDraft(prior)
      } catch (e) {
        // The storage event may arrive after this transaction. Never overwrite
        // another tab's revision and never strand this tab on a stale pointer.
        if (!(e instanceof ChangedDraft)) throw e
        if (draft) slot = await storeDraft(vault, home(thread), draft, undefined, active)
      }
      if (!active()) {
        if (required) throw Error('Draft saving changed. Check this draft before sending.')
        return
      }
      const current = new Map(this.state.active)
      if (slot) current.set(thread, slot)
      else current.delete(thread)
      const problems = new Map(this.state.problems)
      problems.delete(thread)
      // A copy that was just removed must not be offered again as saved.
      const copies = slot ? this.state.copies : this.state.copies.filter((copy) => copy.id !== prior?.id)
      this.change({ active: current, problems, copies })
      this.announce()
    }
    const task = (this.pending.get(thread) ?? Promise.resolve()).then(work)
    const handled = task
      .catch((e) => {
        if (!active()) return
        const problems = new Map(this.state.problems)
        problems.set(thread, explain(e))
        this.change({ problems })
      })
      .finally(() => {
        if (this.pending.get(thread) !== handled) return
        this.pending.delete(thread)
        const saving = new Set(this.state.saving)
        saving.delete(thread)
        this.change({ saving })
      })
    this.pending.set(thread, handled)
    return required ? task : handled
  }
  // Hand a draft from the composer to its outgoing message, or back. The one
  // stored copy goes with it, files included, so there is never a moment when
  // a crash could lose it. Later edits to either wait for the handover.
  move(from: string, to: string, draft: Draft) {
    super.delete(from)
    super.set(to, draft)
    this.latest.set(from, (this.latest.get(from) || 0) + 1)
    const waiting = [this.pending.get(from), this.pending.get(to)]
    const moved = Promise.all(waiting).then(() => {
      const slot = this.state.active.get(from)
      if (slot) {
        const active = new Map(this.state.active)
        active.delete(from)
        active.set(to, slot)
        this.change({ active })
      }
      for (const key of [from, to]) {
        if (this.pending.get(key) !== moved) continue
        this.pending.delete(key)
        const saving = new Set(this.state.saving)
        saving.delete(key)
        this.change({ saving })
      }
    })
    this.pending.set(from, moved)
    this.pending.set(to, moved)
  }
  // Whether the server has this message, even if its reply never arrived.
  async accepted(thread: string, requestId: string) {
    const receipt = await request<{ accepted: boolean }>(
      '/api/draft-recovery',
      { action: 'check', threadId: thread, requestId },
      this.csrf,
    )
    return receipt.accepted
  }
  update(thread: string, draft?: Draft) {
    if (draft) super.set(thread, draft)
    else super.delete(thread)
    void this.save(thread, draft)
  }
  async beforeSend(thread: string, draft: Draft) {
    // Without a store the draft lives in this tab. Sending works as usual.
    if (!this.vault) return true
    try {
      await within(this.save(thread, draft, true))
      return true
    } catch (e) {
      // A store that stopped answering never holds a message back.
      if (e instanceof Stalled) return true
      // Drafts switched off or a sign-out during Send is for the owner to check.
      if (!this.state.problems.has(thread)) throw Error(explain(e), { cause: e })
      // Full or failing storage never holds a message back either. Drop the
      // older copy first so a sent message cannot come back after a reload.
      const prior = this.state.active.get(thread)
      if (!prior) return true
      try {
        await within(removeDraft(prior))
      } catch (stale) {
        // The strip already shows this problem. Clearing after the send tries
        // again. A copy another tab took over is no longer this tab's to drop.
        if (!(stale instanceof ChangedDraft)) return true
      }
      const active = new Map(this.state.active)
      active.delete(thread)
      this.change({ active })
      this.announce()
      return true
    }
  }
  async discard(slot: Slot) {
    if (this.vault?.scope !== slot.scope) throw Error(dataError)
    await removeDraft(slot)
    this.announce()
  }
  async resume(slot: Slot, currentChat: () => boolean = () => true) {
    const vault = this.vault
    const epoch = this.epoch
    const thread = slot.thread
    if (!vault || this.has(thread)) throw Error('Finish the current draft before opening another.')
    const canRestore = () => currentChat() && this.epoch === epoch && enabled() && !this.has(thread)
    const draft = await restoreDraft(vault, slot, canRestore)
    if (!canRestore()) throw Error('Your draft changed. Reopen the saved copy.')
    if (draft.outgoing) {
      // Lost responses are checked by the original request ID. No text,
      // attachments or model call are part of a receipt check.
      if (await this.accepted(thread, draft.outgoing.id)) {
        if (this.epoch === epoch) await this.discard(slot)
        return
      }
    }
    if (!canRestore()) throw Error('Your draft changed. Reopen the saved copy.')
    // Claim this exact revision before inserting text in a composer.
    const claimed = await storeDraft(vault, thread, draft, slot, canRestore)
    if (!canRestore()) {
      this.announce()
      throw Error('Your draft changed. Reopen the saved copy.')
    }
    super.set(thread, draft)
    const current = new Map(this.state.active)
    current.set(thread, claimed)
    this.change({ active: current })
    this.announce()
    return draft
  }
  // The automatic path for a chat that opens with one saved copy. A copy
  // another open tab is editing is left for the owner to choose. The text is
  // placed in the same turn as the last check, before any new keystroke.
  async reopen(slot: Slot, currentChat: () => boolean, place: (draft: Draft) => void) {
    const put = async () => {
      const draft = await this.resume(slot, currentChat)
      if (draft) place(draft)
      return draft ? 'placed' : 'sent'
    }
    const manager = locks()
    if (!manager) return put()
    return manager.request(lockName(slot.id), { ifAvailable: true }, (lock) => (lock ? put() : 'busy'))
  }
}

export async function clearOnSignOut() {
  try {
    if (enabled()) await eraseDrafts()
  } catch {
    /* Sign-out still revokes the server key even if storage was blocked. */
  }
}
export function useDraftBook(csrf: string) {
  const [book] = useState(() => new DraftBook())
  useEffect(() => book.start(csrf), [book, csrf])
  return book
}
