// Textarea offsets are UTF-16 code units over LF-normalized source text.
// Store only the boundaries. The source still goes through permissions and
// recall checks on each attempt, even after edits, restart or resumption.
export function passage(text, range) {
  if (!range) return text
  const normalized = text.replace(/\r\n?/g, '\n')
  const [start, end] = range
  const value = normalized.slice(start, end)
  if (end > normalized.length || !value.trim() || !value.isWellFormed()) invalid()
  return value
}
function invalid() {
  throw Object.assign(new Error('Select a passage of up to 4,000 characters from the original message.'), {
    expose: true,
    status: 400,
    statusCode: 400,
  })
}
export function createPassages(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS message_passages (
    messageId TEXT PRIMARY KEY REFERENCES messages ON DELETE CASCADE, startAt INTEGER NOT NULL, endAt INTEGER NOT NULL)`)
  // Keep the direct-only mode through restarts, pauses and provider retries.
  // The quoted text stays in its original message.
  db.exec(`CREATE TABLE IF NOT EXISTS page_edits (
    runId TEXT PRIMARY KEY REFERENCES runs ON DELETE CASCADE
  ) WITHOUT ROWID`)
  const beginEdit = db.prepare('INSERT INTO page_edits VALUES(?)')
  const edited = db.prepare('SELECT 1 FROM page_edits WHERE runId=?')
  const insert = db.prepare('INSERT INTO message_passages VALUES(?,?,?)')
  const lookup = db.prepare('SELECT startAt,endAt FROM message_passages WHERE messageId=?')
  const previous = db.prepare('SELECT id FROM messages WHERE runId=? AND botId IS NULL')
  function get(id) {
    const row = lookup.get(id)
    return row && [row.startAt, row.endAt]
  }
  return {
    get,
    markEdit: (id) => beginEdit.run(id),
    isEdit: (id) => !!edited.get(id),
    forRequest(p) {
      const range = p.quoteRange
      if (p.reviseRun != null) {
        // A revision always inherits exactly its predecessor's passage.
        if (range !== undefined) invalid()
        const owner = typeof p.reviseRun === 'string' && previous.get(p.reviseRun)
        return owner ? get(owner.id) : undefined
      }
      if (range === undefined) return
      if (
        !p.replyTo ||
        !Array.isArray(range) ||
        range.length !== 2 ||
        !range.every(Number.isSafeInteger) ||
        range[0] < 0 ||
        range[1] <= range[0] ||
        range[1] - range[0] > 4000
      )
        invalid()
      return range
    },
    add(id, range) {
      insert.run(id, ...range)
    },
  }
}
