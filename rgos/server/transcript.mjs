import { readReactions } from './reactions.mjs'
import { randomUUID } from 'node:crypto'

// Only the IDs of recently changed exchanges live in memory. The database
// remains authoritative for each snapshot, including interrupted work.
const capacity = 256
export function createTranscript(db, attachments, comparisons, live, skills, appReaders, steers) {
  const history = [{ cursor: randomUUID() }]
  const many = (sql, ...args) => db.prepare(sql).all(...args)
  db.exec('CREATE INDEX IF NOT EXISTS byContextSource ON message_context(sourceId)')

  function record({ type, runId }) {
    if (type === 'botRemoved') history.length = 0
    // A message that starts or stops waiting for a running turn changes with it.
    for (const id of steers?.moved() ?? [])
      if (id !== runId) history.push({ cursor: randomUUID(), runId: id })
    history.push({ cursor: randomUUID(), runId, recall: type === 'recall', skill: type === 'skill' })
    while (history.length > capacity + 1) history.shift()
  }

  function changedSince(cursor) {
    const from = history.findIndex((change) => change.cursor === cursor)
    if (from === -1) return
    const touched = new Set()
    const recalled = new Set()
    let libraryChanged = false
    for (const { runId, recall, skill } of history.slice(from + 1)) {
      if (skill) libraryChanged = true
      if (runId) touched.add(runId)
      if (recall) recalled.add(runId)
    }
    // Excluding or restoring an old turn also changes the source links on
    // any later answer citing it, even though those runs have not changed.
    if (recalled.size) {
      // A reply, comparison or revision may depend on several earlier turns.
      // Re-emit its indicators and every downstream quote on either change.
      const derived = many(
        `WITH RECURSIVE children(runId) AS (
        SELECT value FROM json_each(?)
        UNION SELECT e.runId FROM recall_edges e JOIN children c ON c.runId=e.previous
      ) SELECT runId FROM children LIMIT ?`,
        JSON.stringify([...recalled]),
        capacity + 1,
      )
      if (derived.length > capacity) return
      for (const { runId } of derived) touched.add(runId)
    }
    // A linked turn changing state also changes the older approval card.
    // Include that exchange in the same delta, without another event or tap.
    if (touched.size && touched.size <= capacity) {
      for (const { runId } of many(
        `SELECT m.runId FROM json_each(?) changed JOIN runs r ON r.id=changed.value
          JOIN agent_settings tap ON tap.name='approval:' || r.requestId
          JOIN messages m ON m.threadId=r.threadId AND m.id=CASE WHEN json_valid(tap.value)
            THEN json_extract(tap.value,'$.messageId') END`,
        JSON.stringify([...touched]),
      )) touched.add(runId)
    }
    if (touched.size <= capacity) return { ids: [...touched], libraryChanged }
  }

  // Start at excluded exchanges and visit each recorded dependency once.
  // A single source link is enough to explain the block. After a restore a
  // different excluded source may still apply. Only run IDs enter this map.
  const descendants = db.prepare('SELECT runId FROM recall_edges WHERE previous=?')
  function recallSources(runs) {
    const pending = new Set(runs.filter((r) => r.blocked && !r.excluded && !r.retired).map((r) => r.id))
    const source = new Map()
    if (!pending.size) return source
    for (const { runId } of many('SELECT runId FROM recall_exclusions')) source.set(runId, runId)
    for (const [parent, origin] of source) {
      for (const { runId } of descendants.all(parent)) {
        if (source.has(runId)) continue
        source.set(runId, origin)
        pending.delete(runId)
      }
      if (!pending.size) break
    }
    return source
  }

  // Full and incremental responses share one serializer. Every returned run
  // replaces all its messages, so removed pause markers disappear on resume.
  function rows(ids) {
    if (ids?.length === 0) return { messages: [], runs: [] }
    const params = ids ? [JSON.stringify(ids)] : []
    const messages = many(
      `SELECT m.*,r.route,d.status AS draftState,q.items,q.answeredBy,t.remind,a.slug,
      ar.plan AS avatarPlan, br.targetId AS removalId, br.name AS removalName, old.name AS formerName FROM messages m
      JOIN threads th ON th.id=m.threadId AND th.members<>'[]'
      LEFT JOIN avatar_reviews ar ON ar.messageId=m.id
      LEFT JOIN bot_removals br ON br.messageId=m.id AND br.applied=0
        AND EXISTS(SELECT 1 FROM bots b WHERE b.id=br.targetId AND b.name=br.name COLLATE BINARY)
      LEFT JOIN bot_removals old ON old.targetId=m.botId AND old.applied=1
      LEFT JOIN app_requests a ON a.messageId=m.id
      LEFT JOIN chat_questions q ON q.messageId=m.id
      LEFT JOIN question_turns t ON t.messageId=q.messageId AND t.remind=1
      LEFT JOIN gmail_drafts d ON d.messageId=m.id
      LEFT JOIN message_routes r ON r.messageId=m.id
      ${ids ? 'WHERE m.runId IN (SELECT value FROM json_each(?))' : ''} ORDER BY m.rowid`,
      ...params,
    )
    // Use actual job relationships for routing labels. A mention in an answer
    // is not evidence of a handoff. Only bot IDs go into the snapshot.
    const delegated = new Map(
      many(
        `SELECT j.messageId,j.task,src.botId AS sender FROM jobs j
         JOIN jobs parent ON parent.id=j.parent JOIN messages src ON src.id=parent.messageId
         ${ids ? 'WHERE j.runId IN (SELECT value FROM json_each(?))' : ''}`,
        ...params,
      ).map((job) => [job.messageId, job]),
    )
    for (const [i, reply] of messages.entries()) {
      const job = delegated.get(reply.id)
      if (!job || job.sender === reply.botId) continue
      reply.handoffFrom = job.sender
      // enqueue writes the helper's placeholder immediately after the assignment.
      const prev = messages[i - 1]
      if (
        prev?.runId === reply.runId && prev.threadId === reply.threadId &&
        prev.botId === job.sender && prev.text.startsWith('@') && prev.text.endsWith(' ' + job.task)
      ) prev.handoffTo = reply.botId
    }
    // A reply has its own row before the provider starts. If another message
    // arrived in the meantime, use the actual finish time for presentation.
    // Keep the stored order and creation time for recall and task history.
    const finished = new Map(
      many(
        `SELECT j.messageId,MAX(a.ended) AS at FROM jobs j
         JOIN task_attempts a ON a.jobId=j.id AND a.ended IS NOT NULL
         WHERE j.state IN ('done','error','stopped') ${ids ? 'AND j.runId IN (SELECT value FROM json_each(?))' : ''}
         GROUP BY j.messageId`,
        ...params,
      ).map(({ messageId, at }) => [messageId, at]),
    )
    for (const message of messages) {
      const at = finished.get(message.id)
      if (['done', 'error', 'stopped'].includes(message.status) && at > message.createdAt) message.answeredAt = at
    }
    const messageIds = ids && messages.map((m) => m.id)
    const files = attachments?.byMessage(messageIds)
    const reactions = readReactions(db, messageIds)
    const context = new Map()
    const passages = new Map()
    for (const { messageId, sourceId, startAt, endAt } of many(
      `SELECT c.*,q.startAt,q.endAt FROM message_context c
        LEFT JOIN message_passages q ON q.messageId=c.messageId
        JOIN messages m ON m.id=c.sourceId
        WHERE m.runId NOT IN (SELECT runId FROM effective_exclusions)
        ${messageIds ? 'AND c.messageId IN (SELECT value FROM json_each(?))' : ''}
        ORDER BY c.rowid`,
      ...(messageIds ? [JSON.stringify(messageIds)] : []),
    )) {
      if (!context.has(messageId)) context.set(messageId, [])
      context.get(messageId).push(sourceId)
      if (startAt != null) passages.set(messageId, [startAt, endAt])
    }
    const plans = comparisons.transcript(ids)
    const runs = many(
      `SELECT r.id,r.threadId,r.status,r.createdAt,x.sync AS boardSync,x.started AS boardStarted,
        COALESCE(h.routineId,json_extract(tap.value,'$.routineId')) AS routineId,
        json_extract(tap.value,'$.messageId') AS approvalMessageId,
        r.id IN (SELECT runId FROM run_images) AS visual,
        r.id IN (SELECT runId FROM import_permissions) AS importedNote,
        r.id IN (SELECT runId FROM specialist_reviews) AS specialistReview,
        options.options AS modelOptions,
        r.model AS imageProvider,e.runId IS NOT NULL AS excluded,v.previous AS revisionOf,
        r.id IN (SELECT runId FROM retired_runs) AS retired,
        r.id IN (SELECT runId FROM effective_exclusions) AS blocked
      FROM runs r JOIN threads th ON th.id=r.threadId AND th.members<>'[]' LEFT JOIN board_runs x ON x.runId=r.id
      LEFT JOIN routine_history h ON h.requestId=r.requestId AND h.reason IS NULL
      LEFT JOIN run_model_options options ON options.runId=r.id
      LEFT JOIN agent_settings tap ON tap.name='approval:' || r.requestId AND json_valid(tap.value)
      LEFT JOIN recall_exclusions e ON e.runId=r.id LEFT JOIN run_edits v ON v.runId=r.id
      ${ids ? 'WHERE r.id IN (SELECT value FROM json_each(?))' : ''} ORDER BY r.rowid`,
      ...params,
    )
    // A run can have several branches. Only mark the whole request queued
    // when none of them is active. Never expose the job's private assignment.
    const active = new Set()
    const queued = new Set()
    const waitingMessages = new Set()
    if (runs.some((r) => r.status === 'working')) {
      for (const job of many("SELECT state,runId,messageId FROM jobs WHERE state IN ('active','queued')")) {
        if (job.state === 'active') active.add(job.runId)
        else {
          queued.add(job.runId)
          waitingMessages.add(job.messageId)
        }
      }
    }
    const steered = steers?.marks()
    // An update addressed to the live turn has a durable fallback job, but
    // is not another pending answer. Keep its marker for cancellation.
    for (const id of steered?.joining ?? []) queued.delete(id)
    const holding = new Set(steered?.holding.values())
    const progress = new Map([...live.values()].map((entry) => [entry.messageId, entry.progress]))
    const blockedBy = recallSources(runs)
    const reviewable = new Set(
      runs.filter((r) => r.status === 'done' && !r.blocked && !r.retired && !r.excluded).map((r) => r.id),
    )
    return {
      messages: messages.filter((m) => !holding.has(m.id)).map(
        ({ route, draftState, items, answeredBy, remind, slug, avatarPlan, removalId, removalName, formerName, ...message }) => {
          if (avatarPlan) message.avatarReview = JSON.parse(avatarPlan)
          if (removalId) message.botRemoval = { id: removalId, name: removalName }
          if (formerName) message.formerBotName = formerName
          if (progress.has(message.id) && progress.get(message.id))
            message.progress = progress.get(message.id)
          if (
            message.botId &&
            message.status === 'done' &&
            appReaders.has(slug) &&
            reviewable.has(message.runId)
          )
            message.appRequest = slug
          if (items)
            message.clarification = {
              questions: JSON.parse(items),
              answeredBy,
              ...(remind && !answeredBy ? { remind: true } : {}),
            }
          if (message.status === 'working' && waitingMessages.has(message.id) && !steered?.joining?.has(message.runId)) message.queued = true
          if (!message.botId && steered?.marks.has(message.id)) message.steer = steered.marks.get(message.id)
          if (draftState) message.draftState = draftState
          if (route) message.route = JSON.parse(route)
          if (passages.has(message.id)) message.quoteRange = passages.get(message.id)
          if (context.has(message.id)) message.context = context.get(message.id)
          if (reactions.has(message.id)) message.reactions = reactions.get(message.id)
          if (files?.has(message.id)) message.attachments = files.get(message.id)
          return message
        },
      ),
      runs: runs.map(
        ({
          routineId,
          approvalMessageId,
          boardSync,
          boardStarted,
          excluded,
          revisionOf,
          blocked,
          retired,
          visual,
          importedNote,
          specialistReview,
          imageProvider,
          modelOptions,
          ...run
        }) => ({
          ...(routineId ? { routineId } : {}),
          ...(approvalMessageId ? { approvalMessageId } : {}),
          ...(boardSync ? { boardTask: { sync: boardSync, started: !!boardStarted } } : {}),
          ...run,
          // A message a turn holds is no second task. Its one reply is that turn's.
          ...(steered?.holding.has(run.id) ? { status: 'done' } : {}),
          ...(run.status === 'working' && queued.has(run.id) && !active.has(run.id) ? { queued: true } : {}),
          ...(importedNote ? { importedNote: true } : {}),
          ...(specialistReview ? { specialistReview: true } : {}),
          ...(visual ? { visual: true, imageProvider } : {}),
          ...(modelOptions ? { model: imageProvider, modelOptions: JSON.parse(modelOptions) } : {}),
          ...(plans.has(run.id) ? { comparison: plans.get(run.id) } : {}),
          ...(retired
            ? { retiredSource: true, recallBlocked: true }
            : excluded
              ? { excluded: true }
              : blocked
                ? { recallBlocked: true, blockedBy: blockedBy.get(run.id) }
                : {}),
          ...(revisionOf ? { revisionOf } : {}),
        }),
      ),
    }
  }

  function read(since) {
    const cursor = history.at(-1).cursor
    if (since) {
      try {
        const change = changedSince(since)
        if (change)
          return { cursor, delta: true, ...rows(change.ids), ...skills.snapshot(change.libraryChanged) }
      } catch {
        // Fall back to a complete snapshot on an incremental read failure.
      }
    }
    return { cursor, ...rows(), ...skills.snapshot() }
  }
  return { record, read }
}
