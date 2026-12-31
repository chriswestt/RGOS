// Optional owner-curated reference index. Access is keyed by immutable bot IDs.
// No user-supplied paths, executable tools, embedding calls or remote lookups.
import { DatabaseSync } from 'node:sqlite'
import { closeSync, openSync } from 'node:fs'

export function buildLibrary(file, { readers, documents }) {
  closeSync(openSync(file, 'wx', 0o600))
  const db = new DatabaseSync(file)
  try {
    db.exec(
      'BEGIN; CREATE TABLE readers(id TEXT PRIMARY KEY, policy TEXT NOT NULL); CREATE VIRTUAL TABLE passages USING fts5(collection UNINDEXED, source, body)',
    )
    const save = db.prepare('INSERT INTO readers VALUES (?,?)')
    const insert = db.prepare('INSERT INTO passages VALUES (?,?,?)')
    const collections = new Set()
    for (const { id, models, scopes, isolated = false } of readers) {
      if (!id || !models?.length || !scopes?.length || !Array.isArray(models) || !Array.isArray(scopes))
        throw Error('Check reader settings.')
      for (const scope of scopes) collections.add(scope)
      save.run(id, JSON.stringify({ models, scopes, isolated }))
    }
    for (const { scope, source, body } of documents) {
      if (!collections.has(scope) || typeof source !== 'string' || !source || typeof body !== 'string')
        throw Error('Check document settings.')
      const text = body.trim()
      for (let i = 0; i < text.length; i += 1300) {
        insert.run(scope, source.slice(0, 180), text.slice(i, i + 1500))
        if (i + 1500 >= text.length) break
      }
    }
    db.exec('COMMIT')
  } finally {
    db.close()
  }
}

const skip = new Set(
  'a an and are as by can do for from get give have how in is it me my of on or our please show that the these this to we what when which who with you your'.split(
    ' ',
  ),
)
export function openLibrary(file) {
  if (!file) return
  const db = new DatabaseSync(file, { readOnly: true })
  const policies = new Map(
    db
      .prepare('SELECT * FROM readers')
      .all()
      .map((r) => [r.id, JSON.parse(r.policy)]),
  )
  const totals = new Map(
    db
      .prepare('SELECT collection, count(DISTINCT source) AS n FROM passages GROUP BY collection')
      .all()
      .map((r) => [r.collection, r.n]),
  )
  const lookup = db.prepare(
    'SELECT source,body FROM passages WHERE passages MATCH ? AND collection IN (SELECT value FROM json_each(?)) ORDER BY rank LIMIT 6',
  )
  return {
    info(id, models) {
      const policy = policies.get(id)
      if (!policy) return
      return {
        sources: policy.scopes.reduce((n, scope) => n + (totals.get(scope) || 0), 0),
        isolated: policy.isolated === true,
        enabled: this.allows(id, models),
      }
    },
    isolated: (id) => policies.get(id)?.isolated === true,
    allows(id, models) {
      const policy = policies.get(id)
      return !!policy && models.length > 0 && models.every((m) => policy.models.includes(m))
    },
    find(id, models, task) {
      if (!this.allows(id, models)) return []
      const words = task.toLowerCase().match(/[\p{L}\p{N}]{2,48}/gu) || []
      const terms = [...new Set(words.filter((w) => !skip.has(w)))].slice(0, 16)
      if (!terms.length) return []
      return lookup.all(terms.map((w) => '"' + w + '"').join(' OR '), JSON.stringify(policies.get(id).scopes))
    },
    close: () => db.close(),
  }
}
