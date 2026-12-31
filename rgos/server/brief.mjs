// Operational totals only. Exclude imported notes (no job), message bodies,
// attachment data, deleted identities and the current request.
export function activityBrief(db, job, work, days, now = Date.now()) {
  const start = now - days * 86400000
  const activity = db
    .prepare(
      'SELECT b.name, j.state, m.provider, COUNT(*) AS replies FROM jobs j JOIN messages m ON m.id=j.messageId ' +
        'JOIN bots b ON b.id=m.botId WHERE m.createdAt>=? AND m.createdAt<=? AND b.name IS NOT NULL AND j.runId<>? ' +
        'GROUP BY b.id,j.state,m.provider ORDER BY replies DESC LIMIT 120',
    )
    .all(start, now, job.runId)
  const routines = db.prepare('SELECT paused, COUNT(*) AS total FROM routines GROUP BY paused').all()
  return { days, asOf: new Date(now).toISOString(), activity, routines, taskCounts: work?.counts?.() ?? null }
}
