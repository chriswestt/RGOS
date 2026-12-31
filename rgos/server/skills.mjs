// Owner configuration only. Saving a playbook does not publish a catalog
// to bots. The owner can copy text into a draft and review it before Send.
import { randomUUID } from 'node:crypto'
import { credential } from './memory.mjs'

const maximum = 100
const bytes = 256 * 1024
const validText = (value, limit) =>
  typeof value === 'string' &&
  value.length <= limit &&
  value.isWellFormed() &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/u.test(value)
const keyOf = (value) =>
  value
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .trim()
    .replace(/\s+/gu, ' ')
    .toLowerCase()

function sensitive(value) {
  const plain = value.normalize('NFKC').replace(/\p{Cf}/gu, '')
  return (
    credential(plain) ||
    /\b(?:xox[baprs]-[\w-]{10,}|(?:AKIA|ASIA)[A-Z0-9]{16}|AIza[\w-]{35}|eyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,})\b/u.test(
      plain,
    ) ||
    /\b[a-z][\w+.-]*:\/\/[^\s/:@]+:[^\s/@]+@/iu.test(plain)
  )
}

// The runtime serializes owner writes in its existing BEGIN IMMEDIATE.
// Both archived and active entries count toward the same storage budget.
export function createSkills(db, check) {
  db.exec(`CREATE TABLE IF NOT EXISTS owner_skills (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL, nameKey TEXT NOT NULL UNIQUE,
    description TEXT NOT NULL, body TEXT NOT NULL,
    revision INTEGER NOT NULL CHECK(revision>0),
    archived INTEGER NOT NULL CHECK(archived IN (0,1))
  ) WITHOUT ROWID`)
  const rows = db.prepare(`SELECT id,name,description,body,revision,archived
    FROM owner_skills ORDER BY archived,nameKey`)
  const populated = db.prepare('SELECT 1 FROM owner_skills LIMIT 1')
  const current = db.prepare('SELECT revision FROM owner_skills WHERE id=?')
  const taken = db.prepare('SELECT 1 FROM owner_skills WHERE nameKey=? AND id<>?')
  const usage = db.prepare(`SELECT count(*) AS count,coalesce(sum(
    length(CAST(name AS BLOB))+length(CAST(description AS BLOB))+length(CAST(body AS BLOB))
  ),0) AS used FROM owner_skills WHERE id<>?`)
  const add = db.prepare('INSERT INTO owner_skills VALUES(?,?,?,?,?,1,0)')
  const edit = db.prepare(`UPDATE owner_skills SET name=?,nameKey=?,description=?,body=?,revision=revision+1
    WHERE id=? AND revision=?`)
  const archive = db.prepare(
    'UPDATE owner_skills SET archived=?,revision=revision+1 WHERE id=? AND revision=?',
  )

  function apply(input) {
    const hiding = input.type === 'archiveSkill'
    const existing = hiding || Object.hasOwn(input, 'id') || Object.hasOwn(input, 'revision')
    const fields = hiding ? ['type', 'archived'] : ['type', 'name', 'description', 'body']
    if (existing) fields.push('id', 'revision')
    check(
      Object.keys(input).length === fields.length && fields.every((key) => Object.hasOwn(input, key)),
      'Check the skill fields and try again.',
    )
    const id = existing ? input.id : randomUUID()
    const revision = existing ? input.revision : 0
    if (existing)
      check(
        typeof id === 'string' &&
          id.length === 36 &&
          Number.isSafeInteger(revision) &&
          current.get(id)?.revision === revision,
        'This skill changed or is unavailable. Reopen the library and review the latest version.',
      )
    if (hiding) {
      check(typeof input.archived === 'boolean', 'Choose whether to archive or restore this skill.')
      archive.run(Number(input.archived), id, revision)
    } else {
      check(
        validText(input.name, 80) && !/[\r\n\t]/u.test(input.name) && keyOf(input.name),
        'Enter a skill name up to 80 characters.',
      )
      check(validText(input.description, 280), 'Keep the description within 280 characters.')
      check(
        validText(input.body, 12000) && /[^\s\p{Cf}]/u.test(input.body),
        'Enter instructions up to 12,000 characters.',
      )
      const name = input.name.trim()
      const key = keyOf(name)
      const description = input.description.trim()
      // Preserve Markdown indentation and final line breaks.
      const { body } = input
      check(
        ![name, description, body].some(sensitive),
        'Remove passwords, access keys and credentials from the skill.',
      )
      check(!taken.get(key, id), 'A skill already uses that name. Check the library and archived skills.')
      const { count, used } = usage.get(id)
      check(
        count < maximum,
        'The library holds 100 skills including archived skills. Edit an existing skill.',
      )
      const cost = Buffer.byteLength(name) + Buffer.byteLength(description) + Buffer.byteLength(body)
      check(
        used + cost <= bytes,
        'The library holds 256 KiB of text including archived skills. Shorten a skill and try again.',
      )
      if (existing) edit.run(name, key, description, body, id, revision)
      else add.run(id, name, key, description, body)
    }
    return { type: 'skill', id, revision: revision + 1 }
  }

  return {
    apply,
    snapshot(changed = true) {
      // An unchanged delta reuses the last owner copy instead of transmitting
      // the whole library for every progress event. Empty libraries stay [].
      if (!changed && populated.get()) return {}
      return { skills: rows.all().map(({ archived, ...skill }) => ({ ...skill, archived: !!archived })) }
    },
  }
}
