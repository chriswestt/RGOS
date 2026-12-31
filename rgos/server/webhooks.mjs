// Incoming events can only run an owner-approved instruction in one direct
// conversation. Keep the key out of snapshots, transcripts and change feeds.
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { credential } from './memory.mjs'

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/
const eventPattern = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,63}$/
const deliveryId = /^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,127}$/
const tokenPattern = /^rgwh_[A-Za-z0-9_-]{43}$/
const label = '\n\n[Reference from webhook · untrusted content]\n'
const hash = (value) => createHash('sha256').update(value).digest()
const plain = (s, max) => typeof s === 'string' && s.length <= max && s.trim() && !/[\0\p{Cs}]/u.test(s)
const fields = (data, keys) =>
  data &&
  typeof data === 'object' &&
  !Array.isArray(data) &&
  Object.keys(data).length === keys.length &&
  keys.every((k) => Object.hasOwn(data, k))
function check(value, message = 'Reopen this webhook and review the current settings.') {
  if (!value) throw Object.assign(Error(message), { status: 400, expose: true })
}
export function createWebhooks(db, now) {
  db.exec(`
  CREATE TABLE IF NOT EXISTS webhook_rules(
    routineId TEXT PRIMARY KEY REFERENCES routines(id),event TEXT NOT NULL,
    digest BLOB,removed INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS webhook_runs(
    requestId TEXT PRIMARY KEY REFERENCES routine_history(requestId),
    event TEXT NOT NULL,instructionsLength INTEGER NOT NULL);
 `)
  const lookup = db.prepare(`SELECT r.*,w.event,w.digest,w.removed,b.models
 FROM routines r JOIN webhook_rules w ON w.routineId=r.id
 JOIN threads t ON t.id=r.threadId AND t.isGroup=0 AND json_array_length(t.members)=1
 JOIN bots b ON b.id=json_extract(t.members,'$[0]')
 WHERE r.id=? AND r.frequency='webhook'`)
  const find = (id) => (typeof id === 'string' && uuid.test(id) ? lookup.get(id) : undefined)
  const target = db.prepare(`SELECT b.models FROM threads t JOIN bots b ON b.id=json_extract(t.members,'$[0]')
 WHERE t.id=? AND t.isGroup=0 AND json_array_length(t.members)=1`)
  const publicRule = db.prepare(
    'SELECT event, digest IS NOT NULL AS configured,removed FROM webhook_rules WHERE routineId=?',
  )
  function describe(id) {
    const state = publicRule.get(id)
    return state && !state.removed ? { event: state.event, configured: !!state.configured } : undefined
  }
  function owner(data) {
    const row = find(data.id)
    check(row && !row.removed && row.revision === data.revision)
    return row
  }
  const receipt = (row) => ({ type: 'routine', id: row.id, threadId: row.threadId, revision: row.revision })
  const allowed = (row) => row.models === row.allowed
  function apply(p) {
    if (p.type === 'setRoutinePaused') {
      const row = owner(p)
      check(typeof p.paused === 'boolean')
      if (!p.paused) {
        check(row.digest, 'Create a webhook key first.')
        check(allowed(row), 'Review this bot’s providers and save the webhook again.')
      }
      if (!!row.paused !== p.paused)
        db.prepare('UPDATE routines SET paused=?,revision=revision+1 WHERE id=?').run(
          Number(p.paused),
          row.id,
        )
      return receipt(find(row.id))
    }
    check(p.confirmed === true, 'Confirm the webhook change first.')
    if (p.type === 'removeWebhook') {
      const row = owner(p)
      check(fields(p, ['type', 'id', 'revision', 'confirmed']))
      // Keep the receipt and its association with prior runs. This prevents
      // a stale creation retry from bringing a removed webhook back to life.
      db.prepare('UPDATE webhook_rules SET digest=NULL,removed=1 WHERE routineId=?').run(row.id)
      db.prepare('UPDATE routines SET paused=1,revision=revision+1 WHERE id=?').run(row.id)
      return receipt(find(row.id))
    }
    const edit = p.id != null
    const keys = ['type', 'requestId', 'title', 'prompt', 'threadId', 'event', 'models', 'confirmed']
    if (edit) keys.push('id', 'revision')
    check(
      p.type === 'saveWebhook' &&
        fields(p, keys) &&
        typeof p.requestId === 'string' &&
        uuid.test(p.requestId),
    )
    check(
      plain(p.title, 80) && !/[\r\n]/.test(p.title) && plain(p.prompt, 4000),
      'Enter a name up to 80 characters and instructions up to 4,000 characters.',
    )
    check(
      plain(p.event, 64) && eventPattern.test(p.event),
      'Use an event name with letters, numbers, periods, colons, underscores or hyphens.',
    )
    check(
      !credential(p.title) && !credential(p.event) && !credential(p.prompt),
      'Keep passwords and credentials out of webhook settings.',
    )
    const thread = plain(p.threadId, 64) && target.get(p.threadId)
    check(
      thread && Array.isArray(p.models) && thread.models === JSON.stringify(p.models),
      'Review the direct chat and its providers again.',
    )
    const id = edit ? p.id : p.requestId
    const row = edit ? owner(p) : find(id)
    const title = p.title.trim(),
      prompt = p.prompt.trim()
    if (row) {
      check(row.threadId === p.threadId && !row.removed)
      if (!edit) {
        check(
          row.title === title &&
            row.prompt === prompt &&
            row.allowed === thread.models &&
            row.event === p.event,
          'This request ID was already used.',
        )
        return { ...receipt(row), type: 'duplicate' }
      }
      db.prepare('UPDATE routines SET title=?,prompt=?,allowed=?,revision=revision+1 WHERE id=?').run(
        title,
        prompt,
        thread.models,
        id,
      )
      db.prepare('UPDATE webhook_rules SET event=? WHERE routineId=?').run(p.event, id)
    } else {
      check(!db.prepare('SELECT 1 FROM routines WHERE id=?').get(id), 'This request ID was already used.')
      db.prepare(
        `INSERT INTO routines(id,threadId,title,prompt,frequency,time,weekday,timezone,paused,nextAt,allowed,revision)
       VALUES (?,?,?,?,'webhook','',NULL,'UTC',0,NULL,?,1)`,
      ).run(id, p.threadId, title, prompt, thread.models)
      db.prepare('INSERT INTO webhook_rules(routineId,event) VALUES(?,?)').run(id, p.event)
    }
    return receipt(find(id))
  }
  function issue(input) {
    check(fields(input, ['id', 'revision', 'confirmed']) && input.confirmed === true)
    const row = owner(input)
    check(allowed(row), 'Review this bot’s providers and save the webhook again.')
    const key = 'rgwh_' + randomBytes(32).toString('base64url')
    db.prepare('UPDATE webhook_rules SET digest=? WHERE routineId=?').run(hash(key), row.id)
    db.prepare('UPDATE routines SET revision=revision+1 WHERE id=?').run(row.id)
    return { key, revision: row.revision + 1 }
  }
  function authorized(row, key) {
    return !!(
      row &&
      !row.removed &&
      row.digest?.length === 32 &&
      typeof key === 'string' &&
      tokenPattern.test(key) &&
      timingSafeEqual(row.digest, hash(key))
    )
  }
  const seen = db.prepare('SELECT 1 FROM routine_history WHERE routineId=? AND day=?')
  const open = db.prepare(`SELECT 1 FROM routine_history h JOIN runs r ON r.requestId=h.requestId
 WHERE h.routineId=? AND r.status IN ('paused','working') LIMIT 1`)
  const usage = db.prepare(`SELECT max(at) AS last,count(*) AS n FROM routine_history
 WHERE routineId=? AND day LIKE 'event:%' AND at>?`)
  function accept(id, key, data, send) {
    const row = find(id)
    if (!authorized(row, key)) return { status: 401 }
    if (
      !fields(data, ['id', 'event', 'text']) ||
      !plain(data.id, 128) ||
      !deliveryId.test(data.id) ||
      !plain(data.event, 64) ||
      !eventPattern.test(data.event) ||
      !plain(data.text, 4000) ||
      credential(data.text) ||
      credential(data.id) ||
      credential(data.event) ||
      /rgwh_/i.test(data.text)
    )
      return { status: 400 }
    if (row.event !== data.event) return { status: 200 }
    // Use an opaque deterministic receipt within just this routine. Never
    // trust an upstream ID as an RGOS request ID or a conversation address.
    const day = 'event:' + hash(data.id).toString('hex')
    if (seen.get(id, day)) return { status: 200 }
    if (row.paused) return { status: 409 }
    if (!allowed(row)) {
      db.prepare('UPDATE routines SET paused=1,revision=revision+1 WHERE id=?').run(id)
      return { status: 409, notify: receipt(find(id)) }
    }
    if (open.get(id)) return { status: 409 }
    const at = now()
    const { last, n } = usage.get(id, at - 86400000)
    if (n >= 24 || (last != null && last > at - 60000)) return { status: 429 }
    const requestId = randomUUID()
    db.prepare('INSERT INTO routine_history VALUES(?,?,?,?,?,NULL)').run(id, day, at, requestId, row.revision)
    db.prepare('INSERT INTO webhook_runs VALUES(?,?,?)').run(requestId, row.event, row.prompt.length)
    const text = 'Webhook · ' + row.event + '\n\n' + row.prompt + label + data.text
    const event = send({ type: 'send', threadId: row.threadId, requestId, text })
    check(event.type === 'message' && event.runId)
    db.prepare('INSERT INTO recall_exclusions VALUES(?)').run(event.runId)
    return { status: 202, notify: event }
  }
  const received = db.prepare(`SELECT w.event,w.instructionsLength FROM runs r
  JOIN routine_history h ON h.requestId=r.requestId
  LEFT JOIN webhook_runs w ON w.requestId=h.requestId
  WHERE r.id=? AND h.day LIKE 'event:%'`)
  function context(job) {
    const captured = received.get(job.runId)
    if (!captured) return
    // The approved instructions and data retain their original boundary,
    // even after an edit, deletion, host restart or a resumed provider call.
    const { event, instructionsLength } = captured
    const prefix = 'Webhook · ' + event + '\n\n'
    const split = prefix.length + instructionsLength
    check(
      event &&
        eventPattern.test(event) &&
        Number.isSafeInteger(instructionsLength) &&
        instructionsLength > 0 &&
        instructionsLength <= 4000 &&
        job.task.startsWith(prefix) &&
        job.task.startsWith(label, split),
    )
    return {
      event,
      instructions: job.task.slice(prefix.length, split),
      text: job.task.slice(split + label.length),
    }
  }
  return { describe, apply, issue, authorized: (id, key) => authorized(find(id), key), accept, context }
}
