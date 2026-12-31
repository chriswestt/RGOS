import { randomUUID } from 'node:crypto'

// Owner application records. These tables are never added to a snapshot,
// prompt, transcript, search index or knowledge workspace. The caller must
// authenticate and check CSRF before invoking any operation, including reads.
const uuid = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i
const validId = (id) => typeof id === 'string' && uuid.test(id)
const metadata = 'id,revision,name,updatedAt,size'
function check(ok, message = 'Check the document request.', statusCode = 400) {
  if (!ok) throw Object.assign(Error(message), { expose: true, statusCode })
}
function exists(row) {
  check(row, 'Document unavailable in this chat.', 404)
}
function fields(p, ...names) {
  check(Object.keys(p).length === names.length + 2 && names.every((key) => Object.hasOwn(p, key)))
}

export function createDocuments(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS document_versions (
      id TEXT NOT NULL, threadId TEXT NOT NULL REFERENCES threads(id),
      revision INTEGER NOT NULL, requestId TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL, text TEXT NOT NULL, updatedAt INTEGER NOT NULL, size INTEGER NOT NULL,
      PRIMARY KEY (id, revision)
    );
    CREATE INDEX IF NOT EXISTS document_scope ON document_versions(threadId,id,revision DESC);
  `)
  const validThread = db.prepare('SELECT 1 FROM threads WHERE id=?')
  const versions = db.prepare(
    `SELECT ${metadata} FROM document_versions WHERE threadId=? AND id=? ORDER BY revision DESC`,
  )
  const latest = db.prepare(
    'SELECT revision FROM document_versions WHERE threadId=? AND id=? ORDER BY revision DESC LIMIT 1',
  )
  const read = db.prepare(
    `SELECT ${metadata},text FROM document_versions WHERE threadId=? AND id=? AND revision=?`,
  )
  const shelf = db.prepare(`SELECT ${metadata} FROM document_versions AS v WHERE threadId=? AND revision=(
      SELECT MAX(r.revision) FROM document_versions AS r WHERE r.threadId=v.threadId AND r.id=v.id
    ) ORDER BY updatedAt DESC,rowid DESC`)
  const usage = db.prepare(
    'SELECT COUNT(DISTINCT id) AS count, SUM(size) AS bytes FROM document_versions WHERE threadId=?',
  )
  const receipt = db.prepare(
    `SELECT ${metadata},(name=? AND text=?) AS matches FROM document_versions WHERE requestId=? AND threadId=?`,
  )
  const insert =
    db.prepare(`INSERT INTO document_versions (id,threadId,revision,requestId,name,text,updatedAt,size)
    VALUES(?,?,?,?,?,?,?,?) RETURNING ${metadata}`)

  function save(p) {
    fields(p, 'id', 'expected', 'requestId', 'name', 'text')
    const { threadId, id, expected, requestId, name, text } = p
    check(
      validId(requestId) &&
        (id === null ? expected === 0 : validId(id) && Number.isSafeInteger(expected) && expected > 0),
    )
    check(
      typeof name === 'string' &&
        name === name.trim() &&
        name.length > 0 &&
        name.length <= 80 &&
        name.isWellFormed() &&
        !/[\p{Cc}\p{Zl}\p{Zp}\u202a-\u202e\u2066-\u2069]/u.test(name),
      'Use a single-line document name of up to 80 characters.',
    )
    check(
      typeof text === 'string' &&
        !!text.trim() &&
        text.length <= 64000 &&
        text.isWellFormed() &&
        !text.includes('\0'),
      'Enter document text up to 64,000 characters.',
    )
    db.exec('BEGIN IMMEDIATE')
    try {
      // A transport retry after commit must return the original version,
      // even when a second browser saved another version in the meantime.
      const prior = receipt.get(name, text, requestId, threadId)
      let document
      if (prior) {
        const { matches, ...saved } = prior
        check(
          matches && saved.revision === expected + 1 && (id === null || saved.id === id),
          'This request has already been used.',
          409,
        )
        document = saved
      } else {
        if (id !== null) {
          const current = latest.get(threadId, id)
          exists(current)
          check(
            expected === current.revision,
            'Another version was saved. Save a copy or reopen the latest version.',
            409,
          )
          check(expected < 100, 'This document has 100 versions. Save a new copy to continue.')
        }
        const { count, bytes } = usage.get(threadId)
        const size = Buffer.byteLength(text)
        check(id !== null || count < 200, 'This chat has 200 documents. Download a copy instead.')
        check(
          (bytes ?? 0) + size <= 32 * 1024 * 1024,
          'This chat has reached its 32 MB document limit. Download a copy instead.',
        )
        document = insert.get(
          id ?? randomUUID(),
          threadId,
          expected + 1,
          requestId,
          name,
          text,
          Date.now(),
          size,
        )
      }
      db.exec('COMMIT')
      return { document }
    } catch (e) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw e
    }
  }
  function action(p) {
    check(
      p &&
        typeof p === 'object' &&
        !Array.isArray(p) &&
        typeof p.threadId === 'string' &&
        p.threadId.length <= 128 &&
        !p.threadId.includes('\0'),
    )
    exists(validThread.get(p.threadId))
    if (p.action === 'save') return save(p)
    if (p.action === 'list') {
      fields(p)
      return { documents: shelf.all(p.threadId) }
    }
    check(validId(p.id))
    if (p.action === 'history') {
      fields(p, 'id')
      const history = versions.all(p.threadId, p.id)
      exists(history.length)
      return { history }
    }
    check(p.action === 'read')
    fields(p, 'id', ...(p.revision === undefined ? [] : ['revision']))
    const current = latest.get(p.threadId, p.id)
    exists(current)
    const revision = p.revision === undefined ? current.revision : p.revision
    check(Number.isSafeInteger(revision) && revision > 0)
    const document = read.get(p.threadId, p.id, revision)
    exists(document)
    return { document, currentRevision: current.revision }
  }
  return { action }
}
