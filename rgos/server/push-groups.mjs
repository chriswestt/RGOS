// Owner preferences are scoped to a single conversation. All delivery
// channels receive the same terminal reply IDs, never the text of a reply.
export function createGroupAlerts(db, requireInput) {
  db.exec(`CREATE TABLE IF NOT EXISTS group_alerts (
    threadId TEXT PRIMARY KEY REFERENCES threads ON DELETE CASCADE, settings TEXT NOT NULL
  );
  CREATE TABLE IF NOT EXISTS group_notice_targets (
    runId TEXT PRIMARY KEY REFERENCES runs ON DELETE CASCADE, targets TEXT NOT NULL
  )`)
  const lookup = db.prepare('SELECT settings FROM group_alerts WHERE threadId=?')
  const list = db.prepare('SELECT threadId,settings FROM group_alerts')
  const replies = db.prepare(`SELECT m.botId, m.id AS messageId, j.parent FROM jobs j
    JOIN messages m ON m.id=j.messageId AND m.runId=j.runId
    WHERE j.runId=? AND m.threadId=? AND m.status='done' AND j.state='done' ORDER BY m.rowid`)
  const last = db.prepare(`SELECT id AS messageId FROM messages WHERE runId=? AND threadId=?
    AND status=? AND botId IS NOT NULL ORDER BY rowid DESC LIMIT 1`)
  // Resume replaces temporary "delegated step paused" markers. Only a real
  // job in the original chat has a message that will survive the retry.
  const paused = db.prepare(`SELECT m.runId, m.id AS messageId FROM jobs j
    JOIN messages m ON m.id=j.messageId AND m.runId=j.runId
    JOIN runs r ON r.id=m.runId AND r.threadId=m.threadId
    WHERE j.runId IN (SELECT value FROM json_each(?)) AND m.status='paused' ORDER BY m.rowid`)
  function pausedTargets(ids) {
    const rows = paused.all(JSON.stringify(ids))
    return new Map(rows.map(({ runId, messageId }) => [runId, { messageId }]))
  }
  const title = db.prepare(
    'SELECT t.title FROM threads t JOIN runs r ON r.threadId=t.id WHERE t.id=? AND r.id=? AND r.status=?',
  )
  const name = db.prepare('SELECT name FROM bots WHERE id=?')
  const recorded = db.prepare('SELECT targets FROM group_notice_targets WHERE runId=?')
  const byRun = db.prepare(
    'SELECT * FROM group_notice_targets WHERE runId IN (SELECT value FROM json_each(?))',
  )
  const all = db.prepare('SELECT * FROM group_notice_targets')

  function save(thread, input) {
    requireInput(thread.group, 'Choose a group conversation.')
    function normalize(value) {
      if (value === null) return null
      requireInput(
        value &&
          typeof value === 'object' &&
          !Array.isArray(value) &&
          Object.keys(value).length === thread.botIds.length &&
          thread.botIds.every(
            (id) => Object.hasOwn(value, id) && ['all', 'mine', 'mute'].includes(value[id]),
          ),
        'Choose a notification option for each group member.',
      )
      return JSON.stringify(Object.fromEntries(thread.botIds.map((id) => [id, value[id]])))
    }
    const settings = normalize(input.settings)
    const current = lookup.get(thread.id)?.settings ?? null
    requireInput(
      normalize(input.expected) === current || settings === current,
      'Group notifications changed on another device. Check the latest choices and try again.',
    )
    if (settings === null) db.prepare('DELETE FROM group_alerts WHERE threadId=?').run(thread.id)
    else db.prepare('INSERT OR REPLACE INTO group_alerts VALUES (?,?)').run(thread.id, settings)
    return { type: 'groupAlerts', threadId: thread.id }
  }

  // Freeze the eligible reply IDs when the task completes. A device which
  // refreshes later must observe the same choice, even after a mode change.
  // No text, names or credentials are stored here. An empty list is silence.
  function record({ id, threadId }) {
    const configured = lookup.get(threadId)
    if (!configured) return
    const settings = JSON.parse(configured.settings)
    // A final review keeps the original job's parent link. A helper job
    // has a parent even when it replies in the original group. Joining jobs
    // skips @handoff markers, preliminary plans and off-thread replies.
    const targets = replies
      .all(id, threadId)
      .filter(
        ({ botId, parent }) => settings[botId] === 'all' || (settings[botId] === 'mine' && parent === null),
      )
      .map(({ botId, messageId }) => ({ botId, messageId }))
    db.prepare('INSERT OR IGNORE INTO group_notice_targets VALUES (?,?)').run(id, JSON.stringify(targets))
  }
  function decorate(threads, transcript) {
    const settings = new Map(list.all().map((row) => [row.threadId, JSON.parse(row.settings)]))
    for (const thread of threads) if (settings.has(thread.id)) thread.alerts = settings.get(thread.id)
    if (transcript.runs.length) {
      const rows = transcript.delta ? byRun.all(JSON.stringify(transcript.runs.map((r) => r.id))) : all.all()
      if (rows.length) {
        const targets = new Map(rows.map(({ runId, targets }) => [runId, JSON.parse(targets)]))
        for (const run of transcript.runs) if (targets.has(run.id)) run.alertTargets = targets.get(run.id)
      }
      const holds = transcript.runs.filter((run) => run.status === 'paused')
      if (holds.length) {
        const targets = pausedTargets(holds.map((run) => run.id))
        for (const run of holds) run.alertTargets = [targets.get(run.id) ?? {}]
      }
    }
    return { threads, ...transcript }
  }
  function notices({ threadId, runId, status }) {
    const label = title.get(threadId, runId, status)?.title
    if (!label || !['done', 'paused', 'error'].includes(status)) return []
    const custom = status === 'done' && recorded.get(runId)
    const targets = custom
      ? JSON.parse(custom.targets)
      : status === 'paused'
        ? [pausedTargets([runId]).get(runId) ?? {}]
        : [last.get(runId, threadId, status) ?? {}]
    return targets.map(({ botId, messageId }) => ({
      type: 'run',
      status,
      threadId,
      runId,
      label,
      ...(messageId ? { messageId } : {}),
      ...(botId ? { speaker: name.get(botId)?.name } : {}),
    }))
  }
  return { save, record, decorate, notices }
}
