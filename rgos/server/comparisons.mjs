// An owner requests exact, independent providers for a single bot. No model
// can initiate another comparison or expand the approved provider set.
import { PROVIDERS } from './providers.mjs'

function invalid() {
  throw Object.assign(
    Error('Choose two to four different allowed models and an optional final writer from that list.'),
    { expose: true, status: 400, statusCode: 400 },
  )
}

export function comparisonFor(p, thread) {
  if (p.type !== 'compare') {
    if (p.comparison !== undefined) invalid()
    return
  }
  const { models, writer } = p.comparison ?? {}
  if (
    p.model != null ||
    p.reviseRun != null ||
    (thread.group && !p.botId) ||
    typeof p.text !== 'string' ||
    !p.text.trim() ||
    !Array.isArray(models) ||
    models.length < 2 ||
    models.length > 4 ||
    new Set(models).size !== models.length ||
    !models.every((model) => PROVIDERS.includes(model)) ||
    (writer !== undefined && !models.includes(writer)) ||
    Object.keys(p.comparison).some((k) => k !== 'models' && k !== 'writer')
  )
    invalid()
  return { models, writer }
}
export function createComparisons(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS run_comparisons (
    runId TEXT PRIMARY KEY REFERENCES runs ON DELETE CASCADE, plan TEXT NOT NULL)`)
  const insert = db.prepare('INSERT INTO run_comparisons VALUES(?,?)')
  const find = db.prepare('SELECT plan FROM run_comparisons WHERE runId=?')
  const results = db.prepare(`SELECT m.botId,m.text,m.provider,j.requested
    FROM jobs j JOIN messages m ON m.id=j.messageId
    WHERE j.runId=? AND j.review=0 AND j.state='done' ORDER BY j.rowid`)
  const pending = new Map()
  return {
    add(id, plan) {
      insert.run(id, JSON.stringify(plan))
    },
    matches(id, plan) {
      return find.get(id)?.plan === JSON.stringify(plan)
    },
    get(id) {
      const entry = find.get(id)
      return entry && JSON.parse(entry.plan)
    },
    // The shared engine lookup may also commit an explicit "remember" once.
    // Never repeat that request once per model. A resumed run rechecks receipts.
    recall(job, start) {
      if (!job.comparison) return start()
      if (job.review) return {}
      if (!pending.has(job.runId)) pending.set(job.runId, start())
      return pending.get(job.runId)
    },
    release(id) {
      pending.delete(id)
    },
    reviews(job) {
      if (!job.review) return []
      const rows = results.all(job.runId)
      if (
        rows.length !== job.comparison.models.length ||
        rows.some((row, i) => row.provider !== job.comparison.models[i] || row.requested !== row.provider)
      )
        throw Error('Incomplete comparison')
      return rows
    },
    transcript(ids) {
      const byId = new Map()
      for (const { runId, plan, messageId, requested, review } of db
        .prepare(
          `
        SELECT c.*,j.messageId,j.requested,j.review FROM run_comparisons c JOIN jobs j ON j.runId=c.runId
        ${ids ? 'WHERE c.runId IN (SELECT value FROM json_each(?))' : ''} ORDER BY j.rowid`,
        )
        .all(...(ids ? [JSON.stringify(ids)] : []))) {
        if (!byId.has(runId)) byId.set(runId, { ...JSON.parse(plan), answers: [] })
        const view = byId.get(runId)
        if (review) view.final = messageId
        else view.answers.push({ id: messageId, model: requested })
      }
      return byId
    },
  }
}
