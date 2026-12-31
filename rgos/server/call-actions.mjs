// The owner types a destination, reviews the exact request, then approves
// that one request. No model has access to this capability or its receipts.
import { randomUUID } from 'node:crypto'
import { normalizePhone, startPhone, readPhone, stopPhone } from './call-phone.mjs'
import { normalizeMeeting, startMeeting, readMeeting, stopMeeting } from './call-meeting.mjs'

const ttl = 3 * 60_000
const services = {
  phone: { normalize: normalizePhone, start: startPhone, read: readPhone, stop: stopPhone },
  meeting: { normalize: normalizeMeeting, start: startMeeting, read: readMeeting, stop: stopMeeting },
}
const error = (message) => Object.assign(Error(message), { expose: true })
const requireInput = (ok, message = 'Check the call details and review again.') => {
  if (!ok) throw error(message)
}
const fields = (input, ...extra) => {
  const keys = ['action', 'threadId', ...extra]
  requireInput(Object.keys(input).length === keys.length && keys.every((k) => Object.hasOwn(input, k)))
}
const uuid = (v) => typeof v === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(v)
function preview(kind, plan) {
  if (kind === 'phone') return { label: plan.name, target: '••• ' + plan.number.slice(-4) }
  const host = new URL(plan.url).hostname
  return {
    label: plan.name,
    target: host === 'meet.google.com' ? 'Google Meet' : host.includes('zoom.') ? 'Zoom' : 'Microsoft Teams',
  }
}

export function createCallActions(db, now = Date.now) {
  // Persist only routing IDs and a masked receipt. Full destinations, goals,
  // transcripts, sign-in credentials and review tokens do not enter this table.
  db.exec(`CREATE TABLE IF NOT EXISTS call_receipts (
    id TEXT PRIMARY KEY, threadId TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL,
    target TEXT NOT NULL, account TEXT NOT NULL, remoteId TEXT, state TEXT NOT NULL,
    updatedAt INTEGER NOT NULL);
    CREATE INDEX IF NOT EXISTS call_history ON call_receipts(threadId,updatedAt DESC);
    UPDATE call_receipts SET state='unknown' WHERE state IN ('starting','stopping');`)
  const getName = db.prepare('SELECT title FROM threads WHERE id=? AND isGroup=0')
  const receipt = db.prepare('SELECT * FROM call_receipts WHERE threadId=? AND id=?')
  const history = db.prepare(
    'SELECT id,kind,label,target,state,updatedAt,remoteId FROM call_receipts WHERE threadId=? ORDER BY updatedAt DESC,rowid DESC LIMIT 100',
  )
  const reserve = db.prepare("INSERT INTO call_receipts VALUES(?,?,?,?,?,?,NULL,'starting',?)")
  const update = db.prepare(
    'UPDATE call_receipts SET state=?,updatedAt=?,remoteId=COALESCE(?,remoteId) WHERE id=?',
  )
  const ongoing = db.prepare(`SELECT 1 FROM call_receipts WHERE threadId=? AND kind=? AND
    (state IN ('starting','pending','active','stopping') OR (state='unknown' AND updatedAt>?))`)
  const reviews = new Map(),
    busy = new Set()
  let closed = false
  function forget(token) {
    clearTimeout(reviews.get(token)?.timer)
    reviews.delete(token)
  }
  function check(session, id) {
    requireInput(!closed && session.valid(), 'Sign in again to review this action.')
    const name = uuid(id) && getName.get(id)?.title
    requireInput(name, 'Open a direct conversation with a bot.')
    return name
  }
  function unique(threadId, kind) {
    requireInput(
      !ongoing.get(threadId, kind, now() - ttl),
      'Check the previous request in History before starting another. After an uncertain result wait at least three minutes and check the provider first.',
    )
  }
  const visible = ({ id, kind, label, target, state, updatedAt, remoteId }) => ({
    id,
    kind,
    label,
    target,
    state,
    updatedAt,
    canRefresh: !!remoteId,
  })
  async function action(data, session, integrations) {
    requireInput(data && typeof data === 'object' && !Array.isArray(data))
    const { threadId, action, token, id } = data
    const name = check(session, threadId)
    if (action === 'list') {
      fields(data)
      return { configured: !!integrations?.configured, entries: history.all(threadId).map(visible) }
    }
    if (action === 'discard') {
      fields(data, 'token')
      const saved = reviews.get(token)
      if (saved && saved.session === session.key && saved.threadId === threadId) forget(token)
      return { discarded: true }
    }
    requireInput(
      integrations?.configured && typeof integrations.callSession === 'function',
      'Configure Composio on the host and connect the calling service first.',
    )
    if (action === 'prepare') {
      const { kind } = data
      requireInput(kind === 'phone' || kind === 'meeting')
      if (kind === 'phone') fields(data, 'kind', 'number', 'goal')
      else fields(data, 'kind', 'url')
      const plan = services[kind].normalize({ name, number: data.number, goal: data.goal, url: data.url })
      unique(threadId, kind)
      // The review does not contact the phone or meeting provider.
      const { account } = await integrations.callSession(kind, session)
      requireInput(check(session, threadId) === name)
      unique(threadId, kind)
      for (const [k, v] of reviews) if (v.session === session.key && v.threadId === threadId) forget(k)
      requireInput(reviews.size < 32, 'Close an existing review or wait three minutes.')
      const key = randomUUID(),
        expires = now() + ttl
      const timer = setTimeout(() => forget(key), ttl)
      timer.unref()
      reviews.set(key, { kind, plan, threadId, name, account, session: session.key, timer, expires })
      return { token: key, expires, kind, plan: { ...plan } }
    }
    if (action === 'approve') {
      fields(data, 'token', 'approved', 'consent')
      requireInput(data.approved === true && data.consent === true && uuid(token))
      const saved = reviews.get(token)
      const current = () =>
        requireInput(
          saved &&
            saved.session === session.key &&
            saved.threadId === threadId &&
            saved.name === check(session, threadId) &&
            reviews.get(token) === saved &&
            saved.expires > now(),
          'Review expired or changed. Check History before trying again.',
        )
      current()
      const { kind, plan, account } = saved
      const key = threadId + ':' + kind
      requireInput(!busy.has(key), 'A request is already being checked.')
      busy.add(key)
      let claimed = false
      const localId = randomUUID()
      try {
        const channel = await integrations.callSession(kind, session)
        requireInput(channel.account === account, 'The connected account changed. Review the request again.')
        current()
        const { label, target } = preview(kind, plan)
        const remote = await services[kind].start(plan, (method, url, body) => {
          // There is no yield between final checks, one durable reservation
          // and dispatch. An ambiguous acknowledgement must never redial.
          requireInput(!claimed && method === 'POST')
          current()
          unique(threadId, kind)
          reserve.run(localId, threadId, kind, label, target, account, now())
          claimed = true
          for (const [k, v] of reviews) if (v.threadId === threadId && v.kind === kind) forget(k)
          return channel.proxy(method, url, body)
        })
        requireInput(claimed && typeof remote === 'string' && remote.length > 0 && remote.length <= 160)
        if (!closed) update.run('pending', now(), remote, localId)
      } catch (e) {
        forget(token)
        if (!claimed) throw e
        if (!closed) update.run('unknown', now(), null, localId)
      } finally {
        busy.delete(key)
      }
      check(session, threadId)
      return { entry: visible(receipt.get(threadId, localId)) }
    }
    const stop = action === 'stop'
    requireInput((stop || action === 'refresh') && uuid(id))
    if (stop) {
      fields(data, 'id', 'confirmed')
      requireInput(data.confirmed === true)
    } else fields(data, 'id')
    const row = receipt.get(threadId, id)
    requireInput(
      row?.remoteId,
      'Could not confirm a provider ID. Check the provider dashboard before trying again.',
    )
    requireInput(!busy.has(id), 'Wait for the current check to finish.')
    if (stop) requireInput(['pending', 'active'].includes(row.state), 'Refresh the request status first.')
    busy.add(id)
    let stopping = false
    try {
      const channel = await integrations.callSession(row.kind, session)
      requireInput(
        channel.account === row.account,
        'Reconnect the original Composio account before continuing.',
      )
      check(session, threadId)
      const service = services[row.kind]
      if (stop) {
        const accepted = await service.stop(row.remoteId, (method, url, body) => {
          check(session, threadId)
          requireInput(!stopping && method === 'POST')
          update.run('stopping', now(), null, id)
          stopping = true
          return channel.proxy(method, url, body)
        })
        requireInput(stopping && accepted === true)
        // Only the provider's subsequent status can establish that it ended.
        check(session, threadId)
        return { entry: visible(receipt.get(threadId, id)) }
      }
      const details = await service.read(row.remoteId, (method, url) => {
        requireInput(method === 'GET')
        check(session, threadId)
        return channel.proxy(method, url)
      })
      check(session, threadId)
      const { state, summary, transcript, truncated } = details
      requireInput(
        ['pending', 'active', 'ended', 'failed'].includes(state),
        'Check the status in your provider dashboard.',
      )
      update.run(state, now(), null, id)
      return {
        entry: visible(receipt.get(threadId, id)),
        ...(summary && { summary }),
        ...(transcript && { transcript }),
        ...(truncated && { truncated: true }),
      }
    } catch (e) {
      if (stopping && !closed) {
        update.run('unknown', now(), null, id)
        return { entry: visible(receipt.get(threadId, id)) }
      }
      throw e
    } finally {
      busy.delete(id)
    }
  }
  return {
    action,
    close() {
      closed = true
      for (const key of reviews.keys()) forget(key)
    },
  }
}
