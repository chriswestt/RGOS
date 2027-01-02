// A direct follow-up can join the running turn in its prompt or a tool
// result. Keep its own run as a fallback until delivery succeeds. One row here
// says where a taken message is now:
//   taken    handed to this attempt of the turn, its own run will not start
//   briefed  written into a later try's briefing, so it stays with the turn
//   answered one reply answered both
//   stopped  he pressed Stop after it was handed over
// Nothing he typed is ever lost: anything short of "answered" or "stopped" goes
// back to the queue and runs as its own turn.

import { spokenWords } from './voice.mjs'

const held = "state IN ('taken','briefed')"
const skill = /\[Skill · [^\r\n]+\]/i
const reference = /\[Reference from [^\n]{1,96} · untrusted content\]/i
const remember = /^\s*\/?remember\b/i
const command = /^\s*\/(?:brief|browse)\b/i

export function createSteers(db, {
  // The jobs of the tool turns that are running right now.
  jobs = () => [],
  accepts = () => true,
  background = () => false,
  // Whatever else makes a message more than plain words: files, a reply, a card.
  plain = () => true,
  // For a lone voice note: { words } once heard, { pending } while it is being
  // heard, { unheard } when that failed or took too long, or {} before it starts.
  // Nothing for any other message. Only reads.
  spoken = () => undefined,
  // Starts hearing one.
  hear = () => {},
  // False for what RGOS wrote for him: a schedule, the line after a tap.
  typed = () => true,
  // A message was taken or handed back outside any other change.
  changed = () => {},
} = {}) {
  // A restart hands every taken message back, before unfinished work is paused.
  db.exec(`CREATE TABLE IF NOT EXISTS steers (
      messageId TEXT PRIMARY KEY REFERENCES messages ON DELETE CASCADE,
      runId TEXT NOT NULL REFERENCES runs ON DELETE CASCADE,
      jobId TEXT NOT NULL REFERENCES jobs ON DELETE CASCADE,
      placeholderId TEXT NOT NULL, replyId TEXT, state TEXT NOT NULL) WITHOUT ROWID;
    BEGIN IMMEDIATE;
    UPDATE jobs SET state='queued' WHERE state='steered';
    DELETE FROM steers WHERE ${held};
    COMMIT;`)
  const one = (sql, ...args) => db.prepare(sql).get(...args)
  const many = (sql, ...args) => db.prepare(sql).all(...args)
  const write = (sql, ...args) => db.prepare(sql).run(...args)
  // Runs whose message a client may still show as waiting.
  let reported = new Set()

  function transaction(fn) {
    if (db.isTransaction) return fn()
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = fn()
      db.exec('COMMIT')
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    }
  }
  const running = (job) => jobs().some((live) => live.id === job?.id)
  // Only a root tool turn answering in a chat may be steered.
  const steerable = (job) =>
    running(job) && accepts(job) && !job.parent && !job.review && !job.boardTask && !job.webhook && !job.comparison &&
    !job.specialists && !job.sequence && !job.visual && !job.computer

  // The messages that may join, in order. The first one that may not ends the
  // list, so nothing he sent ever jumps ahead of what he sent before it.
  // A voice note still being heard ends the list too, and is returned as `hearing`.
  // One that could not be heard is passed over, so what he typed after it still
  // arrives, and the list says `unheard`.
  function queue(job) {
    if (!steerable(job)) return []
    const current = one(
      `SELECT r.rowid AS turn FROM jobs j JOIN runs r ON r.id=j.runId
        WHERE j.id=? AND j.state='active' AND r.status='working'`,
      job.id,
    )
    if (!current) return []
    const found = []
    const later = many(
      `SELECT id,threadId,requestId,model FROM runs WHERE threadId=? AND rowid>? AND status='working' ORDER BY rowid`,
      job.threadId,
      current.turn,
    )
    for (const run of later) {
      if (background(run)) continue
      if (one(`SELECT 1 FROM steers WHERE runId=? AND jobId=? AND ${held}`, run.id, job.id)) continue
      const theirs = many(
        `SELECT j.id,j.state,j.parent,j.task,j.messageId,m.botId,m.threadId FROM jobs j
          JOIN messages m ON m.id=j.messageId WHERE j.runId=?`,
        run.id,
      )
      const owner = many('SELECT id,text FROM messages WHERE runId=? AND botId IS NULL', run.id)
      const [next] = theirs
      let [message] = owner
      if (
        theirs.length !== 1 || owner.length !== 1 || next.state !== 'queued' || next.parent ||
        next.botId !== job.botId || next.threadId !== job.threadId ||
        (run.model && run.model !== (job.requested ?? job.preferred))
      )
        break
      if (!message.text.trim()) {
        const voice = plain(run, message, job) && spoken(message)
        if (!voice) break
        if (voice.unheard) {
          found.unheard = true
          continue
        }
        if (!voice.words) {
          if (voice.pending) found.hearing = { id: message.id, runId: run.id, done: voice.pending }
          else found.unstarted = { run, message }
          break
        }
        message = { id: message.id, text: voice.words }
      } else if (message.text !== next.task) break
      if (
        skill.test(message.text) || reference.test(message.text) || remember.test(message.text) ||
        command.test(message.text) ||
        !plain(run, message, job)
      )
        break
      found.push({ id: message.id, text: message.text, runId: run.id, jobId: next.id, placeholderId: next.messageId })
    }
    return found
  }

  const waiting = (job) => queue(job).map(({ id, text }) => ({ id, text }))
  // Everything he is waiting to have seen, heard or not yet.
  const shown = (job) => {
    const found = queue(job)
    return found.hearing ? [...found, found.hearing] : found
  }
  const waitingRuns = () => jobs().flatMap((job) => shown(job).map((item) => item.runId))
  const rowsOf = (job) =>
    many(
      `SELECT s.*,r.threadId FROM steers s JOIN runs r ON r.id=s.runId
        WHERE s.jobId=? AND s.${held} ORDER BY r.rowid`,
      job.id,
    )
  const places = (rows) => rows.map(({ runId, threadId }) => ({ runId, threadId }))

  function handBack(rows) {
    for (const row of rows) {
      write("UPDATE jobs SET state='queued' WHERE runId=? AND state='steered'", row.runId)
      write('DELETE FROM steers WHERE messageId=?', row.messageId)
    }
    return places(rows)
  }

  // Runs tied to this one by a message in one of these states, either way round.
  function tied(runId, states) {
    const seen = new Set([runId])
    for (const id of seen) {
      for (const row of many(
        `SELECT s.runId AS later,j.runId AS turn FROM steers s JOIN jobs j ON j.id=s.jobId
          WHERE s.state IN (SELECT value FROM json_each(?1)) AND (s.runId=?2 OR s.jobId IN (SELECT id FROM jobs WHERE runId=?2))`,
        JSON.stringify(states),
        id,
      )) {
        // A settled message's own job moves to the answering reply, and stays in its own run.
        seen.add(row.later)
        seen.add(row.turn)
      }
    }
    seen.delete(runId)
    return [...seen]
  }

  return {
    // The owner's later messages that may join this turn, oldest first.
    waiting,
    // Claim a burst before the prompt, including when the last tool already returned.
    collect(job) {
      let count = 0
      for (const { id } of waiting(job)) {
        if (!this.take(job, id)) break
        count++
      }
      return count
    },
    // Everything he has waiting for this bot in this chat, also behind a message that may not
    // join. None of it is taken; it may still call something off.
    behind(job) {
      if (!steerable(job)) return []
      return many(
        `SELECT r.id AS runId,r.requestId,m.id,m.text FROM runs mine
          JOIN runs r ON r.threadId=mine.threadId AND r.rowid>mine.rowid AND r.status='working'
          JOIN messages m ON m.runId=r.id AND m.botId IS NULL
          WHERE mine.id=? AND EXISTS(SELECT 1 FROM jobs j JOIN messages a ON a.id=j.messageId
            WHERE j.runId=r.id AND j.parent IS NULL AND j.state='queued' AND a.botId=?)
          ORDER BY r.rowid`,
        job.runId,
        job.botId,
      )
        .filter((row) => typed({ id: row.runId, requestId: row.requestId }))
        .map((row) => ({ id: row.id, text: row.text || spokenWords(db, row.id) }))
    },
    // Starts hearing the next voice note that may join. Called when something
    // happens, never to answer a question about the queue.
    listen(job) {
      const next = queue(job).unstarted
      if (next) hear(next.run, next.message)
    },
    // A promise while a voice note that may join is still being heard.
    hearing: (job) => queue(job).hearing?.done,
    // He sent a voice note that could not be heard for this turn.
    unheard: (job) => !!queue(job).unheard,
    // The message now belongs to this turn. False: it is gone, say nothing of it.
    take(job, id) {
      const taken = transaction(() => {
        const [first] = queue(job)
        if (!first || first.id !== id) return
        // The queued run never starts: only 'queued' jobs are ever picked up.
        if (!write("UPDATE jobs SET state='steered' WHERE id=? AND state='queued'", first.jobId).changes) return
        write(
          "INSERT OR REPLACE INTO steers VALUES(?,?,?,?,NULL,'taken')",
          first.id,
          first.runId,
          job.id,
          first.placeholderId,
        )
        return first
      })
      if (!taken) return false
      changed(taken.runId, job.threadId)
      return true
    },
    // A new model attempt starts from the same prompt: what it was handed since
    // the prompt was written goes back to waiting.
    again(job) {
      const back = transaction(() => handBack(rowsOf(job).filter((row) => row.state === 'taken')))
      for (const { runId, threadId } of back) changed(runId, threadId)
    },
    // Everything this job has been handed, for a later try of the same reply.
    taken: (job) =>
      rowsOf(job).map(({ messageId }) => ({
        id: messageId,
        text: one('SELECT text FROM messages WHERE id=?', messageId).text || spokenWords(db, messageId),
      })),
    // These are now written into the prompt itself.
    briefed(job) {
      write("UPDATE steers SET state='briefed' WHERE jobId=? AND state='taken'", job.id)
    },
    // The turn failed, or goes on without tools: each message runs on its own.
    release: (job) => transaction(() => handBack(rowsOf(job))),
    // One reply answered both. The message's own run ends with no reply, and its
    // job points at the answering reply, which keeps the run readable later.
    settle(job) {
      return transaction(() => {
        const rows = rowsOf(job)
        if (!rows.length) return []
        const { messageId: replyId } = one('SELECT messageId FROM jobs WHERE id=?', job.id)
        for (const row of rows) {
          write("UPDATE jobs SET state='done',messageId=? WHERE runId=? AND state='steered'", replyId, row.runId)
          write('DELETE FROM messages WHERE id=?', row.placeholderId)
          write("UPDATE runs SET status='done' WHERE id=?", row.runId)
          write("UPDATE steers SET state='answered',replyId=? WHERE messageId=?", replyId, row.messageId)
        }
        return places(rows)
      })
    },
    // Stop after delivery stops both. Returns the other runs to stop.
    stop(runId) {
      const others = tied(runId, ['taken', 'briefed'])
      for (const id of [runId, ...others])
        write(`UPDATE steers SET state='stopped' WHERE runId=? AND ${held}`, id)
      return others.filter((id) =>
        one("SELECT 1 FROM runs WHERE id=? AND status IN ('working','paused')", id),
      )
    },
    // Taking one of a pair out of recall takes both.
    linked: (runId) => tied(runId, ['answered', 'stopped']),
    // What the snapshot shows.
    marks() {
      const joining = new Set()
      const marks = new Map()
      // Runs whose message a turn holds, with the empty reply to leave out.
      const holding = new Map()
      for (const row of many('SELECT messageId,runId,placeholderId,state FROM steers')) {
        marks.set(row.messageId, 'seen')
        if (row.state === 'taken' || row.state === 'briefed') holding.set(row.runId, row.placeholderId)
      }
      for (const job of jobs())
        for (const item of shown(job)) {
          joining.add(item.runId)
          marks.set(item.id, 'waiting')
          reported.add(item.runId)
        }
      return { joining, marks, holding }
    },
    // Runs that started or stopped waiting since a client last could have seen them.
    moved() {
      const now = new Set(waitingRuns())
      const moved = [...now.difference(reported), ...reported.difference(now)]
      reported = now
      return moved
    },
  }
}
