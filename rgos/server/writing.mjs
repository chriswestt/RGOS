import { randomUUID } from 'node:crypto'

// Decode only the leading, top-level "text" in a chat envelope. Never expose
// a partial tool suggestion, question, handoff or any other surrounding JSON.
export function answerPrefix(raw) {
  const start = /^\s*(?:\x60{3}(?:json)?\s*)?\{\s*"text"\s*:\s*"/.exec(raw)
  if (!start) return ''
  const from = start[0].length
  let end = from
  while (end < raw.length && raw[end] !== '"') {
    const width = raw[end] === '\\' ? (raw[end + 1] === 'u' ? 6 : 2) : 1
    if (end + width > raw.length) break
    end += width
  }
  try {
    const text = JSON.parse('"' + raw.slice(from, end) + '"').replace(/[\ud800-\udbff]$/, '')
    return text.length <= 32000 && !text.includes('\0') ? text : ''
  } catch {
    return ''
  }
}

// Disposable reply previews bypass the transcript, job ledger, push and
// normal snapshot invalidation. At most one per live job. A new provider
// attempt always gets a fresh identity, even on resume of the same message.
export function createWriting() {
  const readers = new Set()
  const active = new Map()
  function send(fn, id, text) {
    try {
      fn({ id, text })
    } catch {
      // A disconnected viewer cannot affect the generation.
    }
  }
  function subscribe(fn) {
    readers.add(fn)
    for (const entry of active.values()) entry.replay(fn)
    return () => readers.delete(fn)
  }
  function begin(signal, allowed) {
    const id = randomUUID()
    let raw = '',
      shown = '',
      timer,
      ended = false
    function publish(text) {
      if (shown === text) return
      shown = text
      for (const fn of readers) send(fn, id, text)
    }
    function close() {
      if (ended) return
      ended = true
      active.delete(id)
      clearTimeout(timer)
      signal.removeEventListener('abort', close)
      raw = ''
      publish('')
    }
    function check() {
      if (ended) return false
      try {
        if (!signal.aborted && allowed()) return true
      } catch {}
      close()
      return false
    }
    function flush() {
      timer = undefined
      if (!check()) return
      const next = answerPrefix(raw)
      if (next.startsWith(shown)) publish(next)
      else close()
    }
    const stream = {
      id,
      close,
      check,
      append(part) {
        if (ended || !part || typeof part !== 'string') return
        if (raw.length + part.length > 64000) return close()
        raw += part
        // Send whole prefixes. Slow devices can drop intermediate frames
        // without corrupting multi-byte text or needing another API call.
        timer ??= setTimeout(flush, shown.length < 4096 ? 110 : 330)
      },
      replay(fn) {
        if (shown && check()) send(fn, id, shown)
      },
    }
    active.set(id, stream)
    signal.addEventListener('abort', close, { once: true })
    if (signal.aborted) close()
    return stream
  }
  return {
    begin,
    subscribe,
    recheck() {
      for (const entry of active.values()) entry.check()
    },
  }
}
