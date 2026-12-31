// An owner chooses to turn one finished direct answer into one unsent draft.
// Providers have no write handle. The browser receives an opaque, expiring
// review token. Only the exact reviewed fields can reach the pinned mailbox.
import { randomUUID } from 'node:crypto'
const ttl = 180000
const issue = (message) => Object.assign(Error(message), { expose: true })
const required = (condition, message = 'Review this draft again.') => {
  if (!condition) throw issue(message)
}
const fields = (item, keys) =>
  Object.keys(item).length === keys.length && keys.every((key) => Object.hasOwn(item, key))
const invalidText = (value) =>
  typeof value !== 'string' || !value.isWellFormed() || /[\p{Cc}\p{Cf}]/u.test(value.replaceAll('\u200d', ''))
export function mailboxAddress(value) {
  if (invalidText(value) || value.length > 254) return false
  const [name, domain, ...extra] = value.split('@')
  return (
    !extra.length &&
    !!domain &&
    domain.includes('.') &&
    !!name &&
    name.length <= 64 &&
    name.split('.').every((x) => /^[a-zA-Z0-9_+%-]+$/.test(x)) &&
    domain.split('.').every((x) => /^[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?$/.test(x))
  )
}
function payload(input) {
  const { to, subject, body } = input
  required(to === '' || mailboxAddress(to), 'Enter one email address or leave To blank.')
  required(
    !invalidText(subject) && subject.length <= 180 && subject.trim(),
    'Use a subject of up to 180 characters on one line.',
  )
  required(
    typeof body === 'string' &&
      body.length <= 12000 &&
      body.trim() &&
      !invalidText(body.replace(/[\n\t]/g, '')),
    'Use plain text up to 12,000 characters. Remove any hidden formatting.',
  )
  return { to, subject, body }
}
// Split on code points to keep each RFC 2047 encoded word under 75 characters.
function subjectWords(subject) {
  let piece = ''
  const words = []
  for (const symbol of subject) {
    if (Buffer.byteLength(piece + symbol) > 42) {
      words.push(piece)
      piece = ''
    }
    piece += symbol
  }
  return [...words, piece].map((s) => '=?UTF-8?B?' + Buffer.from(s).toString('base64') + '?=').join('\r\n ')
}
function rawMail({ to, subject, body }) {
  const lines = [
    ...(to ? ['To: ' + to] : []),
    'Subject: ' + subjectWords(subject),
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    ...Buffer.from(body.replaceAll('\n', '\r\n'))
      .toString('base64')
      .match(/.{1,76}/g),
  ]
  return Buffer.from(lines.join('\r\n')).toString('base64url')
}
export function createDraftActions(db, notify, { now = Date.now } = {}) {
  db.exec(`CREATE TABLE IF NOT EXISTS gmail_drafts(
    messageId TEXT PRIMARY KEY REFERENCES messages ON DELETE CASCADE,
    id TEXT NOT NULL UNIQUE, status TEXT NOT NULL,updatedAt INTEGER NOT NULL);
    UPDATE gmail_drafts SET status='unknown' WHERE status='saving';`)
  const review = new Map()
  const checking = new Set()
  let closed = false
  const find = db.prepare(`SELECT m.runId,m.threadId FROM messages m JOIN threads t ON t.id=m.threadId
    JOIN runs r ON r.id=m.runId JOIN jobs j ON j.messageId=m.id
    WHERE m.id=? AND t.isGroup=0 AND r.threadId=m.threadId AND m.botId IS NOT NULL
    AND j.parent IS NULL AND j.state='done' AND m.status='done' AND r.status='done'
    AND m.runId NOT IN (SELECT runId FROM effective_exclusions)`)
  const receipt = db.prepare('SELECT status,updatedAt FROM gmail_drafts WHERE messageId=?')
  const reserve = db.prepare("INSERT INTO gmail_drafts VALUES(?,?,'saving',?)")
  const finish = db.prepare('UPDATE gmail_drafts SET status=?,updatedAt=? WHERE messageId=? AND id=?')
  function forget(key) {
    clearTimeout(review.get(key)?.timer)
    review.delete(key)
  }
  function source(id, session) {
    required(!closed && session.valid(), 'Sign in again to review the draft.')
    const row = find.get(id)
    required(row, 'Choose a completed direct answer available for recall.')
    return row
  }
  async function action(data, session, integrations) {
    const id = data?.messageId
    required(typeof id === 'string' && /^[\w-]{1,80}$/.test(id))
    if (data.action === 'discard') {
      required(!closed && session.valid())
      required(fields(data, ['action', 'messageId', 'token']) && typeof data.token === 'string')
      const item = review.get(data.token)
      if (item?.id === id && item.session === session.key) forget(data.token)
      return { status: 'discarded' }
    }
    const { runId, threadId } = source(id, session)
    const existing = receipt.get(id)
    const changed = () => notify({ type: 'draft', runId, threadId })
    if (data.action === 'status') {
      required(fields(data, ['action', 'messageId']))
      return existing || { status: integrations?.configured ? 'ready' : 'setup' }
    }
    required(integrations?.configured, 'Connect Gmail through Composio first.')
    if (data.action === 'prepare') {
      const keys = ['action', 'messageId', 'to', 'subject', 'body']
      required(
        fields(data, keys) ||
          (fields(data, [...keys, 'connection']) &&
            typeof data.connection === 'string' &&
            /^[a-f0-9]{32}$/.test(data.connection)),
      )
      if (existing) return existing
      const content = payload(data)
      const account = await integrations.mailbox(data.connection)
      source(id, session)
      const prior = receipt.get(id)
      if (prior) return prior
      if (account.choices) return { status: 'ready', choices: account.choices }
      for (const [token, item] of review) if (item.id === id && item.session === session.key) forget(token)
      required(review.size < 32, 'Too many open reviews. Close another or try again in three minutes.')
      const token = randomUUID()
      const timer = setTimeout(() => forget(token), ttl)
      timer.unref()
      review.set(token, { timer, id, session: session.key, account, content, expires: now() + ttl })
      return { status: 'review', token, mailbox: account.address, ...content }
    }
    required(
      data.action === 'approve' &&
        data.approved === true &&
        typeof data.token === 'string' &&
        fields(data, ['action', 'messageId', 'token', 'approved']),
    )
    if (existing) return existing
    const item = review.get(data.token)
    required(
      item && item.id === id && item.session === session.key && item.expires > now(),
      'Review expired. Check the account and contents again.',
    )
    required(!checking.has(id), 'Another review is in progress. Check the draft status.')
    checking.add(id)
    let claimed = false
    try {
      // Do all network checks before the irreversible boundary. No await is
      // permitted between this callback and the single Composio write.
      const saved = await item.account.save(rawMail(item.content), () => {
        source(id, session)
        required(item.expires > now() && item === review.get(data.token) && !receipt.get(id))
        reserve.run(id, data.token, now())
        claimed = true
        for (const [key, record] of review) if (record.id === id) forget(key)
        changed()
      })
      required(claimed)
      const status = saved ? 'saved' : 'unknown'
      if (!closed) {
        finish.run(status, now(), id, data.token)
        changed()
      }
      return { status, accepted: true }
    } catch (error) {
      if (claimed) {
        if (!closed) {
          finish.run('unknown', now(), id, data.token)
          changed()
        }
        return { status: 'unknown' }
      }
      forget(data.token)
      throw error?.expose
        ? error
        : issue('Could not verify this mailbox. Check the connection and review again.')
    } finally {
      checking.delete(id)
    }
  }
  return {
    action,
    revokeExcluded() {
      // Excluding an earlier request also revokes approvals for its revisions.
      // Restoring recall must never revive a pending or in-flight authorization.
      for (const [key, item] of review) if (!find.get(item.id)) forget(key)
    },
    close() {
      closed = true
      for (const key of review.keys()) forget(key)
    },
  }
}
