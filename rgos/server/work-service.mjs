// One private board per RGOS data directory. Keep the original owner and
// workspace identifiers so existing task history and retry receipts still work.
import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { createWorkBoard } from './work-board.mjs'

const member = Object.freeze({ workspace: 'local:tasks', id: 'owner', name: 'You' })
const issue = (status, message) => Object.assign(Error(message), { status, expose: true })

export function createWorkService({ path } = {}) {
  const scope = randomUUID()
  let db, board
  try {
    db = new DatabaseSync(path)
    db.exec('PRAGMA foreign_keys=ON;PRAGMA journal_mode=WAL;PRAGMA busy_timeout=4000')
    board = createWorkBoard(db)
  } catch {
    if (db?.isOpen) db.close()
  }
  function status() {
    return board ? { mode: 'local', workspace: member.workspace, scope } : { mode: 'unavailable', scope }
  }
  async function action(data, signal) {
    if (!data || data.scope !== scope)
      throw issue(409, 'The board changed. Refresh Team tasks and check the current task.')
    if (!board) throw issue(503, 'Team tasks are unavailable. Check local storage and restart RGOS.')
    signal?.throwIfAborted()
    const { scope: _, ...input } = data
    return { member, ...board.action(member, input) }
  }
  function close() {
    board = undefined
    if (db?.isOpen) db.close()
  }
  function counts() {
    if (!board) return null
    return db.prepare('SELECT stage, COUNT(*) AS total FROM work_tasks t JOIN work_events e ON e.seq=t.latest WHERE t.workspace=? GROUP BY stage').all(member.workspace)
  }
  return { status, action, counts, close }
}
