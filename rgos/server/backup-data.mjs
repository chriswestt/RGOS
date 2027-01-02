// Back up only the two private data stores. Starting a runtime here would
// schedule work, sweep uploads and modify the live worker's recovery state.
import {
  chmodSync,
  closeSync,
  constants,
  copyFileSync,
  lstatSync,
  openSync,
  readSync,
  readdirSync,
} from 'node:fs'
import { join } from 'node:path'
import { backup, DatabaseSync } from 'node:sqlite'
import { BIG_FILE, FILE_MAX } from './attachment-size.mjs'
import { DELETED_TYPE } from './attachments.mjs'
import { createPermissions } from './permissions.mjs'

const names = ['chat.sqlite', 'tasks.sqlite']
const identifier = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/
const changed = 'RGOS data changed during the backup. Wait for current work to finish and try again.'
const invalid = 'The backup requires complete, supported RGOS chat and task databases.'
const fileError = 'A database is missing, linked or incomplete. Check the private data folder and try again.'
const check = (ok, message = invalid) => {
  if (!ok) throw Object.assign(Error(message), { expose: true })
}

// Fail closed on new persisted state until its portability has been reviewed.
// Column order can differ on workers upgraded from an older release.
const chat = {
  app_requests: 'messageId slug',
  attachments: 'id name type size createdAt messageId position',
  board_runs: 'runId approval dispatchId finishId started sync',
  bot_appearance: 'botId version color shape icon image',
  bot_reporting: 'botId managerId',
  bot_robot_parts: 'botId parts',
  bot_roles: 'botId title',
  bots: 'id name instructions models',
  call_receipts: 'id threadId kind label target account remoteId state updatedAt',
  chat_questions: 'messageId items answeredBy',
  comparison_sources: 'runId sourceId',
  computer_requests: 'messageId operation',
  context_receipts: 'messageId sources',
  document_versions: 'id threadId revision requestId name text updatedAt size',
  gmail_drafts: 'messageId id status updatedAt',
  group_alerts: 'threadId settings',
  group_appearance: 'threadId icon shape color',
  group_notice_targets: 'runId targets',
  import_dependencies: 'runId sourceId',
  import_permissions: 'runId botId allowed',
  job_permissions: 'jobId botId allowed',
  jobs: 'id runId parent messageId task requested depth state review',
  message_context: 'messageId sourceId',
  message_passages: 'messageId startAt endAt',
  message_reactions: 'messageId actor emoji',
  message_routes: 'messageId route',
  messages: 'id threadId runId botId text provider status createdAt',
  oe_receipts: 'threadId workspace uri messageId',
  oe_routes: 'messageId destination',
  owner_skills: 'id name nameKey description body revision archived',
  page_edits: 'runId',
  profile_revisions: 'botId revision',
  provider_allowances: 'provider since held',
  question_turns: 'runId messageId remind',
  recall_exclusions: 'runId',
  routine_claims: 'signature routineId requestId',
  routine_dates: 'routineId date',
  routine_history: 'routineId day at requestId revision reason',
  routines: 'id threadId title prompt frequency time weekday timezone paused nextAt allowed revision',
  run_comparisons: 'runId plan',
  run_edits: 'runId previous root',
  run_image_batches: 'runId provider frames',
  run_images: 'runId messageId attachmentId digest',
  runs: 'id threadId requestId target model status createdAt',
  sequences: 'jobId checkpoint',
  shared_bot_roles: 'botId title',
  specialist_reviews: 'runId groupId participants',
  studio_overlays: 'id',
  task_attempts: 'seq jobId messageId phase step requested provider outcome started ended',
  threads: 'id title isGroup members updatedAt',
}
// Archives predating incoming events have neither of these tables.
const hookTables = {
  webhook_rules: 'routineId event digest removed',
  webhook_runs: 'requestId event instructionsLength',
}
// Older snapshots predate custom initials and unconfirmed avatar previews.
const avatarTables = {
  bot_initials: 'botId letters',
  avatar_reviews: 'messageId plan',
  owner_profile: 'id name version image',
}
// Backups made before bots had tools have none of these.
const agentTables = {
  agent_actions: 'messageId seq tool kind summary ok',
  agent_update_times: 'messageId seq sentAt',
  agent_approvals: 'messageId summary details keys exec status result',
  agent_grants: 'requestId botId keys summary',
  agent_settings: 'name value',
  steers: 'messageId runId jobId placeholderId replyId state',
  attachment_transcripts: 'attachmentId text language duration failure at',
  run_model_options: 'runId options',
}
const tasks = {
  work_tasks: 'workspace id project title projectKey titleKey createdAt latest',
  work_events: 'seq workspace taskId revision ownerId owner stage agent evidence updatedAt',
  work_receipts: 'workspace memberId requestId fingerprint seq conflict',
}
// Which files a snapshot's rows have no bytes for in the archive: big ones are
// left out, and ones already deleted are gone. Only archives with such a file
// have this table, and a restore drops it.
const absentTable = 'id size big'
const localOnly = new Set([
  'device_drafts',
  'team_deliveries',
  'team_sync_preferences',
  'team_auto',
  'team_requests',
])

function schema(db, expected, beforeCleanup = false) {
  const tables = new Set()
  const columns = db.prepare('SELECT name,pk,hidden FROM pragma_table_xinfo(?)')
  for (const { type, name, sql } of db
    .prepare("SELECT type,name,sql FROM sqlite_schema WHERE type <> 'index'")
    .all()) {
    check(type === 'table' && /^CREATE TABLE\s/i.test(sql))
    tables.add(name)
    if (beforeCleanup && expected === chat && localOnly.has(name)) continue
    // Progress of unfinished big uploads. It is never read and always dropped,
    // so its columns do not matter.
    if (expected === chat && name === 'uploads') continue
    // Retired cross-installation chats remain excluded using only their IDs.
    const marker = expected === chat && name === 'team_requests'
    const hook = expected === chat && Object.hasOwn(hookTables, name)
    const removal = expected === chat && name === 'bot_removals'
    const social = expected === chat && name === 'postiz_plans'
    const avatar = expected === chat && Object.hasOwn(avatarTables, name)
    const agent = expected === chat && Object.hasOwn(agentTables, name)
    const absent = expected === chat && !beforeCleanup && name === 'backup_absent'
    check(marker || hook || removal || social || avatar || agent || absent || Object.hasOwn(expected, name))
    const wanted = (marker ? 'runId' : removal ? 'messageId targetId name applied' : social ? 'messageId items status results' : hook ? hookTables[name] : avatar ? avatarTables[name] : agent ? agentTables[name] : absent ? absentTable : expected[name]).split(' ')
    const actual = columns.all(name)
    check(actual.length === wanted.length && actual.every((c) => !c.hidden && wanted.includes(c.name)))
    check(actual.some((c) => c.pk === 1 && c.name === wanted[0]))
  }
  check(Object.keys(expected).every((key) => tables.has(key)))
  if (expected === chat) {
    check(tables.has('webhook_rules') === tables.has('webhook_runs'))
    if (!tables.has('webhook_rules')) {
      check(!db.prepare("SELECT 1 FROM routines WHERE frequency='webhook'").get())
      check(!db.prepare("SELECT 1 FROM routine_history WHERE day LIKE 'event:%'").get())
    } else {
      check(
        !db
          .prepare(
            `SELECT 1 FROM routines r LEFT JOIN webhook_rules w ON w.routineId=r.id
          WHERE (r.frequency='webhook')<>(w.routineId IS NOT NULL) OR (w.routineId IS NOT NULL AND r.nextAt IS NOT NULL)`,
          )
          .get(),
      )
      check(
        !db
          .prepare(
            `SELECT 1 FROM routine_history h LEFT JOIN webhook_runs w ON w.requestId=h.requestId
         WHERE (h.day LIKE 'event:%')<>(w.requestId IS NOT NULL)`,
          )
          .get(),
      )
      if (!beforeCleanup) check(!db.prepare('SELECT 1 FROM webhook_rules WHERE digest IS NOT NULL').get())
    }
  }
  return tables
}

function integrity(db) {
  check(db.prepare('PRAGMA integrity_check(1)').get().integrity_check === 'ok')
  check(!db.prepare('PRAGMA foreign_key_check').get())
}

function open(path, readOnly) {
  const db = new DatabaseSync(path, { readOnly })
  try {
    db.exec(
      'PRAGMA trusted_schema=OFF; PRAGMA foreign_keys=ON; PRAGMA temp_store=MEMORY; PRAGMA busy_timeout=2500',
    )
    if (readOnly) db.exec('PRAGMA query_only=ON')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function stat(path) {
  const info = lstatSync(path, { bigint: true, throwIfNoEntry: false })
  if (!info) return
  check(info.isFile() && info.nlink === 1n && info.uid === BigInt(process.getuid()), fileError)
  return info
}
const stamp = (s) => s && [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join('/')
function inspect(path) {
  const main = stat(path),
    wal = stat(path + '-wal'),
    shm = stat(path + '-shm')
  check(main?.size >= 512n && !!wal === !!shm && !stat(path + '-journal'), fileError)
  return { path, main: stamp(main), wal: stamp(wal), shm: shm && [shm.dev, shm.ino].join('/') }
}

function standalone(path) {
  check(!inspect(path).wal)
  // Do not let even a read-only open create WAL sidecars when verifying.
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const header = Buffer.alloc(20)
    check(
      readSync(fd, header, 0, 20, 0) === 20 &&
        header.toString('latin1', 0, 16) === 'SQLite format 3\0' &&
        header[18] === 1 &&
        header[19] === 1,
    )
  } finally {
    closeSync(fd)
  }
}

async function capture(sourceDir, scratchDir) {
  const sources = names.map((name) => inspect(join(sourceDir, name)))
  const version = (db) => db.prepare('PRAGMA data_version').get().data_version
  try {
    for (const source of sources) {
      if (!source.wal) continue
      source.db = open(source.path, true)
      // Pin each source while SQLite copies its pages. Otherwise a busy
      // worker could keep restarting a multi-step backup indefinitely.
      source.db.exec('BEGIN; SELECT 1 FROM sqlite_schema LIMIT 1')
      source.version = version(source.db)
    }
    for (const [i, source] of sources.entries()) {
      const dest = join(scratchDir, names[i])
      if (source.db) {
        closeSync(openSync(dest, 'wx', 0o600))
        await backup(source.db, dest)
      } else {
        // A clean, closed WAL database has no sidecars. Opening it directly
        // can create -shm/-wal even in read-only mode. Copy it unopened.
        copyFileSync(source.path, dest, constants.COPYFILE_EXCL)
        chmodSync(dest, 0o600)
      }
    }
    // Both intervals cover both copies, including the gap between them.
    for (const s of sources) {
      if (s.db) {
        s.db.exec('COMMIT')
        check(s.version === version(s.db), changed)
      }
      const now = inspect(s.path)
      check(now.main === s.main && now.wal === s.wal && now.shm === s.shm, changed)
    }
  } finally {
    for (const s of sources) s.db?.close()
  }
}

function cleanChat(db, tables) {
  if (tables.has('webhook_rules')) db.exec('UPDATE webhook_rules SET digest=NULL')
  check(
    !db.prepare('SELECT 1 FROM studio_overlays JOIN attachments USING(id) WHERE messageId IS NOT NULL').get(),
  )
  // Before the unclaimed rows go: an unfinished upload may point at one.
  db.exec(`DROP TABLE IF EXISTS uploads;
      DROP TABLE IF EXISTS device_drafts;
      DROP TABLE IF EXISTS team_deliveries;
      DROP TABLE IF EXISTS team_sync_preferences;
      DELETE FROM studio_overlays;
      DELETE FROM attachments WHERE messageId IS NULL;`)
  if (tables.has('team_auto') || tables.has('team_requests')) {
    // Compute the same exclusions as the live worker before stripping old
    // workspace routes, imported source references and delivery metadata.
    createPermissions(db)
    db.exec(`DROP TABLE IF EXISTS team_auto;
      DROP TABLE IF EXISTS team_requests;
      CREATE TABLE team_requests(runId TEXT PRIMARY KEY) WITHOUT ROWID;
      INSERT INTO team_requests SELECT runId FROM temp.retired_runs;`)
  }
}

function clean(path, expected) {
  const db = open(path, false)
  try {
    const tables = schema(db, expected, true)
    integrity(db)
    check(db.prepare('PRAGMA journal_mode=DELETE').get().journal_mode === 'delete')
    db.exec('PRAGMA secure_delete=ON; BEGIN IMMEDIATE')
    if (expected === chat) cleanChat(db, tables)
    else
      db.exec(`DELETE FROM work_receipts WHERE workspace IS NOT 'local:tasks';
      DELETE FROM work_events WHERE workspace IS NOT 'local:tasks';
      DELETE FROM work_tasks WHERE workspace IS NOT 'local:tasks';`)
    // Rebuild both files so deleted pages and old draft keys are not exported.
    db.exec('COMMIT; VACUUM')
  } finally {
    db.close()
  }
}

function holdWork(db) {
  db.exec(`BEGIN IMMEDIATE;
    DROP TABLE IF EXISTS uploads;
    UPDATE routines SET paused=1,nextAt=NULL,revision=revision+1 WHERE paused<>1 OR nextAt IS NOT NULL;
    UPDATE routine_history SET reason='missed' WHERE reason IS NULL
      AND NOT EXISTS (SELECT 1 FROM runs WHERE runs.requestId=routine_history.requestId);
    UPDATE board_runs SET sync='check' WHERE sync='pending';
    UPDATE messages SET status='error', text='Interrupted before it could answer.'
      WHERE status='working' AND id IN (SELECT h.messageId FROM jobs h JOIN jobs p ON p.id=h.parent
        WHERE h.state IN ('queued','active') AND p.state='active');
    UPDATE jobs SET state='done' WHERE state IN ('queued','active')
      AND parent IN (SELECT id FROM jobs WHERE state='active');
    UPDATE messages SET status='paused',text='Interrupted. Resume to continue.' WHERE status='working';
    UPDATE jobs SET state='paused' WHERE state IN ('queued','active');
    UPDATE runs SET status='paused' WHERE status='working';
    UPDATE task_attempts SET outcome='interrupted' WHERE outcome='active';
    UPDATE gmail_drafts SET status='unknown' WHERE status='saving';
    UPDATE call_receipts SET state='unknown' WHERE state IN ('starting','stopping');
    COMMIT;`)
  // Backups made before Postiz support have no such table.
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='postiz_plans'").get())
    db.exec(`UPDATE postiz_plans SET status='unknown' WHERE status='running';
      UPDATE postiz_plans SET status='dismissed' WHERE status='ready'`)
  // A file the archive did not carry shows as not available, the same way as
  // one he deleted, and takes no room.
  if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='backup_absent'").get())
    db.exec(`BEGIN IMMEDIATE;
      UPDATE attachments SET type='${DELETED_TYPE}' WHERE id IN (SELECT id FROM backup_absent);
      DROP TABLE backup_absent;
      COMMIT;`)
  // A restored copy never runs an approval a second time, and no approval
  // given before the backup still opens a key.
  const has = (name) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?").get(name)
  if (has('agent_approvals'))
    db.exec(`UPDATE agent_approvals SET status='unknown' WHERE status='running';
      UPDATE agent_approvals SET status='dismissed' WHERE status='ready'`)
  if (has('agent_grants')) db.exec('DELETE FROM agent_grants')
}

function inventory(db, board) {
  check(!db.prepare('SELECT 1 FROM studio_overlays').get())
  check(
    !db
      .prepare(
        `SELECT 1 FROM attachments a LEFT JOIN messages m ON m.id=a.messageId
    WHERE m.id IS NULL OR typeof(a.position)<>'integer' OR a.position NOT BETWEEN 0 AND 99`,
      )
      .get(),
  )
  const absent = new Map(
    db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='backup_absent'").get()
      ? db.prepare('SELECT id,size,big FROM backup_absent').all().map((row) => [row.id, row])
      : [],
  )
  const attachments = []
  let gone = 0,
    leftOut = 0,
    leftOutBytes = 0
  for (const { id, size } of db.prepare('SELECT id,size FROM attachments ORDER BY id').all()) {
    check(typeof id === 'string' && identifier.test(id))
    const out = absent.get(id)
    // A deleted file's row may have lost its size.
    if (out?.big === 0) {
      check(out.size === (size ?? 0))
      gone++
    } else {
      check(Number.isSafeInteger(size) && size > 0 && size <= FILE_MAX)
      if (out) {
        check(out.big === 1 && out.size === size)
        leftOut++
        leftOutBytes += size
      } else attachments.push({ id, size })
    }
    absent.delete(id)
  }
  check(!absent.size)
  check(
    !board
      .prepare(
        `SELECT 1 FROM work_tasks t LEFT JOIN work_events e
     ON e.seq=t.latest AND e.taskId=t.id AND e.workspace=t.workspace
     WHERE e.seq IS NULL OR t.workspace IS NOT 'local:tasks'
     UNION ALL SELECT 1 FROM work_receipts WHERE workspace IS NOT 'local:tasks'
     UNION ALL SELECT 1 FROM work_events WHERE workspace IS NOT 'local:tasks'`,
      )
      .get(),
  )
  const count = (store, table) => store.prepare('SELECT count(*) AS n FROM ' + table).get().n
  return {
    attachments,
    stats: {
      bots: count(db, 'bots'),
      messages: count(db, 'messages'),
      attachments: attachments.length + leftOut,
      ...(leftOut && { leftOut, leftOutBytes }),
      tasks: count(board, 'work_tasks'),
      routines:
        count(db, 'routines') -
        (db.prepare("SELECT 1 FROM sqlite_schema WHERE name='webhook_rules'").get()
          ? db.prepare('SELECT COUNT(*) n FROM webhook_rules WHERE removed=1').get().n
          : 0),
      notes: count(db, 'import_permissions'),
    },
  }
}

// He may delete a file while this runs. The live row says so even when the
// copy was taken before. With no worker running, nothing can have changed.
function deletedSince(source, ids) {
  const path = join(source, names[0])
  if (!ids.length || !lstatSync(path + '-wal', { throwIfNoEntry: false })) return new Set()
  const db = open(path, true)
  try {
    const row = db.prepare('SELECT type FROM attachments WHERE id=?')
    return new Set(ids.filter((id) => row.get(id)?.type === DELETED_TYPE))
  } finally {
    db.close()
  }
}

// Note the files the archive will not carry, so a check of the archive can
// still tell a file left out on purpose from one that got lost. Only a file he
// deleted or a big one may be absent. Anything else is damage he must hear of.
function leaveOut(path, source, big) {
  const db = open(path, false)
  try {
    const root = join(source, 'attachments')
    const absent = []
    const missing = []
    for (const { id, size, type } of db.prepare('SELECT id,size,type FROM attachments').all()) {
      if (!identifier.test(id)) continue // The inventory refuses it.
      if (type === DELETED_TYPE) absent.push([id, size ?? 0, 0])
      else if (size > big) absent.push([id, size, 1])
      else if (!lstatSync(join(root, id), { throwIfNoEntry: false })) missing.push([id, size ?? 0, 0])
    }
    const deleted = deletedSince(
      source,
      missing.map(([id]) => id),
    )
    const lost = missing.length - deleted.size
    if (lost)
      throw Object.assign(
        Error(
          `${lost} attached ${lost === 1 ? 'file is' : 'files are'} missing from the data folder, so no backup was made. Put ${lost === 1 ? 'it' : 'them'} back from an earlier backup, or delete ${lost === 1 ? 'it' : 'them'} in the chat.`,
        ),
        { expose: true, missing: lost },
      )
    absent.push(...missing)
    if (!absent.length) return
    db.exec('BEGIN IMMEDIATE; CREATE TABLE backup_absent(id TEXT PRIMARY KEY, size INTEGER, big INTEGER)')
    const add = db.prepare('INSERT INTO backup_absent VALUES (?,?,?)')
    for (const row of absent) add.run(...row)
    db.exec('COMMIT')
  } finally {
    db.close()
  }
}

export function verifyData(scratchDir, { restore = false } = {}) {
  check(
    typeof restore === 'boolean' &&
      lstatSync(scratchDir).isDirectory() &&
      readdirSync(scratchDir, { withFileTypes: true }).every(
        (entry) => names.includes(entry.name) || (entry.name === 'attachments' && entry.isDirectory()),
      ),
  )
  const [chatPath, taskPath] = names.map((name) => join(scratchDir, name))
  standalone(chatPath)
  standalone(taskPath)
  let db, board
  try {
    db = open(chatPath, !restore)
    board = open(taskPath, true)
    schema(db, chat)
    schema(board, tasks)
    integrity(db)
    integrity(board)
    const result = inventory(db, board)
    if (restore) {
      holdWork(db)
      integrity(db)
    }
    return result
  } finally {
    db?.close()
    board?.close()
  }
}

export async function snapshotData(sourceDir, scratchDir, { big = BIG_FILE, captured } = {}) {
  check(
    lstatSync(sourceDir).isDirectory() &&
      lstatSync(scratchDir).isDirectory() &&
      !readdirSync(scratchDir).length,
    fileError,
  )
  await capture(sourceDir, scratchDir)
  await captured?.() // For tests: something happens while the backup runs.
  clean(join(scratchDir, names[0]), chat)
  clean(join(scratchDir, names[1]), tasks)
  leaveOut(join(scratchDir, names[0]), sourceDir, big)
  return verifyData(scratchDir)
}
