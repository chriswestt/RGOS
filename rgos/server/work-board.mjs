// Operational records only. The local service supplies the owner separately
// from the request. No chat, prompt or key is needed.
import { createHash, randomUUID } from 'node:crypto'
import { credential } from './memory.mjs'
import { projectKey } from './project-key.mjs'

const limit = 200
const editable = new Set(['active', 'blocked', 'review', 'done', 'released'])
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
const plainRow = (row) => (row ? { ...row } : null)
const validId = (v) => typeof v === 'string' && uuid.test(v)
const identity = (v, max) =>
  typeof v === 'string' && v.length <= max && /^[a-zA-Z0-9_.:@-]+$/.test(v) && !credential(v)
function requireInput(valid, message = 'Check the board request.', status = 400) {
  if (!valid) throw Object.assign(Error(message), { expose: true, status, statusCode: status })
}
function label(value, max, format = 'label') {
  const note = format === 'note'
  requireInput(typeof value === 'string' && value.length <= max, 'Check the length of the task details.')
  const plain = note ? value.replaceAll('\r\n', '\n') : value
  requireInput(
    !/[\p{Cc}\p{Cs}\p{Bidi_Control}\p{Zl}\p{Zp}\u200b\ufeff\u2060\u00ad]/u.test(
      note ? plain.replaceAll('\n', '') : plain,
    ),
    'Use plain text for task details.',
  )
  // Agent labels must round-trip exactly. Two spaces can be part of a
  // legitimate bot name and are checked again before any model call.
  const display = format === 'label' ? plain.trim().replace(/\s+/gu, ' ') : plain.trim()
  requireInput(
    (note && !display) || /[^\s\p{Default_Ignorable_Code_Point}]/u.test(display),
    'Enter visible text for task details.',
  )
  const normalized = display.normalize('NFKC')
  requireInput(
    !credential(normalized) &&
      !/\b(?:https?|ftp):\/\/[^\s/?#]+@|[?&#](?:signature|sig|key|auth|access_token)=/iu.test(normalized),
    'Remove possible credentials before saving task details.',
  )
  return display
}

function validateBoardMember(member) {
  requireInput(identity(member?.workspace, 257) && identity(member?.id, 128), 'Check your board access.', 403)
  return { workspace: member.workspace, id: member.id, name: label(member.name, 60) }
}

export function validateBoardInput(input) {
  requireInput(input && typeof input === 'object' && !Array.isArray(input))
  const { action, taskId, revision, requestId } = input
  const shape = (...keys) =>
    requireInput(
      Object.hasOwn(input, 'action') && Object.keys(input).every((k) => k === 'action' || keys.includes(k)),
    )
  if (action === 'list') {
    shape('project')
    return { action, project: input.project === undefined ? undefined : label(input.project, 80) }
  }
  if (action === 'check' || action === 'claim') {
    if (action === 'check') shape('project', 'title')
    else {
      shape('project', 'title', 'requestId')
      requireInput(validId(requestId))
    }
    return { action, project: label(input.project, 80), title: label(input.title, 180) }
  }
  requireInput(validId(taskId))
  if (action === 'history') {
    shape('taskId')
    return { action, taskId }
  }
  requireInput(validId(requestId) && Number.isSafeInteger(revision) && revision > 0)
  if (action === 'dispatch') {
    shape('taskId', 'revision', 'requestId', 'agent')
    return { action, taskId, revision, agent: label(input.agent, 64, 'agent') }
  }
  if (action === 'finish') {
    shape('taskId', 'revision', 'requestId')
    return { action, taskId, revision }
  }
  shape('taskId', 'revision', 'requestId', 'stage', 'evidence')
  requireInput(action === 'update' && editable.has(input.stage), 'Choose a task stage.')
  const evidence = input.evidence === undefined ? undefined : label(input.evidence, 1000, 'note')
  requireInput(input.stage !== 'done' || evidence, 'Add evidence before marking this task done.')
  return { action, taskId, revision, stage: input.stage, evidence }
}

function transition(task, input) {
  const { stage } = task
  requireInput(
    task.revision === input.revision,
    'This task changed. Refresh the board and check its status.',
    409,
  )
  requireInput(stage !== 'released', 'Claim this released task first.', 409)
  if (input.action === 'dispatch') {
    requireInput(stage === 'active', 'Only an active task can be sent to an agent.', 409)
    return { stage: 'working', agent: input.agent, evidence: task.evidence }
  }
  if (input.action === 'finish') {
    requireInput(stage === 'working', 'This agent assignment is no longer current.', 409)
    return { stage: 'review', agent: task.agent, evidence: task.evidence }
  }
  requireInput(
    stage !== 'working' || input.stage === 'active' || input.stage === 'blocked',
    'Reset the agent assignment to active or blocked first.',
    409,
  )
  return {
    stage: input.stage,
    agent: input.stage === 'active' ? '' : task.agent,
    evidence: input.evidence ?? (stage === 'done' ? '' : task.evidence),
  }
}

function transaction(db, operation) {
  let began = false
  try {
    db.exec('BEGIN IMMEDIATE')
    began = true
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (began && db.isTransaction) db.exec('ROLLBACK')
    if (error.errcode === 5 || error.errcode === 6)
      requireInput(false, 'The board is busy. Retry the same request.', 503)
    throw error
  }
}

export function createWorkBoard(db) {
  // A second connection should wait briefly for a claim to commit so it can
  // report the actual winner. Preserve a timeout already set by the caller.
  if (!db.prepare('PRAGMA busy_timeout').get().timeout) db.exec('PRAGMA busy_timeout=2500')
  transaction(db, () =>
    db.exec(`
    CREATE TABLE IF NOT EXISTS work_tasks (
      workspace TEXT NOT NULL, id TEXT NOT NULL, project TEXT NOT NULL, title TEXT NOT NULL,
      projectKey TEXT NOT NULL, titleKey TEXT NOT NULL, createdAt INTEGER NOT NULL, latest INTEGER NOT NULL,
      PRIMARY KEY(workspace,id), UNIQUE(workspace,projectKey,titleKey)
    ) WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS work_recent ON work_tasks(workspace,latest DESC);
    CREATE INDEX IF NOT EXISTS work_project_recent ON work_tasks(workspace,projectKey,latest DESC);
    CREATE TABLE IF NOT EXISTS work_events (
      seq INTEGER PRIMARY KEY, workspace TEXT NOT NULL, taskId TEXT NOT NULL, revision INTEGER NOT NULL,
      ownerId TEXT NOT NULL, owner TEXT NOT NULL, stage TEXT NOT NULL, agent TEXT NOT NULL,
      evidence TEXT NOT NULL, updatedAt INTEGER NOT NULL,
      FOREIGN KEY(workspace,taskId) REFERENCES work_tasks(workspace,id), UNIQUE(workspace,taskId,revision)
    );
    CREATE TABLE IF NOT EXISTS work_receipts (
      workspace TEXT NOT NULL, memberId TEXT NOT NULL, requestId TEXT NOT NULL,
      fingerprint TEXT NOT NULL, seq INTEGER NOT NULL REFERENCES work_events, conflict INTEGER NOT NULL,
      PRIMARY KEY(workspace,memberId,requestId)
    ) WITHOUT ROWID;
  `),
  )
  const fields = `SELECT t.id,t.project,t.title,e.ownerId,e.owner,e.stage,e.agent,e.evidence,
    e.revision,t.createdAt,e.updatedAt`
  const join = ` FROM work_tasks t JOIN work_events e ON e.workspace=t.workspace AND e.taskId=t.id`
  const current = fields + join + ' AND e.seq=t.latest WHERE t.workspace=?'
  const exact = db.prepare(current + ' AND t.projectKey=? AND t.titleKey=?')
  const byId = db.prepare(current + ' AND t.id=?')
  const latest = db.prepare(current + ' ORDER BY t.latest DESC LIMIT ?')
  const project = db.prepare(current + ' AND t.projectKey=? ORDER BY t.latest DESC LIMIT ?')
  const history = db.prepare(
    fields + join + ' WHERE t.workspace=? AND t.id=? ORDER BY e.revision DESC LIMIT 50',
  )
  const create = db.prepare('INSERT INTO work_tasks VALUES(?,?,?,?,?,?,?,0)')
  const record = db.prepare('INSERT INTO work_events VALUES(NULL,?,?,?,?,?,?,?,?,?)')
  const advance = db.prepare('UPDATE work_tasks SET latest=? WHERE workspace=? AND id=?')
  const receipt = db.prepare(`INSERT INTO work_receipts
    SELECT workspace,?,?,?,latest,? FROM work_tasks WHERE workspace=? AND id=?`)
  const replay = db.prepare(
    fields +
      ',r.fingerprint,r.conflict' +
      join +
      ' JOIN work_receipts r ON r.workspace=e.workspace AND r.seq=e.seq WHERE r.workspace=? AND r.memberId=? AND r.requestId=?',
  )

  function perform({ workspace, id, name }, input, requestId) {
    const { action, taskId } = input
    if (action === 'list') {
      const tasks = input.project
        ? project.all(workspace, projectKey(input.project), limit + 1)
        : latest.all(workspace, limit + 1)
      return { tasks: tasks.slice(0, limit).map(plainRow), truncated: tasks.length > limit }
    }
    if (action === 'history') {
      const events = history.all(workspace, taskId)
      requireInput(events.length, 'Task unavailable.', 404)
      return { events: events.map(plainRow) }
    }
    const find = () => exact.get(workspace, projectKey(input.project), projectKey(input.title))
    if (action === 'check') return { task: plainRow(find()) }

    // Replay the exact accepted revision, including conflicts. A retry after a
    // lost response must never silently acquire a subsequently released task.
    const fingerprint = createHash('sha256').update(JSON.stringify(input)).digest('hex')
    const previous = replay.get(workspace, id, requestId)
    if (previous) {
      const { fingerprint: expected, conflict, ...task } = previous
      requireInput(expected === fingerprint, 'This request ID was used for another change.', 409)
      return { task, ...(conflict && { conflict: true }), replayed: true }
    }
    const claiming = action === 'claim'
    const prior = claiming ? find() : byId.get(workspace, taskId)
    if (claiming && prior && prior.stage !== 'released') {
      receipt.run(id, requestId, fingerprint, 1, workspace, prior.id)
      return { task: plainRow(prior), conflict: true }
    }
    if (!claiming) {
      requireInput(prior, 'Task unavailable.', 404)
      requireInput(prior.ownerId === id, 'Only the task owner can change it.', 403)
    }
    const next = claiming ? { stage: 'active', evidence: '', agent: '' } : transition(prior, input)
    const key = prior?.id ?? randomUUID()
    const now = Math.max(Date.now(), prior?.updatedAt ?? 0)
    if (!prior)
      create.run(
        workspace,
        key,
        input.project,
        input.title,
        projectKey(input.project),
        projectKey(input.title),
        now,
      )
    const event = record.run(
      workspace,
      key,
      (prior?.revision ?? 0) + 1,
      id,
      name,
      next.stage,
      next.agent,
      next.evidence,
      now,
    )
    advance.run(event.lastInsertRowid, workspace, key)
    receipt.run(id, requestId, fingerprint, 0, workspace, key)
    return { task: plainRow(byId.get(workspace, key)) }
  }
  function action(member, input) {
    const actor = validateBoardMember(member)
    const command = validateBoardInput(input)
    return transaction(db, () => perform(actor, command, input.requestId))
  }
  return { action }
}
