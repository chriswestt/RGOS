import { closeSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

export const assignmentsSchema = `CREATE TABLE assignments (
  bot TEXT PRIMARY KEY, computer TEXT UNIQUE COLLATE NOCASE NOT NULL,
  source TEXT NOT NULL CHECK(source IN ('host','session')),
  paused INTEGER NOT NULL CHECK(paused IN (0,1)), task TEXT
) STRICT`

// A v1 archive never includes machine IDs or takeover state. The recovery
// helper creates a fresh, empty database locally, before publishing chat.
export function guardRestoredComputers(directory) {
  const path = join(directory, 'bot-computers.sqlite')
  closeSync(openSync(path, 'wx', 0o600))
  const db = new DatabaseSync(path)
  try {
    db.exec(`BEGIN;
      ${assignmentsSchema};
      CREATE TABLE restored_previews (computer TEXT PRIMARY KEY COLLATE NOCASE) STRICT;
      COMMIT`)
  } finally {
    db.close()
  }
}
