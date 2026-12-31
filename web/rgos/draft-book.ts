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
const enabled = () => {
  try {
    return localStorage.getItem(preference) === 'on'
  } catch {
    return false
  }
}
const dataError = 'Draft recovery is unavailable. Keep this tab open or check your storage settings.'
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
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
  snapshot = () => this.state
  private change(update: Partial<View>) {
    this.state = { ...this.state, ...update }
    for (const notify of this.listeners) notify()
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
      if (enabled()) void this.enable()
      else this.reset()
    }
    window.addEventListener('storage', change)
    if (enabled()) void this.enable()
    return () => {
      window.removeEventListener('storage', change)
      // A late unlock after a sign-out must never restore the preference.
      this.load++
      this.epoch++
      this.vault = undefined
    }
  }
  enable = async () => {
    const n = ++this.load
    this.change({ unlocking: true, warning: '' })
    try {
      if (!globalThis.indexedDB || !crypto?.subtle) throw Error(dataError)
      const vault = await unlock(this.csrf)
      const copies = await listDrafts(vault.scope)
      if (n !== this.load) return
      localStorage.setItem(preference, 'on')
      this.vault = vault
      this.change({ enabled: true, unlocking: false, warning: '', copies })
      for (const [thread, draft] of this.entries()) void this.save(thread, draft)
    } catch {
      if (n === this.load) this.change({ unlocking: false, warning: dataError })
    }
  }
  private reset() {
    this.load++
    this.epoch++
    this.vault = undefined
    this.latest.clear()
    this.pending.clear()
    this.change({ ...blank(), enabled: false })
  }
  disable = async () => {
    this.reset()
    try {
      localStorage.removeItem(preference)
      await eraseDrafts()
    } catch {
      this.change({
        warning: 'Could not clear stored drafts. Check browser storage before leaving this device.',
      })
    }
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
        if (required) throw Error('Recovery changed. Check this draft before sending.')
        return
      }
      if (!required && this.latest.get(thread) !== n) return
      const prior = this.state.active.get(thread)
      let slot: Slot | undefined
      try {
        if (draft) slot = await storeDraft(vault, thread, draft, prior, active)
        else if (prior) await removeDraft(prior)
      } catch (e) {
        // The storage event may arrive after this transaction. Never overwrite
        // another tab's revision and never strand this tab on a stale pointer.
        if (!(e instanceof ChangedDraft)) throw e
        if (draft) slot = await storeDraft(vault, thread, draft, undefined, active)
      }
      if (!active()) {
        if (required) throw Error('Recovery changed. Check this draft before sending.')
        return
      }
      const current = new Map(this.state.active)
      if (slot) current.set(thread, slot)
      else current.delete(thread)
      const problems = new Map(this.state.problems)
      problems.delete(thread)
      this.change({ active: current, problems })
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
  update(thread: string, draft?: Draft) {
    if (draft) super.set(thread, draft)
    else super.delete(thread)
    void this.save(thread, draft)
  }
  async beforeSend(thread: string, draft: Draft) {
    if (!this.state.enabled) return true
    if (!this.vault || this.state.unlocking)
      throw Error('Draft recovery needs to reconnect. Check Settings → General.')
    try {
      await this.save(thread, draft, true)
      return true
    } catch (e) {
      // The recovery strip already shows this problem. Don't duplicate the
      // warning as a permanent send error after storage becomes available.
      if (this.state.problems.has(thread)) return false
      throw Error(explain(e), { cause: e })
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
      const receipt = await request<{ accepted: boolean }>(
        '/api/draft-recovery',
        { action: 'check', threadId: thread, requestId: draft.outgoing.id },
        this.csrf,
      )
      if (receipt.accepted) {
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
}

export async function clearOnSignOut() {
  try {
    if (enabled()) {
      localStorage.removeItem(preference)
      await eraseDrafts()
    }
  } catch {
    /* Sign-out still revokes the server key even if storage was blocked. */
  }
}
export function useDraftBook(csrf: string) {
  const [book] = useState(() => new DraftBook())
  useEffect(() => book.start(csrf), [book, csrf])
  return book
}
