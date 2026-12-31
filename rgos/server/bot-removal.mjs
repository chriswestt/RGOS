// Chat reviews and direct UI confirmations both bind the name to the original ID.
export function createBotRemoval(db, message, requireInput) {
  db.exec(`CREATE TABLE IF NOT EXISTS bot_removals (
    messageId TEXT PRIMARY KEY REFERENCES messages ON DELETE CASCADE,
    targetId TEXT NOT NULL REFERENCES bots, name TEXT NOT NULL, applied INTEGER NOT NULL DEFAULT 0);
    CREATE UNIQUE INDEX IF NOT EXISTS removed_bot ON bot_removals(targetId) WHERE applied=1`)
  function propose(input, thread, runId, recipients, roster) {
    // Strip an optional leading mention of the bot addressed in this chat.
    const command = input.trim()
    const speaker = roster
      .filter((bot) => recipients.includes(bot.id))
      .sort((a, b) => b.name.length - a.name.length)
      .find(
        (bot) =>
          command.toLowerCase().startsWith('@' + bot.name.toLowerCase()) &&
          /^[,:]?\s/.test(command.slice(bot.name.length + 1)),
      )
    const request = speaker ? command.slice(speaker.name.length + 1).replace(/^[,:]?\s+/, '') : command
    const match = /^(?:(?:can|could|would) you\s+)?(?:please\s+)?(?:delete|remove)\s+(.+?)[?!.]?$/iu.exec(
      request,
    )
    if (!match) return false
    const subject = match[1].trim().toLowerCase()
    const matches = roster.filter(({ name }) => {
      const n = name.toLowerCase()
      return [n, '@' + n, n + ' bot', 'the ' + n + ' bot', 'bot ' + n, 'the bot ' + n].includes(subject)
    })
    if (!matches.length) return false
    const [target] = matches
    const author =
      recipients.find((id) => id !== target.id) ??
      (thread.group ? thread.botIds.find((id) => id !== target.id) : undefined) ??
      recipients[0]
    if (matches.length !== 1 || author === target.id) {
      message(
        thread.id,
        runId,
        recipients[0],
        matches.length !== 1
          ? 'That name matches multiple bots. Use @ followed by the exact bot name.'
          : 'Ask another bot to delete me.',
      )
      return true
    }
    const id = message(
      thread.id,
      runId,
      author,
      'Delete ' +
        target.name +
        ' from your roster and groups? Its direct chat will leave the chat list and its routines will stop. Earlier group messages will stay.',
    )
    db.prepare('INSERT INTO bot_removals(messageId,targetId,name) VALUES(?,?,?)').run(
      id,
      target.id,
      target.name,
    )
    return true
  }
  function confirm(p) {
    requireInput(
      p.confirmed === true && typeof p.messageId === 'string',
      'Review the bot before deleting it.',
    )
    const row = db
      .prepare(
        `SELECT d.*,m.threadId,m.runId,m.botId FROM bot_removals d
      JOIN messages m ON m.id=d.messageId WHERE d.messageId=?`,
      )
      .get(p.messageId)
    requireInput(row && row.targetId === p.botId && row.name === p.name, 'Review the named bot again.')
    const event = { type: 'botRemoved', botId: row.targetId, threadId: row.threadId, runId: row.runId }
    if (row.applied) return { ...event, type: 'duplicate' }
    const target = db.prepare('SELECT name FROM bots WHERE id=?').get(row.targetId)
    const source = db.prepare('SELECT members FROM threads WHERE id=?').get(row.threadId)
    requireInput(
      target?.name === row.name && JSON.parse(source.members).includes(row.botId),
      'The roster changed. Ask again using the current bot name.',
    )
    retire(row.targetId)
    db.prepare('UPDATE bot_removals SET applied=1 WHERE messageId=?').run(p.messageId)
    db.prepare('UPDATE messages SET text=? WHERE id=?').run(
      'Deleted ' + row.name + ' from the roster.',
      p.messageId,
    )
    return event
  }
  function deleteBot({ botId, name, confirmed }) {
    requireInput(
      confirmed === true && typeof botId === 'string' && typeof name === 'string' && name.length > 0,
      'Review the bot before deleting it.',
    )
    const target = db.prepare('SELECT name FROM bots WHERE id=?').get(botId)
    requireInput(target?.name === name, 'The roster changed. Review the bot again.')
    retire(botId)
    // SQLite allows a null TEXT key on this rowid table. A sidebar deletion
    // has no chat card. The unique removed_bot index still identifies its author.
    db.prepare('INSERT INTO bot_removals(messageId,targetId,name,applied) VALUES(NULL,?,?,1)').run(botId, name)
    return { type: 'botRemoved', botId }
  }
  function retire(botId) {
    const affected = db
      .prepare('SELECT id,members,isGroup FROM threads WHERE ? IN (SELECT value FROM json_each(members))')
      .all(botId)
    const threads = JSON.stringify(affected.map((t) => t.id))
    requireInput(
      !db
        .prepare(
          `SELECT 1 FROM runs r WHERE r.status IN ('working','paused') AND
      (r.threadId IN (SELECT value FROM json_each(?)) OR EXISTS
       (SELECT 1 FROM messages m WHERE m.runId=r.id AND m.threadId IN (SELECT value FROM json_each(?)))) LIMIT 1`,
        )
        .get(threads, threads),
      'Finish or stop active and paused tasks in this bot’s chats, then confirm again.',
    )
    for (const t of affected) {
      const ids = JSON.parse(t.members).filter((id) => id !== botId)
      db.prepare('UPDATE threads SET members=? WHERE id=?').run(JSON.stringify(ids), t.id)
      if (!t.isGroup) {
        db.prepare('UPDATE routines SET paused=1,nextAt=NULL,revision=revision+1 WHERE threadId=?').run(t.id)
        db.prepare(
          'UPDATE webhook_rules SET digest=NULL,removed=1 WHERE routineId IN (SELECT id FROM routines WHERE threadId=?)',
        ).run(t.id)
      }
    }
    // Keep foreign keys from historical messages intact, release the name
    // for reuse, and revoke all model routes for the deleted identity.
    db.prepare("UPDATE bots SET name=NULL,models='[]',instructions='' WHERE id=?").run(botId)
    db.prepare('DELETE FROM bot_reporting WHERE botId=? OR managerId=?').run(botId, botId)
  }
  return { propose, confirm, deleteBot }
}
