// A task's visible work history is separate from prompts, provider logs and
// unfinished answers. Record only routing decisions and timestamps. The
// activity view can follow the same job from a handoff back to the lead.
import { PROVIDERS } from './providers.mjs'

const statuses = new Set([
  'ok',
  'unavailable',
  'transient',
  'quota',
  'rate',
  'failed',
  'denied',
  'restricted',
  'incompatible',
  'quote_restricted',
])
const clean = (status) => (statuses.has(status) ? status : 'failed')
const model = (id) => (PROVIDERS.includes(id) ? id : null)

export function createActivity(db, permissions) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_attempts (
      seq INTEGER PRIMARY KEY, jobId TEXT NOT NULL REFERENCES jobs ON DELETE CASCADE,
      messageId TEXT NOT NULL REFERENCES messages ON DELETE CASCADE,
      phase TEXT NOT NULL, step INTEGER, requested TEXT, provider TEXT,
      outcome TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER);
    CREATE INDEX IF NOT EXISTS task_by_job ON task_attempts(jobId,seq);
    CREATE INDEX IF NOT EXISTS task_by_provider ON task_attempts(provider,ended,seq);
    UPDATE task_attempts SET outcome='interrupted' WHERE outcome='active';
  `)
  const one = (sql, ...params) => db.prepare(sql).get(...params)
  const many = (sql, ...params) => db.prepare(sql).all(...params)
  const write = (sql, ...params) => db.prepare(sql).run(...params)
  function track(job) {
    let lastId,
      finishedId,
      attempted = false
    function start(provider) {
      if (lastId != null) end({ status: 'failed' })
      const phase = job.sequence ? 'step' : job.review ? 'review' : job.parent ? 'handoff' : 'request'
      const step = job.sequence ? job.sequence.results.length + 1 : 1
      lastId = write(
        `INSERT INTO task_attempts(jobId,messageId,phase,step,requested,provider,outcome,started)
        VALUES(?,?,?,?,?,?,'active',?)`,
        job.id,
        job.messageId,
        phase,
        step,
        model(job.preferred),
        model(provider),
        Date.now(),
      ).lastInsertRowid
      attempted = true
      // Resume may be pressed repeatedly while every client is unavailable.
      // Keep the latest 64 attempts for each work item.
      write(
        `DELETE FROM task_attempts WHERE jobId=? AND seq IN
        (SELECT seq FROM task_attempts WHERE jobId=? ORDER BY seq DESC LIMIT -1 OFFSET 64)`,
        job.id,
        job.id,
      )
    }
    function end({ provider, status }) {
      if (lastId == null) start(provider)
      write(
        "UPDATE task_attempts SET outcome=?,ended=? WHERE seq=? AND outcome='active'",
        clean(status),
        Date.now(),
        lastId,
      )
      finishedId = lastId
      lastId = undefined
    }
    return {
      onStart: start,
      onAttempt: end,
      redirected() {
        if (lastId == null) return
        write("UPDATE task_attempts SET outcome='interrupted',ended=? WHERE seq=? AND outcome='active'", Date.now(), lastId)
        lastId = undefined
      },
      finish(result, failure) {
        // An alternate provider adapter can return its result directly.
        if (lastId != null || !attempted) end({ provider: result?.provider, status: failure || 'ok' })
        // The adapter can succeed before the final access and payload
        // checks. A withheld result must not appear as a successful answer.
        else if (failure && finishedId != null) {
          write("UPDATE task_attempts SET outcome=? WHERE seq=? AND outcome='ok'", clean(failure), finishedId)
        }
      },
    }
  }
  function stop(runId) {
    write(
      `UPDATE task_attempts SET outcome='stopped',ended=?
      WHERE outcome='active' AND jobId IN(SELECT id FROM jobs WHERE runId=?)`,
      Date.now(),
      runId,
    )
  }
  const ownerRequest = (runId) =>
    one(
      `SELECT m.id,m.text,m.threadId,r.status,r.model,c.sourceId AS replyTo
    FROM runs r JOIN messages m ON m.runId=r.id AND m.botId IS NULL
    LEFT JOIN message_context c ON c.messageId=m.id WHERE r.id=?`,
      runId,
    )
  const sourceOf = (id) => one('SELECT previous,root FROM run_edits WHERE runId=?', id)
  function options(runId, owner = ownerRequest(runId)) {
    if (!owner || owner.status !== 'done' || !owner.text) return []
    // A fresh task assignment always needs a new ownership check. Restoring
    // a private answer to recall must not create a shortcut around that gate.
    if (one('SELECT 1 FROM board_runs WHERE runId=?', runId)) return []
    const reply = owner.replyTo && one('SELECT runId FROM messages WHERE id=?', owner.replyTo)
    if (owner.replyTo && !reply) return []
    return many(
      `SELECT DISTINCT m.botId,b.models FROM jobs j JOIN messages m ON m.id=j.messageId
       JOIN bots b ON m.botId=b.id WHERE j.runId=? AND j.parent IS NULL ORDER BY j.rowid`,
      runId,
    )
      .map(({ botId, models }) => {
        let allowed = permissions.forReply(runId, JSON.parse(models))
        if (reply) allowed = permissions.forReply(reply.runId, allowed)
        return { botId, allowed }
      })
      .filter((x) => x.allowed.length)
  }

  function details(runId) {
    if (typeof runId !== 'string' || !/^[\w-]{1,80}$/.test(runId)) return
    const owner = ownerRequest(runId)
    if (!owner) return
    const stages = many(
      `SELECT j.id,j.parent,j.depth,j.state,j.review,j.requested,
      m.id AS messageId,m.botId,m.threadId,m.provider,
      CASE WHEN j.parent IS NOT NULL THEN substr(j.task,1,4000) END AS assignment
      FROM jobs j JOIN messages m ON j.messageId=m.id WHERE j.runId=? ORDER BY j.rowid`,
      runId,
    )
    const attempts = many(
      `SELECT a.jobId,a.messageId,a.phase,a.step,a.requested,a.provider,a.outcome,a.started,a.ended
      FROM task_attempts a JOIN jobs j ON j.id=a.jobId WHERE j.runId=? ORDER BY a.seq`,
      runId,
    )
    const root = sourceOf(runId)?.root || runId
    const versions = many(
      `SELECT m.id,m.runId FROM messages m JOIN runs r ON r.id=m.runId
      WHERE (r.id=? OR r.id IN (SELECT runId FROM run_edits WHERE root=?)) AND m.botId IS NULL
      ORDER BY r.rowid`,
      root,
      root,
    )
    const replyTo =
      owner.replyTo &&
      one(
        'SELECT id FROM messages WHERE id=? AND runId NOT IN (SELECT runId FROM effective_exclusions)',
        owner.replyTo,
      )?.id
    return {
      id: runId,
      status: owner.status,
      threadId: owner.threadId,
      owner: owner.id,
      replyTo: replyTo ?? null,
      requested: owner.model,
      targets: options(runId, owner),
      versions,
      stages: stages.map((stage) => ({
        ...stage,
        review: !!stage.review,
        attempts: attempts.filter((x) => x.jobId === stage.id).map(({ jobId, ...attempt }) => attempt),
      })),
    }
  }
  // A plan can be shared across bots. Keep the most recent completed
  // provider outcome separate from the current sign-in probe.
  const last = db.prepare(`SELECT outcome,ended FROM task_attempts
    WHERE provider=? AND ended IS NOT NULL AND outcome IN ('ok','quota','rate','unavailable','transient','denied','failed')
    ORDER BY ended DESC,seq DESC LIMIT 1`)
  function withAttempts(providers) {
    const summary = { ...providers }
    for (const id of PROVIDERS) {
      if (!providers[id]) continue
      const row = last.get(id)
      if (row) summary[id] = { ...providers[id], lastAttempt: { ...row } }
    }
    return summary
  }
  return { details, track, stop, sourceOf, options, ownerRequest, withAttempts }
}
