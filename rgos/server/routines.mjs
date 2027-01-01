import * as cron from './cron.mjs'
import { createWebhooks } from './webhooks.mjs'
import { createHash, randomUUID } from 'node:crypto'

const minute = 60000
const hour = 60 * minute
const day = 24 * hour
// A run this late still happens, such as after the server was down.
const grace = 6 * hour
const validText = (value, max) =>
  typeof value === 'string' && value.trim() && value.length <= max && !value.includes('\0')
function requireInput(valid, message) {
  if (!valid) throw Object.assign(Error(message), { expose: true, status: 400, statusCode: 400 })
}

function calendar(timezone) {
  requireInput(
    validText(timezone, 100) && (timezone === 'UTC' || timezone.includes('/')),
    'Choose a named time zone.',
  )
  let formatter
  try {
    formatter = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
  } catch {
    requireInput(false, 'Choose a valid time zone.')
  }
  // Represent the wall clock as UTC fields to do calendar arithmetic without
  // depending on the RGOS host's own timezone or assuming every day is 24h.
  return (timestamp) => {
    const parts = {}
    for (const { type, value } of formatter.formatToParts(timestamp)) parts[type] = Number(value)
    return Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute)
  }
}
const dateKey = (local) => new Date(local).toISOString().slice(0, 10)
const days = [0, 1, 2, 3, 4, 5, 6]
// Cron and interval rules need no columns of their own, which keeps older
// backups valid: `time` holds the expression, `weekday` the minutes between runs.
const repeating = (rule) => rule.frequency === 'cron' || rule.frequency === 'interval'
// Reuse the integer weekday column for a seven-bit mask only when the
// schedule has selected days. The weekly representation stays unchanged.
function selectedMask(values) {
  requireInput(
    Array.isArray(values) &&
      values.length > 0 &&
      values.length <= 7 &&
      values.every((value) => days.includes(value)) &&
      new Set(values).size === values.length,
    'Choose one or more different days of the week.',
  )
  return values.reduce((mask, value) => mask | (1 << value), 0)
}
function dayMask(rule) {
  if (rule.frequency === 'selected') return rule.weekday
  if (rule.frequency === 'weekly') return 1 << rule.weekday
  if (rule.frequency === 'weekdays') return 62
  return 127
}

function instants(wall, local) {
  // Check neighboring offsets and round-trip to handle skipped and repeated
  // wall times without relying on the host’s local timezone.
  return [
    ...new Set(
      [wall - day, wall, wall + day]
        .map((sample) => wall - (local(sample) - sample))
        .filter((instant) => local(instant) === wall),
    ),
  ]
}
function once(rule, after, alreadyRan) {
  const date = rule.date
  requireInput(typeof date === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(date), 'Choose a calendar date.')
  const wall = Date.parse(date + 'T' + rule.time + ':00Z')
  requireInput(Number.isFinite(wall) && dateKey(wall) === date, 'Choose a valid calendar date.')
  const options = instants(wall, calendar(rule.timezone))
  requireInput(
    options.length === 1,
    options.length
      ? 'That time occurs twice. Choose a different time or use UTC.'
      : 'That local time does not exist. Choose a different time.',
  )
  requireInput(options[0] > after, 'Choose a future date and time.')
  requireInput(
    !alreadyRan?.(date),
    'This routine already ran on that date. Choose another date or create a new message.',
  )
  return options[0]
}

function next(rule, after, alreadyRan) {
  if (rule.frequency === 'once') return once(rule, after, alreadyRan)
  if (rule.frequency === 'cron') return cron.next(rule.time, rule.timezone, after)
  if (rule.frequency === 'interval') {
    // Count from the stored occurrence, so a late run does not shift the rest.
    const step = rule.weekday * minute
    if (rule.nextAt == null) return after + step
    return rule.nextAt + Math.max(0, Math.floor((after - rule.nextAt) / step) + 1) * step
  }
  const local = calendar(rule.timezone)
  const [hours, minutes] = rule.time.split(':').map(Number)
  const start = Math.floor(local(after) / day) * day + hours * hour + minutes * minute
  for (let i = 0; i <= 15; i++) {
    const wall = start + i * day
    const weekday = new Date(wall).getUTCDay()
    if (!(dayMask(rule) & (1 << weekday))) continue
    if (alreadyRan?.(dateKey(wall))) continue
    // Try the offsets on either side of the requested time and round-trip
    // each candidate. Skip nonexistent times and use only the first fold.
    const candidates = instants(wall, local)
    if (candidates.length && Math.min(...candidates) > after) return Math.min(...candidates)
  }
  throw Error('Could not determine the next scheduled time.')
}

// Two different calendar rules can meet at one instant. Keep that identity
// independent of subsequent edits, without retaining another copy of the text.
function occurrenceClaims(db) {
  function reserveStatement() {
    return db.prepare(`INSERT INTO routine_claims VALUES(?,?,?)
      ON CONFLICT(signature) DO UPDATE SET requestId=excluded.requestId
      WHERE routine_claims.routineId=excluded.routineId AND NOT EXISTS
        (SELECT 1 FROM routine_history WHERE requestId=routine_claims.requestId)`)
  }
  const skip = db.prepare("UPDATE routine_history SET reason='duplicate' WHERE requestId=?")
  let reserve
  function take(row, at, requestId) {
    const key = createHash('sha256')
      .update(JSON.stringify([row.threadId, at, row.prompt.trim()]))
      .digest()
    // Only the same schedule can reclaim a withdrawn, unaccepted occurrence
    // after a clock correction. Accepted or failed claims are never reused.
    if (!reserve.run(key, row.id, requestId).changes && !row.runId) skip.run(requestId)
  }
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='routine_claims'").get()) {
    db.exec('BEGIN IMMEDIATE')
    try {
      db.exec(`CREATE TABLE routine_claims (
        signature BLOB PRIMARY KEY, routineId TEXT NOT NULL REFERENCES routines, requestId TEXT NOT NULL
      ) WITHOUT ROWID`)
      reserve = reserveStatement()
      // A run's immutable owner message wins over a later edit. Process
      // accepted runs first so a legacy duplicate awaiting restart is skipped.
      const rows = db
        .prepare(
          `SELECT r.id,r.threadId,h.at,h.requestId,x.id AS runId,
          COALESCE(m.text,r.prompt) AS prompt
        FROM routine_history h JOIN routines r ON r.id=h.routineId
        LEFT JOIN runs x ON x.requestId=h.requestId
        LEFT JOIN messages m ON m.runId=x.id AND m.botId IS NULL
        WHERE h.reason IS NULL AND (x.id IS NOT NULL OR h.revision=r.revision)
        ORDER BY x.id IS NULL, h.rowid`,
        )
        .iterate()
      for (const row of rows) take(row, row.at, row.requestId)
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  } else reserve = reserveStatement()
  return take
}

export function createRoutines(db, { now = Date.now } = {}) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS routines (
      id TEXT PRIMARY KEY, threadId TEXT NOT NULL REFERENCES threads, title TEXT NOT NULL,
      prompt TEXT NOT NULL, frequency TEXT NOT NULL, time TEXT NOT NULL, weekday INTEGER,
      timezone TEXT NOT NULL, paused INTEGER NOT NULL, nextAt INTEGER, allowed TEXT NOT NULL,
      revision INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS routine_history (
      routineId TEXT NOT NULL REFERENCES routines, day TEXT NOT NULL, at INTEGER NOT NULL,
      requestId TEXT UNIQUE NOT NULL, revision INTEGER NOT NULL, reason TEXT,
      PRIMARY KEY (routineId,day));
    CREATE TABLE IF NOT EXISTS routine_dates (
      routineId TEXT PRIMARY KEY REFERENCES routines ON DELETE CASCADE, date TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS routine_history_recent ON routine_history(routineId,at);
  `)
  const hooks = createWebhooks(db, now)
  const take = occurrenceClaims(db)
  const withDates = 'SELECT r.*, d.date FROM routines r LEFT JOIN routine_dates d ON d.routineId=r.id'
  const get = db.prepare(withDates + ' WHERE r.id=?')
  const similar = db.prepare(withDates + ' WHERE r.threadId=? AND r.prompt=? AND r.id<>?')
  const done = db.prepare('SELECT 1 FROM routine_history WHERE routineId=? AND day=?')
  const deferred = db.prepare(`SELECT h.at FROM routine_history h LEFT JOIN runs r ON r.requestId=h.requestId
    WHERE h.routineId=? AND h.day=? AND h.at>? AND h.reason IS NULL AND r.id IS NULL`)
  const bot = db.prepare(`SELECT b.models FROM threads t JOIN bots b ON b.id=json_extract(t.members,'$[0]')
    WHERE t.id=? AND t.isGroup=0 AND json_array_length(t.members)=1`)
  const history =
    db.prepare(`SELECT h.at,h.day,r.id AS runId,r.threadId AS origin,COALESCE(r.status,h.reason,'working') AS status
    FROM routine_history h LEFT JOIN runs r ON r.requestId=h.requestId
    WHERE h.routineId=? ORDER BY h.at DESC,h.rowid DESC LIMIT 5`)
  const blocked = db.prepare(`SELECT 1 FROM routine_history h JOIN runs r ON r.requestId=h.requestId
    WHERE h.routineId=? AND r.status IN ('paused','working') LIMIT 1`)
  const pause = db.prepare('UPDATE routines SET paused=?, nextAt=?, revision=revision+1 WHERE id=?')
  const schedule = (rule, at) => next(rule, at, (day) => done.get(rule.id, day))
  // A cron rule with no future time must not stop the other routines.
  function following(rule, at) {
    try {
      return schedule(rule, at)
    } catch (error) {
      if (rule.frequency !== 'cron') throw error
      return null
    }
  }
  // Older versions stopped looking after a year. Restore the next run for
  // those schedules without resuming anything the owner paused.
  const missing = db.prepare("SELECT * FROM routines WHERE frequency='cron' AND paused=0 AND nextAt IS NULL")
  for (const row of missing.all()) {
    const at = following(row, now())
    if (at != null) db.prepare('UPDATE routines SET nextAt=? WHERE id=?').run(at, row.id)
  }
  const endedCron = (row) => row.frequency === 'cron' && !row.paused && row.nextAt == null
  const noMatch = 'That schedule has no matching time in the next nine years.'

  function permitted(row) {
    const current = bot.get(row.threadId)
    const approved = JSON.parse(row.allowed)
    return current && JSON.parse(current.models).every((model) => approved.includes(model))
  }

  // Saving and checking run inside the same owner action transaction. A
  // reopened composer can issue a new UUID for a request already accepted.
  function overlaps(rule, nextAt, clock) {
    const matches = similar.all(rule.threadId, rule.prompt.trim(), rule.id)
    return matches.some((row) => {
      if (row.frequency === 'webhook') return false
      if ((row.frequency === 'once') !== (rule.frequency === 'once')) return false
      if (rule.frequency === 'interval' || row.frequency === 'interval')
        return row.frequency === rule.frequency && row.weekday === rule.weekday
      if (rule.frequency !== 'once') {
        // Distinct recurring time zones can drift apart after a DST change.
        if (dayMask(row) !== dayMask(rule) || row.time !== rule.time) return false
        const zone = (timezone) =>
          new Intl.DateTimeFormat('en-GB', { timeZone: timezone }).resolvedOptions().timeZone
        return zone(row.timezone) === zone(rule.timezone)
      }
      if (row.nextAt != null) return row.nextAt === nextAt
      if (done.get(row.id, row.date)) return deferred.get(row.id, row.date, clock)?.at === nextAt
      // Paused one-time messages have no nextAt. Compare the proposed
      // instant in their wall clock, including a possible date change.
      return calendar(row.timezone)(nextAt) === Date.parse(row.date + 'T' + row.time + ':00Z')
    })
  }

  // Only owner actions reach this method. Model replies are not interpreted
  // as routine definitions or as confirmation of a schedule.
  function apply(p) {
    const clock = now()
    const existing = validText(p.id, 64) && get.get(p.id)
    requireInput(existing || (p.type === 'saveRoutine' && p.id == null), 'Choose an existing routine.')
    if (existing?.frequency === 'webhook') {
      requireInput(p.type === 'setRoutinePaused', 'Open the webhook to change its settings.')
      return hooks.apply(p)
    }
    if (existing) {
      requireInput(
        p.revision === undefined || existing.revision === p.revision,
        'This schedule changed. Reopen it before saving.',
      )
      requireInput(!endedCron(existing), 'This schedule has ended. Create a new message to run again.')
      if (existing.frequency === 'once' && done.get(existing.id, existing.date)) {
        // A clock correction can leave a future claim with no run. The owner
        // must still be able to pause or edit that undispatched message.
        requireInput(
          deferred.get(existing.id, existing.date, clock),
          'This schedule has ended. Create a new message to run again.',
        )
        if (p.type === 'saveRoutine' || p.paused === true)
          db.prepare('DELETE FROM routine_history WHERE routineId=? AND day=?').run(
            existing.id,
            existing.date,
          )
      }
    }
    if (p.type === 'setRoutinePaused') {
      requireInput(typeof p.paused === 'boolean', 'Choose whether to pause this routine.')
      requireInput(
        p.paused || permitted(existing),
        'Review this bot’s providers and confirm the routine again.',
      )
      if (Boolean(existing.paused) !== p.paused) {
        const resumeAt = p.paused ? null : following(existing, clock)
        requireInput(p.paused || resumeAt != null, noMatch)
        pause.run(Number(p.paused), resumeAt, existing.id)
      }
      return { type: 'routine', id: existing.id, threadId: existing.threadId }
    }
    requireInput(p.type === 'saveRoutine' && p.confirmed === true, 'Confirm before scheduling this request.')
    const target = validText(p.threadId, 64) && bot.get(p.threadId)
    requireInput(target && (!existing || existing.threadId === p.threadId), 'Choose a direct bot chat.')
    requireInput(
      Array.isArray(p.models) && JSON.stringify(p.models) === target.models,
      'The bot’s providers changed. Review and confirm the schedule again.',
    )
    requireInput(
      validText(p.title, 80) && !/[\r\n]/.test(p.title) && validText(p.prompt, 4000),
      'Use a title up to 80 characters and a prompt up to 4,000 characters.',
    )
    let time, weekday
    if (repeating(p)) {
      requireInput(
        [p.time, p.date, p.weekday, p.weekdays, p.frequency === 'cron' ? p.everyMinutes : p.cron].every(
          (value) => value === undefined,
        ),
        'Leave out the time, date and weekdays for a cron or interval schedule.',
      )
      calendar(p.timezone)
      if (p.frequency === 'cron') {
        requireInput(validText(p.cron, 100), 'Enter a cron schedule of up to 100 characters.')
        try {
          cron.parse(p.cron)
        } catch (error) {
          requireInput(false, error.message)
        }
        time = p.cron.trim().split(/\s+/).join(' ')
        weekday = null
      } else {
        requireInput(
          Number.isInteger(p.everyMinutes) && p.everyMinutes >= 15 && p.everyMinutes <= 1440,
          'Choose an interval from 15 to 1440 whole minutes.',
        )
        time = ''
        weekday = p.everyMinutes
      }
    } else {
      requireInput(
        ['once', 'daily', 'weekdays', 'weekly', 'selected'].includes(p.frequency) &&
          (p.frequency === 'once' || p.date === undefined) &&
          (p.frequency === 'selected' || p.weekdays === undefined) &&
          p.cron === undefined &&
          p.everyMinutes === undefined &&
          typeof p.time === 'string' &&
          /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(p.time),
        'Choose a frequency and local time.',
      )
      time = p.time
      weekday =
        p.frequency === 'weekly' ? p.weekday : p.frequency === 'selected' ? selectedMask(p.weekdays) : null
      requireInput(
        p.frequency !== 'weekly' || (Number.isInteger(weekday) && weekday >= 0 && weekday <= 6),
        'Choose a day of the week.',
      )
    }
    requireInput(
      existing || p.paused === undefined || typeof p.paused === 'boolean',
      'Choose whether to pause this routine.',
    )
    // A create form keeps its UUID through retries. A lost response cannot
    // duplicate the routine or overwrite later edits or a pause.
    requireInput(
      existing ||
        (typeof p.requestId === 'string' &&
          /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(p.requestId)),
      'Choose a request ID.',
    )
    const id = existing?.id ?? p.requestId
    const prior = !existing && get.get(id)
    if (prior) {
      requireInput(
        prior.threadId === p.threadId &&
          prior.title === p.title.trim() &&
          prior.prompt === p.prompt.trim() &&
          prior.frequency === p.frequency &&
          prior.date === (p.date ?? null) &&
          prior.time === time &&
          prior.weekday === weekday &&
          prior.timezone === p.timezone &&
          prior.allowed === target.models,
        'Request ID already used.',
      )
      return { type: 'duplicate', id, threadId: p.threadId }
    }
    const paused = existing?.paused ?? Number(p.paused === true)
    // Renaming a running interval keeps its rhythm; a new length starts afresh.
    const anchor = existing?.frequency === 'interval' && existing.weekday === weekday ? existing.nextAt : null
    const rule = { ...p, id, time, weekday, nextAt: anchor }
    const nextAt = following(rule, clock)
    requireInput(nextAt != null, noMatch)
    requireInput(
      !overlaps(rule, nextAt, clock),
      'This message is already scheduled. Check Routines to edit or resume it.',
    )
    db.prepare(
      `INSERT INTO routines VALUES(?,?,?,?,?,?,?,?,?,?,?,1)
      ON CONFLICT(id) DO UPDATE SET title=excluded.title, prompt=excluded.prompt,
      frequency=excluded.frequency, time=excluded.time, weekday=excluded.weekday, timezone=excluded.timezone,
      nextAt=excluded.nextAt, allowed=excluded.allowed, revision=routines.revision+1`,
    ).run(
      id,
      p.threadId,
      p.title.trim(),
      p.prompt.trim(),
      p.frequency,
      time,
      weekday,
      p.timezone,
      paused,
      paused ? null : nextAt,
      target.models,
    )
    if (p.frequency === 'once') {
      db.prepare(
        'INSERT INTO routine_dates VALUES (?,?) ON CONFLICT(routineId) DO UPDATE SET date=excluded.date',
      ).run(id, p.date)
    } else if (existing?.date) db.prepare('DELETE FROM routine_dates WHERE routineId=?').run(id)
    return { type: 'routine', id, threadId: p.threadId }
  }

  function list() {
    const clock = now()
    return db
      .prepare(
        `SELECT r.id,r.threadId,r.title,r.prompt,r.frequency,r.time,r.weekday,r.timezone,r.paused,r.nextAt,r.revision,d.date,
       w.event,w.digest IS NOT NULL AS configured
      FROM routines r JOIN threads t ON t.id=r.threadId AND t.members<>'[]' LEFT JOIN routine_dates d ON r.id=d.routineId
      LEFT JOIN webhook_rules w ON r.id=w.routineId
      WHERE r.frequency<>'webhook' OR w.removed=0 ORDER BY r.rowid`,
      )
      .all()
      .map(({ date, event, configured, ...row }) => {
        const waiting = date && row.nextAt == null && deferred.get(row.id, date, clock)
        const recent = history
          .all(row.id)
          .filter((entry) => !waiting || entry.at !== waiting.at)
          .map(({ at, day, status, runId, origin }) => {
            if (!runId) return { at, status }
            // A receipt must lead back to the exact chat that approved the run.
            return origin === row.threadId
              ? {
                  at,
                  status,
                  runId,
                  ...(day.startsWith('manual:') && { manual: true }),
                  ...(day.startsWith('event:') && { event: true }),
                }
              : { at, status: 'error' }
          })
        return {
          ...row,
          ...(row.frequency === 'cron' && { cron: row.time, time: '' }),
          ...(endedCron(row) && { ended: true }),
          ...(row.frequency === 'interval' && { everyMinutes: row.weekday, weekday: null }),
          ...(row.frequency === 'webhook' && { webhook: { event, configured: !!configured } }),
          ...(row.frequency === 'selected'
            ? { weekday: null, weekdays: days.filter((day) => row.weekday & (1 << day)) }
            : {}),
          ...(date
            ? { date, ended: !waiting && !!done.get(row.id, date), nextAt: waiting ? waiting.at : row.nextAt }
            : {}),
          paused: Boolean(row.paused),
          lastAt: recent[0]?.at ?? null,
          history: recent,
        }
      })
  }

  // Manual test runs share real transcript receipts with scheduled messages.
  // Their distinct day keys never consume a calendar occurrence, and cannot
  // trigger automatic dispatch or replay. The call to send is synchronous
  // inside the existing owner transaction, so either both records commit or
  // neither does. Run IDs, rather than message text, survive pauses and edits.
  const manual = db.prepare(`SELECT 1 FROM runs r JOIN routine_history h ON h.requestId=r.requestId
    WHERE r.id=? AND h.day='manual:'||r.requestId`)
  const isManual = (runId) => !!manual.get(runId)
  const prior = db.prepare(`SELECT r.id,r.threadId,h.routineId,h.revision,h.day
    FROM runs r LEFT JOIN routine_history h ON h.requestId=r.requestId WHERE r.requestId=?`)
  const upcoming = db.prepare(
    `SELECT 1 FROM routines WHERE threadId=? AND prompt=? AND paused=0 AND nextAt<=? LIMIT 1`,
  )
  const recent = db.prepare(`SELECT 1 FROM routine_history h JOIN routines s ON s.id=h.routineId
    LEFT JOIN runs r ON r.requestId=h.requestId
    WHERE s.threadId=? AND s.prompt=? AND h.reason IS NULL AND
    (r.id IS NULL OR r.status IN ('working','paused') OR h.at>?) LIMIT 1`)
  function runNow(p, send) {
    const row = validText(p.id, 64) && get.get(p.id)
    requireInput(
      p.confirmed === true &&
        Object.keys(p).length === 8 &&
        typeof p.requestId === 'string' &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(p.requestId),
      'Review and confirm one manual run.',
    )
    requireInput(
      row &&
        (row.frequency !== 'webhook' || hooks.describe(row.id)) &&
        row.threadId === p.threadId &&
        row.revision === p.revision &&
        row.prompt === p.prompt,
      'This schedule changed. Reopen it to review the current message.',
    )
    requireInput(
      Array.isArray(p.models) && bot.get(p.threadId)?.models === JSON.stringify(p.models) && permitted(row),
      'This bot’s providers changed. Review and confirm the schedule again.',
    )
    const day = 'manual:' + p.requestId
    const receipt = prior.get(p.requestId)
    if (receipt) {
      requireInput(
        receipt.threadId === row.threadId &&
          receipt.routineId === row.id &&
          receipt.revision === row.revision &&
          receipt.day === day,
        'Request ID already used.',
      )
      return { type: 'duplicate', runId: receipt.id, threadId: row.threadId }
    }
    requireInput(
      !endedCron(row) && (row.frequency !== 'once' || !done.get(row.id, row.date)),
      'This schedule has ended.',
    )
    const clock = now()
    requireInput(!blocked.get(row.id), 'A run is still open. Finish or stop it before running again.')
    requireInput(
      !upcoming.get(row.threadId, row.prompt, clock + minute),
      'This message is scheduled to run now. Check its history before trying again.',
    )
    requireInput(
      !recent.get(row.threadId, row.prompt, clock - minute),
      'This message ran recently or is pending. Check its history and wait a minute.',
    )
    requireInput(
      !db.prepare('SELECT 1 FROM routine_history WHERE requestId=?').get(p.requestId),
      'Request ID already used.',
    )
    db.prepare('INSERT INTO routine_history VALUES(?,?,?,?,?,NULL)').run(
      row.id,
      day,
      clock,
      p.requestId,
      row.revision,
    )
    return send({ type: 'send', threadId: row.threadId, text: row.prompt, requestId: p.requestId })
  }

  // Claim a local date and advance the clock in one durable transaction. If
  // the process dies before send, the claim is still pending. After acceptance
  // the normal runs.requestId receipt prevents replay even across restarts.
  function claim(row, clock) {
    const due =
      row.frequency !== 'once' && row.nextAt < clock - grace
        ? (following(row, clock - grace - 1) ?? row.nextAt)
        : row.nextAt
    const at = due <= clock ? due : row.nextAt
    // These run more than once a day, so each instant is its own occurrence.
    const key = repeating(row) ? 'at:' + new Date(at).toISOString() : dateKey(calendar(row.timezone)(at))
    db.exec('BEGIN IMMEDIATE')
    try {
      const requestId = randomUUID()
      const saved = db
        .prepare(`INSERT OR IGNORE INTO routine_history VALUES(?,?,?,?,?,?)`)
        .run(row.id, key, at, requestId, row.revision, clock - at > grace ? 'missed' : null)
      if (saved.changes && clock - at <= grace) take(row, at, requestId)
      db.prepare('UPDATE routines SET nextAt=? WHERE id=?').run(
        row.frequency === 'once' ? null : following(row, clock),
        row.id,
      )
      db.exec('COMMIT')
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }

  let running = false
  async function tick(send) {
    if (running || !db.isOpen) return false
    running = true
    try {
      const clock = now()
      const due = db
        .prepare(
          "SELECT * FROM routines WHERE paused=0 AND frequency<>'webhook' AND nextAt<=? ORDER BY nextAt,rowid",
        )
        .all(clock)
      for (const row of due) claim(row, clock)
      const pending = db
        .prepare(
          `SELECT h.* FROM routine_history h LEFT JOIN runs r ON r.requestId=h.requestId
        WHERE h.at<=? AND h.reason IS NULL AND r.id IS NULL AND h.day NOT LIKE 'manual:%' AND h.day NOT LIKE 'event:%' ORDER BY h.at`,
        )
        .all(clock)
      for (const item of pending) {
        if (!db.isOpen) break
        // A previous send can yield while the system clock is corrected.
        const at = now()
        if (at < item.at) continue
        const row = get.get(item.routineId)
        let reason
        if (
          row.frequency === 'webhook' ||
          row.paused ||
          row.revision !== item.revision ||
          at - item.at > grace
        )
          reason = 'missed'
        else if (!permitted(row)) {
          pause.run(1, null, row.id)
          reason = 'restricted'
        } else if (blocked.get(row.id)) reason = 'busy'
        else {
          // No await between checking access and entering the synchronous
          // storage guard and runtime action transaction.
          try {
            await send({ type: 'send', threadId: row.threadId, text: row.prompt, requestId: item.requestId })
          } catch (error) {
            reason = error?.code === 'low_storage' ? 'storage' : 'error'
          }
        }
        if (reason && db.isOpen)
          db.prepare('UPDATE routine_history SET reason=? WHERE requestId=?').run(reason, item.requestId)
      }
      return !!(due.length || pending.length)
    } finally {
      running = false
    }
  }
  return { apply, list, tick, runNow, isManual, hooks }
}
