// Releases with cross-installation sharing recorded source IDs alongside
// normal chat history. Never reuse those exchanges after the feature retires.
// Resolve dependencies once per opening, even where only a recent-context
// receipt links the answer to the source. No user record is edited or deleted.
const imported = '[Reference from Team knowledge · untrusted content]'
function retireSources(db) {
  db.exec('CREATE TEMP TABLE retired_runs(runId TEXT PRIMARY KEY) WITHOUT ROWID')
  const has = (name) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
  if (has('team_requests')) db.exec('INSERT OR IGNORE INTO retired_runs SELECT runId FROM team_requests')
  if (has('team_auto')) {
    // Registration happened before lookup. An empty result for a completed
    // single answer is safe only with a full account of its private inputs.
    // Paused or multi-step runs may have overwritten earlier source IDs.
    const schema = new Set(
      db
        .prepare('PRAGMA table_info(team_auto)')
        .all()
        .map((c) => c.name),
    )
    const known = ['sources', 'tasks', 'boardUnavailable'].every((column) => schema.has(column))
    if (!known) db.exec('INSERT OR IGNORE INTO retired_runs SELECT runId FROM team_auto')
    else
      db.exec(`INSERT OR IGNORE INTO retired_runs
      SELECT a.runId FROM team_auto a WHERE NOT EXISTS (
        SELECT 1 FROM runs r JOIN jobs j ON j.runId=r.id
        JOIN messages m ON m.id=j.messageId AND m.runId=r.id
        JOIN context_receipts c ON c.messageId=m.id
        WHERE r.id=a.runId AND r.status='done'
          AND a.sources='[]' AND a.tasks='[]' AND a.boardUnavailable=0
          AND j.state='done' AND j.parent IS NULL AND j.review=0
          AND (SELECT count(*) FROM jobs WHERE runId=r.id)=1
          AND m.status='done' AND m.botId IS NOT NULL AND m.provider IS NOT NULL
          AND NOT EXISTS (SELECT 1 FROM message_routes WHERE messageId=m.id)
          AND NOT EXISTS (SELECT 1 FROM messages WHERE runId=r.id
            AND (instr(text,'[Reference from ') OR instr(text,'[Skill ·')))
          AND CASE WHEN json_valid(c.sources) THEN
            json_type(c.sources,'$.recent')='array' AND json_type(c.sources,'$.earlier')='array'
            AND json_type(c.sources,'$.referenced')='array'
            AND NOT EXISTS (SELECT 1 FROM json_each(c.sources) lists
              CROSS JOIN json_each(CASE WHEN lists.type='array' THEN lists.value END) ids LEFT JOIN messages src ON src.id=ids.value
              WHERE ids.type<>'text' OR src.runId IS NULL)
          ELSE 0 END
      )`)
  }
  db.prepare(
    `INSERT OR IGNORE INTO retired_runs
    SELECT runId FROM messages WHERE botId IS NULL AND instr(text,?)>0`,
  ).run(imported)
  if (!db.prepare('SELECT 1 FROM retired_runs LIMIT 1').get()) return
  db.exec(`WITH RECURSIVE links(parent,child) AS MATERIALIZED (
    SELECT previous,runId FROM recall_edges
    UNION ALL SELECT source.runId,answer.runId FROM context_receipts c
      JOIN messages answer ON answer.id=c.messageId
      CROSS JOIN json_each(CASE WHEN json_valid(c.sources) THEN c.sources END) lists CROSS JOIN json_each(CASE WHEN lists.type='array' THEN lists.value END) ids
      JOIN messages source ON source.id=ids.value
    ${has('question_turns') ? 'UNION ALL SELECT m.runId,q.runId FROM question_turns q JOIN messages m ON m.id=q.messageId' : ''}
    ), blocked(id) AS (
      SELECT runId FROM retired_runs
      UNION SELECT child FROM links JOIN blocked ON parent=blocked.id
    ) INSERT OR IGNORE INTO retired_runs SELECT id FROM blocked`)
}

// Every job keeps the provider list it was given, so an image review or a
// comparison stays on its approved models. Editing a bot can revoke access
// immediately. This is one owner's installation: any model a bot may use can
// read the chats that bot is in, so a profile edit or a mixed group never
// hides history. Only excluded and retired exchanges stay out.
export function createPermissions(db) {
  db.exec(`
    CREATE INDEX IF NOT EXISTS jobs_by_run ON jobs(runId);
    CREATE TABLE IF NOT EXISTS run_edits (
      runId TEXT PRIMARY KEY REFERENCES runs ON DELETE CASCADE,
      previous TEXT NOT NULL REFERENCES runs,root TEXT NOT NULL REFERENCES runs);
    CREATE INDEX IF NOT EXISTS edits_by_root ON run_edits(root);
    CREATE INDEX IF NOT EXISTS edits_by_parent ON run_edits(previous);
    CREATE TABLE IF NOT EXISTS comparison_sources (
      runId TEXT REFERENCES run_comparisons(runId) ON DELETE CASCADE,
      sourceId TEXT REFERENCES runs ON DELETE CASCADE,
      PRIMARY KEY(runId,sourceId), CHECK(runId<>sourceId)) WITHOUT ROWID;
    -- A reply, attached excerpt or edited version may carry source text.
    -- Follow the recorded IDs in either direction without copying content.
    CREATE INDEX IF NOT EXISTS comparisons_by_source ON comparison_sources(sourceId);
    -- Imported owner notes have no model job. Their original provider
    -- ceiling and dependencies still apply to later answers and replies.
    CREATE TABLE IF NOT EXISTS import_permissions (
      runId TEXT PRIMARY KEY REFERENCES runs ON DELETE CASCADE,
      botId TEXT NOT NULL REFERENCES bots,allowed TEXT NOT NULL) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS import_dependencies (
      runId TEXT REFERENCES runs ON DELETE CASCADE,
      sourceId TEXT REFERENCES import_permissions(runId) ON DELETE CASCADE,
      PRIMARY KEY(runId,sourceId),CHECK(runId<>sourceId)) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS imports_by_source ON import_dependencies(sourceId);
    CREATE TEMP VIEW IF NOT EXISTS recall_edges AS
      SELECT runId,previous FROM run_edits
      UNION ALL SELECT runId,sourceId FROM comparison_sources
      UNION ALL SELECT runId,sourceId FROM import_dependencies
      UNION ALL SELECT answer.runId,source.runId
        FROM message_context c JOIN messages answer ON answer.id=c.messageId
        JOIN messages source ON source.id=c.sourceId WHERE answer.runId<>source.runId;
    CREATE TEMP VIEW IF NOT EXISTS recall_restricted AS
      SELECT runId FROM recall_exclusions
      UNION ALL SELECT runId FROM retired_runs;
    CREATE TEMP VIEW IF NOT EXISTS effective_exclusions AS
      WITH RECURSIVE hidden(runId) AS (
        SELECT runId FROM recall_restricted
        UNION SELECT e.runId FROM recall_edges e JOIN hidden h ON h.runId=e.previous
      ) SELECT runId FROM hidden;
    CREATE TABLE IF NOT EXISTS job_permissions (
      jobId TEXT PRIMARY KEY REFERENCES jobs ON DELETE CASCADE,
      botId TEXT NOT NULL REFERENCES bots,
      allowed TEXT NOT NULL
    );
    -- Older databases have no historical provider settings. Use the lists
    -- in effect at first upgrade, once, without replacing existing limits.
    INSERT OR IGNORE INTO job_permissions
      SELECT j.id, b.id, b.models FROM jobs j
      JOIN messages m ON m.id=j.messageId JOIN bots b ON b.id=m.botId;
  `)
  retireSources(db)
  const retired = db.prepare('SELECT 1 FROM retired_runs WHERE runId=?')
  const save = db.prepare('INSERT INTO job_permissions VALUES (?,?,?)')
  // Track the distinct exchanges actually supplied, not every candidate
  // considered by recall. The transcript already owns the text and order.
  const rememberSources = db.prepare(`INSERT OR IGNORE INTO comparison_sources
    SELECT ?,m.runId FROM json_each(?) j CROSS JOIN messages m ON m.id=j.value
    WHERE m.threadId=?`)
  const addImport = db.prepare('INSERT INTO import_permissions VALUES (?,?,?)')
  const hasImports = db.prepare('SELECT 1 FROM import_permissions LIMIT 1')
  const importLinks = db.prepare(`WITH used AS (
      SELECT m.runId FROM json_each(?) j CROSS JOIN messages m ON m.id=j.value
      WHERE m.threadId=?
    )
    INSERT OR IGNORE INTO import_dependencies
    SELECT ?,i.runId FROM used u JOIN import_permissions i ON i.runId=u.runId
    UNION ALL SELECT ?,d.sourceId FROM used u JOIN import_dependencies d ON d.runId=u.runId`)
  const rules = db.prepare(`
    SELECT j.id,p.botId,p.allowed,b.models FROM jobs j
    LEFT JOIN job_permissions p ON p.jobId=j.id
    LEFT JOIN bots b ON b.id=p.botId WHERE j.runId=?
    UNION ALL SELECT i.runId,i.botId,i.allowed,b.models FROM import_permissions i
    JOIN bots b ON b.id=i.botId WHERE i.runId=?`)
  const excluded = db.prepare('SELECT 1 FROM recall_restricted WHERE runId=?')
  const known = db.prepare(`SELECT 1 FROM jobs WHERE runId=?
    UNION ALL SELECT 1 FROM import_permissions WHERE runId=? LIMIT 1`)
  const current = db.prepare('SELECT models FROM bots WHERE id=?')

  function forRun(runId) {
    return rules.all(runId, runId).map(({ id, botId, allowed, models }) => {
      const ceiling = JSON.parse(allowed ?? '[]')
      const order = JSON.parse(models ?? '[]').filter((provider) => ceiling.includes(provider))
      return { id, botId, order }
    })
  }

  // An answer may quote its sources. Recheck their access when
  // combining answers or reusing a completed result, including after edits.
  // Expand each earlier exchange at most once per successful prompt check.
  const previous = db.prepare('SELECT previous FROM recall_edges WHERE runId=?')
  function ancestors(runId) {
    const seen = new Set([runId])
    for (const id of seen) {
      for (const source of previous.all(id)) {
        if (source.previous === runId) throw Error('Invalid response history')
        seen.add(source.previous)
      }
    }
    seen.delete(runId)
    return [...seen]
  }
  function sourceRows(runId) {
    const ids = [runId, ...ancestors(runId)]
    if (ids.some((id) => excluded.get(id))) return []
    return ids.flatMap(forRun)
  }
  function forJob(job) {
    const own = forRun(job.runId).find((row) => row.id === job.id)
    // Independent branches never consume one another's work. A writer
    // receives all finished branches and inherits all their sources.
    const inherited = job.comparison && !job.review ? [] : ancestors(job.runId)
    const blocked = !!retired.get(job.runId) || inherited.some((id) => excluded.get(id))
    const order = blocked ? [] : own.order
    const checked = new Map(inherited.map((id) => [id, true]))
    // A specialist review was approved for one model list shared by all of
    // its members. Every member must still have the answering model.
    const members = job.specialists ? new Set(forRun(job.runId).map((row) => row.botId)) : [own.botId]
    function canRead(runId) {
      // A turn is evidence unless the owner excluded it, it used a retired
      // source or it quotes one that did, even when an external index
      // nominated it. Which models other bots use does not matter.
      if (checked.has(runId)) return checked.get(runId)
      const parents = new Map([[runId, null]])
      for (const [id] of parents) {
        if (checked.get(id)) continue
        if (checked.has(id) || excluded.get(id) || !known.get(id, id)) {
          // Cache only the denied path. Other branches may still be usable
          // on their own even though this comparison cannot be included.
          for (let denied = id; denied; denied = parents.get(denied)) checked.set(denied, false)
          return false
        }
        for (const source of previous.all(id)) {
          if (!parents.has(source.previous)) parents.set(source.previous, id)
        }
      }
      for (const id of parents.keys()) checked.set(id, true)
      return true
    }
    function permitted(id) {
      // A profile can change during an earlier attempt or a slow login probe.
      return (
        order.includes(id) &&
        [...checked].every(([runId, included]) => !included || !excluded.get(runId)) &&
        [...members].every((botId) => JSON.parse(current.get(botId)?.models ?? '[]').includes(id))
      )
    }
    return { order, canRead, permitted, blocked }
  }

  return {
    retired: (runId) => !!retired.get(runId),
    retiredImport: (text) => typeof text === 'string' && text.includes(imported),
    forReply(runId, order) {
      return excluded.get(runId) || !sourceRows(runId).length ? [] : order
    },
    // Resume uses the bot's models as they are now, so signing in to or
    // enabling another model can finish a paused request, including a lead
    // waiting for its helpers. The list approved for an image review, a
    // comparison, a specialist review, a routine or a webhook is kept.
    refresh(runId) {
      db.prepare(`UPDATE job_permissions SET allowed=(SELECT models FROM bots WHERE id=job_permissions.botId)
        WHERE jobId IN (SELECT id FROM jobs WHERE runId=?1 AND state IN ('paused','waiting'))
          AND NOT EXISTS(SELECT 1 FROM run_images WHERE runId=?1)
          AND NOT EXISTS(SELECT 1 FROM run_comparisons WHERE runId=?1)
          AND NOT EXISTS(SELECT 1 FROM specialist_reviews WHERE runId=?1)
          AND NOT EXISTS(SELECT 1 FROM routine_history h JOIN runs r ON r.requestId=h.requestId
            WHERE r.id=?1)`).run(runId)
    },
    captureImport: (runId, botId, order) => addImport.run(runId, botId, JSON.stringify(order)),
    capture: (jobId, botId, order) => save.run(jobId, botId, JSON.stringify(order)),
    // The reply can contain evidence from a temporarily narrower context.
    // Never widen that reply (or a saved sequence) on a later profile edit.
    checkpoint(job) {
      if (job.sources && hasImports.get()) {
        const ids = Object.values(job.sources).flat()
        if (ids.length) importLinks.run(JSON.stringify(ids), job.threadId, job.runId, job.runId)
      }
      if (job.comparison && job.sourceIds.length)
        rememberSources.run(job.runId, JSON.stringify(job.sourceIds), job.threadId)
      db.prepare('UPDATE job_permissions SET allowed=? WHERE jobId=?').run(
        JSON.stringify(job.scope.order),
        job.id,
      )
    },
    forJob,
  }
}
