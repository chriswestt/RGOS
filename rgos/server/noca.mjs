// One line between this worker and the owner's Mac. The Mac always dials out,
// so it opens no port and works whether RGOS runs on that Mac or on a server.
import { createHash, randomInt, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { validateVisionPng } from './vision.mjs'

const digest = (text) => createHash('sha256').update(text).digest()
const same = (a, b) => a.length === b.length && timingSafeEqual(a, b)
const coded = (code) => Object.assign(Error(code), { code })
const alphabet = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'
const label = (value) =>
  typeof value === 'string' && value.trim() ? value.replace(/[\x00-\x1f\x7f]/g, ' ').trim().slice(0, 60) : 'Mac'

export function createComputerLink({ directory, changed = () => {}, now = Date.now, wait = 20000 }) {
  const file = join(directory, 'computer-link.json')
  let link
  try {
    const saved = JSON.parse(readFileSync(file, 'utf8'))
    if (/^[a-f0-9]{64}$/.test(saved.hash)) link = { hash: saved.hash, name: label(saved.name) }
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('Could not read the linked computer. Connect it again.')
  }
  let offer, session, poll, sent, last
  let seen = 0,
    ready = false,
    problem = null,
    closed = false
  const queue = []

  const online = () => !!link && (!!poll || !!sent || now() - seen < 15000)
  function status() {
    if (!link) return { linked: false }
    const on = online()
    return {
      linked: true,
      name: link.name,
      online: on,
      ready: on && ready,
      ...(on && !ready && problem ? { problem } : {}),
      busy: !!session,
    }
  }
  function announce() {
    const next = JSON.stringify(status())
    if (next === last || closed) return
    last = next
    changed()
  }
  function save(next) {
    link = next
    if (!next) return rmSync(file, { force: true })
    const temporary = file + '.' + randomUUID()
    writeFileSync(temporary, JSON.stringify(next), { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temporary, file)
  }
  function fail(entry, code) {
    clearTimeout(entry.timer)
    entry.reject(coded(code))
  }
  function drop(code) {
    for (const entry of queue.splice(0)) fail(entry, code)
    if (sent) fail(sent, code)
    sent = undefined
    ready = false
    seen = 0
    poll?.(null)
  }
  function deliver() {
    if (!poll || sent || !queue.length) return
    sent = queue.shift()
    poll({ id: sent.id, ...sent.command })
  }

  return {
    status,
    // The owner's screen shows a short code. It is single use, expires and
    // allows a few typos. The Mac trades it for a key only that Mac keeps.
    offer() {
      const code = Array.from({ length: 10 }, () => alphabet[randomInt(alphabet.length)]).join('')
      offer = { hash: digest(code), until: now() + 10 * 60 * 1000, tries: 5 }
      return { code: code.slice(0, 5) + '-' + code.slice(5), minutes: 10 }
    },
    pair({ code, name } = {}) {
      if (!offer || now() > offer.until || offer.tries-- <= 0) return (offer = undefined)
      const typed = typeof code === 'string' ? code.toUpperCase().replace(/[^A-Z0-9]/g, '') : ''
      if (!same(digest(typed), offer.hash)) return
      offer = undefined
      drop('computer_offline')
      const key = randomBytes(32).toString('hex')
      save({ hash: digest(key).toString('hex'), name: label(name) })
      announce()
      return { key }
    },
    disconnect() {
      offer = undefined
      session?.end('computer_unlinked')
      drop('computer_unlinked')
      save(undefined)
      announce()
    },
    authorized(header) {
      const key = /^Bearer ([a-f0-9]{64})$/.exec(header ?? '')?.[1]
      return !!link && !!key && same(digest(key), Buffer.from(link.hash, 'hex'))
    },
    // Long poll. A newer poll from the same Mac replaces an older one, and a
    // command whose answer never came back is failed instead of being repeated.
    next(info = {}, signal) {
      poll?.(null)
      if (sent) fail(sent, 'computer_offline')
      sent = undefined
      seen = now()
      ready = info.ready === true
      problem = ['permission', 'locked', 'starting'].includes(info.problem) ? info.problem : null
      return new Promise((resolve) => {
        const finish = (command) => {
          if (poll !== finish) return
          poll = undefined
          clearTimeout(timer)
          signal?.removeEventListener('abort', gone)
          seen = now()
          resolve(command)
        }
        const gone = () => finish(null)
        const timer = setTimeout(gone, wait)
        poll = finish
        signal?.addEventListener('abort', gone, { once: true })
        announce()
        deliver()
      })
    },
    result({ id, ok, code, image, ...data } = {}) {
      if (!sent || sent.id !== id) return false
      const entry = sent
      sent = undefined
      seen = now()
      if (!ok) {
        fail(entry, code === 'permission' ? 'computer_permission' : 'computer_failed')
        return true
      }
      if (entry.command.type === 'capture') {
        const png = typeof image === 'string' ? Buffer.from(image, 'base64') : undefined
        const size = (n) => Number.isInteger(n) && n > 0 && n <= 1536
        if (
          !png ||
          png.length > 3.75 * 1024 * 1024 ||
          !validateVisionPng(png) ||
          !size(data.width) ||
          !size(data.height) ||
          png.readUInt32BE(16) !== data.width ||
          png.readUInt32BE(20) !== data.height
        ) {
          fail(entry, 'computer_failed')
          return true
        }
        data.image = png
        data.displays = Number.isInteger(data.displays) ? Math.min(Math.max(data.displays, 1), 16) : 1
        data.display = entry.command.display
      }
      clearTimeout(entry.timer)
      entry.resolve(data)
      return true
    },
    // One bot at a time holds the mouse. The run's Stop button aborts `signal`.
    open(runId, signal) {
      if (!link) throw coded('computer_unlinked')
      if (session) throw coded('computer_busy')
      if (!online()) throw coded('computer_offline')
      if (!ready) throw coded(problem === 'starting' ? 'computer_starting' : 'computer_permission')
      const stopping = new AbortController()
      let over, question
      const current = {
        runId,
        end(code) {
          over ??= code
          stopping.abort()
          if (session === current) session = undefined
        },
        call(command, timeout = 90000) {
          if (over) return Promise.reject(coded(over))
          return new Promise((resolve, reject) => {
            const entry = { id: randomUUID(), command, resolve, reject }
            const stop = () => {
              const at = queue.indexOf(entry)
              if (at >= 0) queue.splice(at, 1)
              fail(entry, over ?? 'stopped')
            }
            entry.timer = setTimeout(() => {
              const at = queue.indexOf(entry)
              if (at >= 0) queue.splice(at, 1)
              if (sent === entry) sent = undefined
              reject(coded('computer_offline'))
            }, timeout)
            const either = AbortSignal.any([signal, stopping.signal])
            if (either.aborted) return stop()
            either.addEventListener('abort', stop, { once: true })
            queue.push(entry)
            deliver()
          })
        },
        // The question is shown with the run's progress. An unanswered one
        // frees the Mac after a while. The owner can resume the paused run.
        ask(limit = 30 * 60 * 1000) {
          if (over) return Promise.reject(coded(over))
          return new Promise((resolve, reject) => {
            const either = AbortSignal.any([signal, stopping.signal])
            const settle = (fn, value) => {
              clearTimeout(timer)
              either.removeEventListener('abort', stop)
              question = undefined
              fn(value)
            }
            const stop = () => settle(reject, coded(over ?? 'stopped'))
            const timer = setTimeout(() => settle(reject, coded('computer_waiting')), limit)
            question = () => settle(resolve)
            if (either.aborted) return stop()
            either.addEventListener('abort', stop, { once: true })
          })
        },
        answer() {
          if (!question) return false
          question()
          return true
        },
        close() {
          signal.removeEventListener('abort', current.close)
          if (session !== current) return
          session = undefined
          over ??= 'stopped'
          stopping.abort()
          // Let the Mac clear its notice and sleep hold. Nobody waits for it.
          const entry = { id: randomUUID(), command: { type: 'end' }, resolve() {}, reject() {} }
          entry.timer = setTimeout(() => {}, 0)
          queue.push(entry)
          deliver()
          announce()
        },
      }
      session = current
      // Stop frees the Mac at once, even if a model request is slow to end.
      signal.addEventListener('abort', current.close, { once: true })
      announce()
      return current
    },
    answer: (runId) => session?.runId === runId && session.answer(),
    holding: () => session?.runId,
    close() {
      closed = true
      session?.end('stopped')
      drop('stopped')
    },
  }
}
