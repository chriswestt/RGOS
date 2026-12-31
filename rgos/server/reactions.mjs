// A reaction belongs to the transcript. It never modifies message text or
// enters the provider prompt, memory, notifications or the private task board.
const valid = (emoji) => typeof emoji === 'string' && emoji.length <= 40 && /^\p{RGI_Emoji}$/v.test(emoji)

export function createReactions(db, check) {
  db.exec(`CREATE TABLE IF NOT EXISTS message_reactions (
   messageId TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
   actor TEXT NOT NULL, emoji TEXT NOT NULL, PRIMARY KEY(messageId,actor,emoji))`)
  const existing = db.prepare('SELECT emoji FROM message_reactions WHERE messageId=? AND actor=?')
  const add = db.prepare('INSERT OR IGNORE INTO message_reactions(messageId,actor,emoji) VALUES(?,?,?)')
  const drop = db.prepare('DELETE FROM message_reactions WHERE messageId=? AND actor=? AND emoji=?')
  const message = db.prepare("SELECT threadId,runId FROM messages WHERE id=? AND status='done'")
  const owner = db.prepare(
    "SELECT id FROM messages WHERE runId=? AND threadId=? AND botId IS NULL AND status='done'",
  )
  function react(p) {
    check(
      Object.keys(p).every((k) => ['type', 'messageId', 'emoji', 'active'].includes(k)) &&
        typeof p.messageId === 'string' &&
        p.messageId.length <= 80 &&
        valid(p.emoji) &&
        typeof p.active === 'boolean',
      'Choose one emoji.',
    )
    const info = message.get(p.messageId)
    check(info, 'This message is unavailable.')
    if (p.active) {
      const selected = existing.all(p.messageId, '')
      check(
        selected.length < 20 || selected.some((row) => row.emoji === p.emoji),
        'Remove a reaction before adding another.',
      )
      add.run(p.messageId, '', p.emoji)
    } else drop.run(p.messageId, '', p.emoji)
    return { type: 'reaction', ...info }
  }
  function acknowledge(job, emoji) {
    if (!valid(emoji)) return
    // The worker, never the model, chooses the actor and the one eligible
    // message. A reaction is never a decision, approval or completion signal.
    const target = owner.get(job.runId, job.threadId)
    if (target) add.run(target.id, job.botId, emoji)
  }
  return { react, acknowledge }
}

export function readReactions(db, ids) {
  const selected = db.prepare(`SELECT * FROM message_reactions
   ${ids ? 'WHERE messageId IN (SELECT value FROM json_each(?))' : ''} ORDER BY rowid`)
  const grouped = new Map()
  for (const { messageId, actor, emoji } of selected.iterate(...(ids ? [JSON.stringify(ids)] : []))) {
    if (!grouped.has(messageId)) grouped.set(messageId, [])
    grouped.get(messageId).push(actor ? { botId: actor, emoji } : { emoji })
  }
  return grouped
}
