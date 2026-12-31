import { createHash } from 'node:crypto'
import snapshot from './composio-catalog.json' with { type: 'json' }

// Public facts only. For each /toolkits/<slug> entry on the official
// directory, match its Copy label to the slug and retain its display name.
// Keep the first occurrence (Popular is repeated), verify the page count,
// and update the snapshot date. No descriptions, URLs, scopes or auth hints
// from the page are executable, rendered or used to authorize a connection.
const pageSize = 40
const searchKey = (value) =>
  value
    .normalize('NFKD')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '')
const catalog = Object.freeze({ updated: snapshot.updated, total: snapshot.toolkits.length })

function matches(entries, search) {
  if (!search.trim()) return entries
  const term = searchKey(search)
  if (!term) return []
  const exact = [],
    prefix = [],
    other = []
  for (const row of entries) {
    if (row.keys.includes(term)) exact.push(row)
    else if (row.keys.some((key) => key.startsWith(term))) prefix.push(row)
    else if (row.keys.some((key) => key.includes(term))) other.push(row)
  }
  return [...exact, ...prefix, ...other]
}

export function createCatalog(readerSlugs) {
  const readers = new Set(readerSlugs)
  const entries = snapshot.toolkits
    .map(([slug, name]) => ({
      slug,
      name,
      keys: [searchKey(slug), searchKey(name), ...(slug === 'twitter' ? ['x'] : [])],
    }))
    // Keep Composio's public ordering within each group.
    .sort((a, b) => Number(readers.has(b.slug)) - Number(readers.has(a.slug)))
  function browse(search, cursor) {
    const rows = matches(entries, search)
    // A directory cursor is a public page marker, not a Composio cursor.
    // Tie it to this snapshot and query so stale pagination fails closed.
    const key = createHash('sha256')
      .update(catalog.updated + '\n' + search)
      .digest('base64url')
    const mark = (offset) => 'catalog:' + offset + ':' + key
    const offset = cursor ? Number(cursor.split(':')[1]) : 0
    if (
      cursor &&
      (cursor !== mark(offset) || !(offset > 0 && offset < rows.length && offset % pageSize === 0))
    )
      throw Object.assign(Error('Refresh the app directory and try again.'), { expose: true })
    return {
      source: 'catalog',
      updated: catalog.updated,
      total: rows.length,
      items: rows.slice(offset, offset + pageSize).map(({ slug, name }) => ({
        slug,
        name,
        description: '',
        status: 'catalog',
      })),
      nextCursor: offset + pageSize < rows.length ? mark(offset + pageSize) : null,
    }
  }
  return { catalog, browse }
}
