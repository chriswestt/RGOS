import { randomUUID } from 'node:crypto'
import { validateBoardInput } from './work-board.mjs'

const fail = (code) => {
  throw Object.assign(Error(), { code })
}

// A replayed dispatch is historical. Verify the current local task again
// before a model can start or resume.
export function createWorkRuns(db, work, check) {
  db.exec(`CREATE TABLE IF NOT EXISTS board_runs (
  runId TEXT PRIMARY KEY REFERENCES runs ON DELETE CASCADE, approval TEXT NOT NULL,
  dispatchId TEXT NOT NULL, finishId TEXT NOT NULL, started INTEGER NOT NULL DEFAULT 0,
  sync TEXT NOT NULL DEFAULT 'pending')`)
  // Approvals never survive a worker restart. In particular, do not replay
  // assignments from a retired board into this installation's private tasks.
  const stale = `SELECT runId FROM board_runs WHERE json_extract(approval,'$.scope') IS NOT ?`
  function localScope() {
    const status = work?.status()
    return status?.mode === 'local' && status.workspace === 'local:tasks' ? status.scope : null
  }
  const scope = localScope()
  db.exec('BEGIN IMMEDIATE')
  try {
    db.prepare(
      `UPDATE messages SET status='error', text=?
      WHERE status='paused' AND runId IN (${stale})`,
    ).run(
      'Assignment interrupted. Open Team tasks to check the owner and any result before assigning it again.',
      scope,
    )
    db.prepare(`UPDATE jobs SET state='error' WHERE state='paused' AND runId IN (${stale})`).run(scope)
    db.prepare(`UPDATE runs SET status='error' WHERE status='paused' AND id IN (${stale})`).run(scope)
    db.prepare(
      `UPDATE board_runs SET sync='check' WHERE sync='pending' AND json_extract(approval,'$.scope') IS NOT ?`,
    ).run(scope)
    db.exec('COMMIT')
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
  const read = db.prepare('SELECT * FROM board_runs WHERE runId=?')
  const start = db.prepare('UPDATE board_runs SET started=1 WHERE runId=?')
  const sync = db.prepare('UPDATE board_runs SET sync=? WHERE runId=?')
  const add = db.prepare('INSERT INTO board_runs(runId,approval,dispatchId,finishId) VALUES(?,?,?,?)')
  function request(p, thread, roster, ids) {
    const b = p.boardTask
    if (b === undefined) return
    check(
      work &&
        b &&
        typeof b === 'object' &&
        Object.keys(b).length === 6 &&
        p.type === 'send' &&
        !thread.group &&
        thread.botIds.length === 1 &&
        !ids.length &&
        !p.model &&
        p.vision === undefined &&
        p.replyTo == null &&
        p.reviseRun == null &&
        !p.comparison &&
        b.confirmed === true,
      'Confirm this task for a single bot with a plain text message.',
    )
    const bot = roster.find((item) => item.id === thread.botIds[0])
    check(
      b.agent === bot.name &&
        JSON.stringify(b.models) === JSON.stringify(bot.order) &&
        typeof b.scope === 'string' &&
        localScope() === b.scope,
      'The bot or board changed. Open Team tasks and check the assignment.',
    )
    validateBoardInput({
      action: 'dispatch',
      taskId: b.id,
      revision: b.revision,
      requestId: randomUUID(),
      agent: b.agent,
    })
    return JSON.stringify({
      scope: b.scope,
      id: b.id,
      revision: b.revision,
      agent: b.agent,
      models: b.models,
    })
  }
  function get(runId) {
    const row = read.get(runId)
    if (row) return { ...row, ...JSON.parse(row.approval) }
  }
  function confirm(bot, b) {
    if (!bot || bot.name !== b.agent || JSON.stringify(bot.order) !== JSON.stringify(b.models))
      fail('board_changed')
  }
  async function take(b, signal) {
    if (!b.scope || localScope() !== b.scope) fail('board_changed')
    const { id: taskId, scope, agent, revision, runId } = b
    try {
      // Do not abort in the middle of a claim. If Stop raced the response,
      // record which exact revision we won before marking that one blocked.
      const request = { action: 'dispatch', scope, taskId, revision, agent, requestId: b.dispatchId }
      let accepted
      try {
        accepted = await work.action(request)
      } catch (error) {
        if (signal.aborted || !db.isOpen || error.status !== 503) throw error
        accepted = await work.action(request)
      }
      const current = (task, member) =>
        task?.id === taskId &&
        task.ownerId === member.id &&
        task.agent === agent &&
        task.stage === 'working' &&
        task.revision === revision + 1
      if (!current(accepted.task, accepted.member) || !db.isOpen) fail('board_changed')
      start.run(runId)
      if (signal.aborted) {
        await settle(runId, false)
        return
      }
      const { events, member } = await work.action({ scope, action: 'history', taskId }, signal)
      if (!current(events[0], member)) fail('board_changed')
      return events[0]
    } catch (e) {
      fail(
        e.code === 'board_changed' || [400, 403, 404, 409].includes(e.status)
          ? 'board_changed'
          : 'board_unavailable',
      )
    }
  }
  async function settle(runId, success) {
    if (!db.isOpen) return
    const b = get(runId)
    if (!b?.started || b.sync !== 'pending') return
    const base = { scope: b.scope, taskId: b.id, revision: b.revision + 1, requestId: b.finishId }
    try {
      if (!b.scope || localScope() !== b.scope) fail('board_changed')
      const payload = success
        ? { action: 'finish', ...base }
        : { action: 'update', ...base, stage: 'blocked' }
      const response = await work.action(payload)
      if (response.task?.id !== b.id || response.task?.stage !== (success ? 'review' : 'blocked'))
        fail('board_changed')
      if (db.isOpen) sync.run('synced', runId)
    } catch {
      if (db.isOpen) sync.run('check', runId)
    }
  }
  return {
    request,
    get,
    take,
    confirm,
    settle,
    bind: (id, approval) => add.run(id, approval, randomUUID(), randomUUID()),
    matches: (id, approval) => read.get(id)?.approval === approval,
  }
}
