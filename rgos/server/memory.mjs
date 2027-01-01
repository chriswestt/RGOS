// Owner-approved memory flows through the existing FounderOS OptimalEngine
// search and session-commit contract. Keep routing IDs and receipts alongside chats.
import { shownText, spokenWords } from './voice.mjs'
import { createHash } from 'node:crypto'
import { hasSecret } from './secret-text.mjs'

const stop = new Set(
  'what where how when which would could should please tell about your have this that from does with remember using show recall remind give then will again they into said who the and for was did can you our are its now'.split(
    ' ',
  ),
)
const wordPattern = /[\p{L}\p{N}]+/gu
const keep = (word) => (word.length > 1 || /\d/.test(word)) && !stop.has(word)
const tokens = (s) => (s.toLowerCase().match(wordPattern) || []).filter(keep)
// Keep exact identifiers and numbers. Fold a few common English inflections
// for local matching only, never when presenting the original evidence.
const termFor = (word) => word.replace(/^([a-z]{4,}?)(?:ing|ed|s)$/, '$1')

// Expand a small set of business terms only while looking up local sources.
// The engine request, source text and the query's twelve-term budget stay
// unchanged. A query that names both alternatives keeps them distinct.
const equivalents = new Map(
  [
    ['deadline', 'due date'],
    ['price', 'cost'],
    ['client', 'customer'],
    ['vendor', 'supplier'],
  ].flatMap(([a, b]) => [
    [a, b],
    [b, a],
  ]),
)
const businessWords = /due[ -]+dates?(?![\p{L}\p{N}])|[\p{L}\p{N}]+/gu
const localTerm = (word) => (/^due[ -]/.test(word) ? 'due date' : termFor(word))
const references = /\b[a-z]{1,8}[-_]\d{2,}\b/g
const filler = new Set(['is', 'of', 'at', 'we', 'to', 'my', 'in', 'on', 'it', 'do', 'me', 'us'])
function localQuery(task) {
  const lower = task.toLowerCase()
  const words = (lower.match(businessWords) ?? []).filter(keep).map(localTerm)
  const distinct = [...new Set(words)]
  const terms = (
    distinct.some((word) => equivalents.has(word)) ? distinct.filter((word) => !filler.has(word)) : distinct
  ).slice(0, 12)
  const groups = terms.map((term) => {
    const other = equivalents.get(term)
    return other && !terms.includes(other) ? [term, other] : [term]
  })
  const lookup = new Map(groups.flatMap((group, index) => group.map((word) => [word, index])))
  const pattern = lookup.has('due date') ? businessWords : wordPattern
  const codes = new Set(
    (lower.match(references) ?? []).filter((code) => terms.includes(code.slice(code.search(/\d/)))),
  )
  const needles = [...lookup.keys()].map((term) => (term === 'due date' ? 'due' : term))
  return { terms, groups, lookup, pattern, codes, needles }
}

function matchTerms(text, { terms, lookup, pattern, needles }) {
  const lower = text.toLowerCase()
  const found = new Set()
  const exact = new Set()
  const adjacent = new Set()
  // Avoid tokenizing entire unrelated messages on SQLite builds without FTS.
  if (!needles.some((word) => lower.includes(word))) return { hits: [], exact, adjacent: 0 }
  let previous = -1
  // Count each adjacent query pair once, without building a second copy
  // of the full passage. A word outside the query breaks the pair.
  for (const word of lower.match(pattern) || []) {
    if (!keep(word)) continue
    const term = localTerm(word)
    const index = lookup.get(term)
    if (index !== undefined) {
      found.add(terms[index])
      if (term === terms[index]) exact.add(term)
      if (previous >= 0 && index === previous + 1) adjacent.add(index)
      if (exact.size === terms.length && adjacent.size === terms.length - 1) break
    }
    previous = index
  }
  // "Tundra cost" must not introduce arbitrary price notes that have
  // nothing to do with Tundra. A paraphrase alone must cover the query.
  if (!exact.size && found.size < terms.length) found.clear()
  return { hits: [...found], exact, adjacent: adjacent.size }
}

// Enough of an older message to carry the answer with what surrounds it.
const EXCERPT = 1200
const EXCERPTS = 10

function excerpt(text, hits, { pattern, lookup, terms, codes }) {
  if (text.length <= EXCERPT || !hits.length) return text.slice(0, EXCERPT)
  // In a long ledger only the complete code locates the requested line.
  if (codes.size) {
    for (const code of text.toLowerCase().matchAll(references)) {
      if (!codes.has(code[0])) continue
      const start = Math.max(0, Math.min(text.length - EXCERPT, code.index - 240))
      return text.slice(start, start + EXCERPT)
    }
  }
  // A heading can repeat one of the terms far from the actual answer.
  // Prefer a cluster of distinct matches and leave room on either side.
  let best = 0,
    anchor = 0
  const latest = new Map()
  for (const word of text.toLowerCase().matchAll(pattern)) {
    const term = terms[lookup.get(localTerm(word[0]))]
    if (!hits.includes(term)) continue
    latest.set(term, word.index)
    for (const [key, pos] of latest) if (word.index - pos > 750) latest.delete(key)
    if (latest.size > best) {
      anchor = Math.min(...latest.values())
      best = latest.size
    }
  }
  const start = Math.max(0, Math.min(text.length - EXCERPT, anchor - 180))
  return text.slice(start, start + EXCERPT)
}

// Used by features that send text outside this chat, such as webhooks,
// calls and computer steps. Chat history, recall and imported notes are the
// owner's own and are never filtered by wording.
export const credential = (s) =>
  /rgwh_[A-Za-z0-9_-]{43}/i.test(s) ||
  /(?:\b|_)(?:password|passcode|authorization|private[ _-]?key|api[ _-]?key|(?:access|refresh|auth|id)[ _-]?token|client[ _-]?secret|session[ _-]?cookie)\b/i.test(
    s,
  ) ||
  /(?:\b|_)(?:token|cookie|secret)["']?\s*(?:[:=]|\bis\s+\S)|_(?:token|secret|cookie)\b|\bbearer\s+\S/i.test(
    s,
  ) ||
  /(?:\b|_)(?:ak|sk|ghp|oe|github_pat)[-_][a-z0-9_-]{10,}/i.test(s)
const explicitlySave = /^\s*\/?remember\b[,:]?\s+\S/i

// Older recall offers text as evidence, so it takes finished exchanges only.
// Recheck before applying limits so a resumed result can reappear.
const eligibleRun = "r.status='done'"

// The recent window is what makes a turn feel like one continuous chat.
const RECENT = 200
const BUDGET = 80000
const EACH = 12000
const NEWEST = 30000
// Room every message in the window gets before long ones get more.
const WHOLE = 2000
// The newest messages that come first, and the room they may share.
const LATEST = 4
const LATEST_ROOM = 40000
const TRAILS = 16000
const STEPS = 8

// Serialized size, so quotes and line breaks cannot overrun the budget.
const quoted = (text) => JSON.stringify(text).length - 2

// Keep both ends: a long paste often asks its question at the bottom.
function clip(text, max) {
  if (text.length <= max) return text
  const mark = (count) => `\n[… ${count} characters left out …]\n`
  const keep = Math.max(0, max - mark(text.length).length)
  const head = Math.ceil(keep * 0.6)
  const tail = text.length - (keep - head)
  return (text.slice(0, head) + mark(tail - head) + text.slice(tail)).toWellFormed()
}

function fit(text, cap, room) {
  let max = Math.min(cap, room)
  let out = clip(text, max)
  while (quoted(out) > room && max > 0) {
    max = Math.max(0, Math.floor((max * room) / quoted(out)) - 1)
    out = clip(text, max)
  }
  return out
}

// Share the room evenly between a few messages, the shorter one first.
function pour(items, room) {
  const waiting = [...items].sort((a, b) => a.size - a.give - (b.size - b.give))
  waiting.forEach((item, i) => {
    const added = Math.min(item.size - item.give, Math.floor(room / (waiting.length - i)))
    item.give += added
    room -= added
  })
  return room
}

// A disposable SQLite index over the transcript. It contains term postings
// and message rowids only. Each chat is indexed on its first lookup, then
// extended as owner messages arrive. Revisions are appended, never edited
// in place. The authoritative text and permissions always come from the DB.
function transcriptSearch(db) {
  // Custom SQLite builds without FTS5 retain the bounded scan.
  if (!db.prepare("SELECT sqlite_compileoption_used('ENABLE_FTS5') AS enabled").get().enabled) {
    const bounded = db.prepare(`SELECT m.id FROM messages m JOIN runs r ON r.id=m.runId
      WHERE m.threadId=? AND m.text<>'' AND m.status='done'
        AND r.rowid<(SELECT rowid FROM runs WHERE id=?) AND ${eligibleRun}
      ORDER BY r.rowid DESC,m.rowid DESC LIMIT 6060`)
    return (thread, before) => new Set(bounded.all(thread, before).map((row) => row.id))
  }
  db.exec(`CREATE VIRTUAL TABLE temp.owner_terms USING fts5(
    room, body, kind, content='', columnsize=0, detail=column, tokenize='unicode61 remove_diacritics 0')`)
  const indexed = new Map()
  const end = db.prepare('SELECT max(rowid) AS last FROM messages')
  // Only the beginning can signal a correction. Otherwise frequent uses
  // of "status update" in the body would crowd out an old correction.
  const insert = `INSERT INTO temp.owner_terms(rowid,room,body,kind)
    SELECT rowid,hex(threadId),text,CASE
      WHEN botId IS NOT NULL THEN 'bot'
      WHEN ltrim(text) LIKE 'correction%' OR ltrim(text) LIKE 'actually%'
        OR ltrim(text) LIKE 'instead%' OR ltrim(text) LIKE 'update%' THEN 'edit'
      WHEN rtrim(text) LIKE '%?' THEN 'question' ELSE 'note' END
    FROM messages`
  const where = "threadId=? AND text<>'' AND status='done'"
  const build = db.prepare(insert + ' WHERE ' + where)
  const append = db.prepare(insert + ' NOT INDEXED WHERE rowid>? AND ' + where)
  // A reply gets its row before it has any words. Come back for it when done.
  const late = db.prepare(insert + ' WHERE rowid=? AND ' + where)
  const unfinished = db.prepare(
    "SELECT rowid FROM messages WHERE threadId=? AND rowid>? AND botId IS NOT NULL AND status<>'done'",
  )
  const pending = new Map()
  const find = (direction) =>
    db.prepare(`SELECT m.id FROM temp.owner_terms AS f
      CROSS JOIN messages m ON m.rowid=f.rowid
      CROSS JOIN runs r ON r.id=m.runId
      WHERE owner_terms MATCH ? AND r.rowid<(SELECT rowid FROM runs WHERE id=?)
        AND m.threadId=? AND m.id NOT IN (SELECT value FROM json_each(?))
        AND m.runId NOT IN (SELECT value FROM json_each(?)) AND ${eligibleRun}
      ORDER BY f.rowid ${direction} LIMIT ?`)
  // createPermissions installs the effective_exclusions view after startup.
  // It is costly to work out, and one lookup runs dozens of queries: read it once.
  let newest, oldest, excluded
  return (thread, before, { groups, codes }, included) => {
    const high = end.get().last
    const prior = indexed.get(thread)
    const waiting = pending.get(thread) ?? new Set()
    for (const row of waiting) if (late.run(row, thread).changes) waiting.delete(row)
    if (prior == null) build.run(thread)
    else if (high > prior) append.run(prior, thread)
    for (const { rowid } of unfinished.all(thread, prior ?? 0)) waiting.add(rowid)
    pending.set(thread, waiting)
    indexed.set(thread, high)
    newest ??= find('DESC')
    oldest ??= find('ASC')
    const prefix = 'room:"' + Buffer.from(thread).toString('hex') + '" AND body:'
    const skip = JSON.stringify([...included].filter(Boolean))
    excluded ??= db.prepare('SELECT runId FROM effective_exclusions')
    const hidden = JSON.stringify(excluded.all().map((row) => row.runId))
    const ids = new Set()
    function add(stmt, pattern, limit) {
      for (const row of stmt.iterate(prefix + pattern, before, thread, skip, hidden, limit)) ids.add(row.id)
    }
    // Match the same whole words and inflections as matchTerms. Only
    // Unicode letters and numbers enter these quoted search literals.
    // FTS with column detail cannot check word positions. Verify the
    // complete phrase in matchTerms before admitting a due-date hit.
    const lookup = (word) =>
      word === 'due date'
        ? '("due" AND ("date" OR "dates"))'
        : /^[a-z]{4,}$/.test(word)
          ? `("${word}" OR "${word}s" OR "${word}ed" OR "${word}ing")`
          : `"${word}"`
    // Share the existing per-term quota between alternatives so that
    // frequent synonyms never take every slot from the original wording.
    const words = groups.map((group) => group.map(lookup))
    for (const variants of words) {
      const count = 8 / variants.length
      for (const word of variants) {
        // Replies have their own places, so they never crowd out his words.
        add(newest, word + ' NOT kind:bot', count)
        add(oldest, word + ' NOT kind:bot', count)
        add(newest, word + ' AND kind:bot', count)
        add(oldest, word + ' AND kind:bot', count)
        add(newest, word + ' AND kind:note', count * 2)
        add(newest, word + ' AND kind:edit', count)
      }
    }
    // A common ticket prefix and a common number need a joint lookup even
    // if the other words changed. Keep at most 32 combined candidates.
    const combined = words.map((variants) => '(' + variants.join(' OR ') + ')')
    const reserve = Math.min(codes.size, 4)
    for (const code of [...codes].slice(0, reserve)) {
      const [prefix, number] = code.split(/[-_]/)
      add(newest, `("${prefix}" AND "${number}") NOT kind:bot`, 4)
      add(newest, `("${prefix}" AND "${number}") AND kind:bot`, 4)
    }
    if (words.length > 1) {
      add(newest, '(' + combined.join(' AND ') + ') NOT kind:bot', 32 - reserve * 4)
      add(newest, '(' + combined.join(' AND ') + ') AND kind:bot', 32 - reserve * 4)
    }
    return ids
  }
}

function connections(env) {
  const scopes = new Map()
  if (!env.RGOS_OE_THREADS) return scopes
  try {
    const url = new URL(env.RGOS_OE_URL)
    const local = ['127.0.0.1', '[::1]', 'localhost'].includes(url.hostname)
    if (url.protocol !== 'https:' && !(local && url.protocol === 'http:')) throw Error()
    if (url.username || url.password || url.search || url.hash || url.pathname !== '/') throw Error()
    const used = new Set()
    for (const [id, { workspace, key }] of Object.entries(JSON.parse(env.RGOS_OE_THREADS))) {
      if (
        !/^[0-9a-f-]{36}$/i.test(id) ||
        typeof workspace !== 'string' ||
        !/^[\w.:-]{1,128}$/.test(workspace) ||
        workspace === 'default' ||
        typeof key !== 'string' ||
        !key.trim() ||
        used.has(key) ||
        used.has(workspace)
      )
        throw Error()
      used.add(key)
      used.add(workspace)
      const destination = createHash('sha256')
        .update(JSON.stringify([id, url.origin, workspace]))
        .digest('hex')
      scopes.set(id, { origin: url.origin, workspace, key, destination })
    }
    return scopes
  } catch {
    throw Error(
      'Provide a private OptimalEngine URL and unique workspace-scoped credentials per linked direct chat.',
    )
  }
}

export function createMemory(db, { env = process.env, fetch = globalThis.fetch } = {}) {
  const scopes = connections(env)
  const canRecall = (job) => (runId) => job.scope.canRead(runId)
  const search = transcriptSearch(db)
  const controller = new AbortController()
  db.exec(`CREATE TABLE IF NOT EXISTS oe_receipts (
    threadId TEXT REFERENCES threads, workspace TEXT, uri TEXT, messageId TEXT REFERENCES messages,
    PRIMARY KEY (threadId,workspace,uri));
    CREATE TABLE IF NOT EXISTS oe_routes (
      messageId TEXT PRIMARY KEY REFERENCES messages ON DELETE CASCADE, destination TEXT NOT NULL
    ) WITHOUT ROWID;`)

  // Bind at acceptance, including a request held before its first attempt.
  // Never infer a destination for legacy messages or unlinked submissions.
  // Changing just a credential leaves the origin and workspace unchanged.
  const bindRoute = db.prepare('INSERT INTO oe_routes VALUES(?,?)')
  function bind(threadId, messageId) {
    const scope = scopes.get(threadId)
    if (scope) bindRoute.run(messageId, scope.destination)
  }

  // A final writer can run after a restart. Only the validated receipt for
  // this exact owner request can confirm a save. Never replay the request.
  // These are links into this installation's existing transcript, not a
  // second knowledge store. No text, prompts, tokens or external URIs.
  db.exec(`CREATE TABLE IF NOT EXISTS context_receipts (
    messageId TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
    sources TEXT NOT NULL
  )`)
  const recordSources = db.prepare('INSERT OR REPLACE INTO context_receipts VALUES (?,?)')
  const readSources = db.prepare(`SELECT c.sources FROM context_receipts c JOIN messages m ON m.id=c.messageId
    WHERE m.threadId=? AND m.id=? AND m.status='done' AND m.botId IS NOT NULL`)
  const confirmed = db.prepare(`SELECT DISTINCT o.messageId FROM oe_receipts o
    JOIN oe_routes d ON d.messageId=o.messageId JOIN messages m ON m.id=d.messageId
    WHERE o.threadId=? AND m.threadId=o.threadId AND m.botId IS NULL AND o.workspace=? AND d.destination=? ORDER BY m.rowid DESC LIMIT 200`)
  function inspect(threadId, messageId) {
    const scope = scopes.get(threadId)
    const saved = scope
      ? confirmed.all(threadId, scope.workspace, scope.destination).map((row) => row.messageId)
      : []
    const row = messageId && readSources.get(threadId, messageId)
    return { linked: !!scope, saved, ...(row && { sources: JSON.parse(row.sources) }) }
  }
  const receiptFor = db.prepare(`SELECT 1 FROM messages m
    JOIN threads t ON t.id=m.threadId AND t.isGroup=0
    JOIN oe_receipts o ON o.threadId=m.threadId AND o.messageId=m.id
    JOIN oe_routes d ON d.messageId=m.id
    WHERE m.runId=? AND m.threadId=? AND m.botId IS NULL AND m.status='done'
      AND o.workspace=? AND d.destination=?`)
  function saved(job) {
    const scope = scopes.get(job.threadId)
    if (scope && receiptFor.get(job.runId, job.threadId, scope.workspace, scope.destination)) return true
  }
  const nominated = db.prepare(`SELECT o.messageId FROM oe_receipts o
    JOIN oe_routes d ON d.messageId=o.messageId
    WHERE o.threadId=? AND o.workspace=? AND o.uri=? AND d.destination=?`)

  async function remote(job, signal) {
    const scope = scopes.get(job.threadId)
    const thread = db.prepare('SELECT isGroup FROM threads WHERE id=?').get(job.threadId)
    if (!scope || !thread || thread.isGroup || job.depth || job.review || job.historyBefore) return {}
    const row = db
      .prepare(
        `SELECT m.id,m.text,m.createdAt,d.destination FROM messages m LEFT JOIN oe_routes d ON d.messageId=m.id
        WHERE m.runId=? AND m.threadId=? AND m.botId IS NULL AND m.status='done'`,
      )
      .get(job.runId, job.threadId)
    // A voice note he sent alone is saved like what he typed.
    if (row && !row.text) row.text = spokenWords(db, row.id)
    if (!row || row.text !== job.task) return {}
    const save = explicitlySave.test(row.text)
    if (row.destination !== scope.destination) return save ? { saved: false } : {}
    const { origin, workspace, key } = scope
    const abort = AbortSignal.any([controller.signal, signal, AbortSignal.timeout(3000)])
    const request = async (path, body) => {
      const response = await fetch(origin + path, {
        method: body ? 'POST' : 'GET',
        body: body && JSON.stringify(body),
        redirect: 'error',
        signal: abort,
        headers: {
          Authorization: 'Bearer ' + key,
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
      })
      if (!response.ok) throw Error()
      const data = await response.json()
      abort.throwIfAborted()
      return data
    }
    try {
      if (save) {
        if (saved(job)) return { saved: true }
        const correlation = 'fos-thread:' + job.threadId + ':' + row.id
        const receipt = await request('/api/sessions/commit', {
          session_id: 'fos-thread:' + job.threadId,
          workspace,
          correlation_id: correlation,
          messages: [{ role: 'user', content: row.text, at: new Date(row.createdAt).toISOString() }],
        })
        if (
          receipt.workspace_id !== workspace ||
          receipt.correlation_id !== correlation ||
          !receipt.session_id ||
          receipt.uri !== 'optimal://' + workspace + '/sessions/' + receipt.session_id
        )
          throw Error()
        db.prepare('INSERT INTO oe_receipts VALUES (?,?,?,?)').run(
          job.threadId,
          workspace,
          receipt.uri,
          row.id,
        )
        return { saved: true }
      }
      const q = tokens(row.text).slice(0, 8).join(' ').slice(0, 200)
      if (!q) return {}
      const params = new URLSearchParams({
        q,
        workspace,
        mode: 'lexical',
        memory_search_mode: 'lexical',
        content: 'snippet',
        limit: '10',
      })
      const { results } = await request('/api/search?' + params)
      // Search only nominates message IDs. Never send foreign, inherited,
      // fabricated or modified engine text to a model. Re-read our own source.
      const matches = new Set()
      for (const hit of results.slice(0, 10)) {
        if (hit.inherited || hit.workspace_id !== workspace || typeof hit.uri !== 'string') continue
        const ref = nominated.get(job.threadId, workspace, hit.uri, scope.destination)
        if (ref) matches.add(ref.messageId)
      }
      return { matches }
    } catch {
      // One unavailable service should not strand unrelated work.
      return save ? { saved: false } : {}
    }
  }

  // Memory starts before the tables for bots and their steps, so look late.
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
  let botName, botSteps, steered
  function speaker(botId) {
    if (!botId) return 'Owner'
    if (!botName && table.get('bots')) botName = db.prepare('SELECT name FROM bots WHERE id=?')
    return botName?.get(botId)?.name || 'Bot'
  }
  // What the bot itself did and told the owner while writing a reply.
  function trail(messageId, containsSecret) {
    if (!botSteps && table.get('agent_actions'))
      botSteps = db.prepare(`SELECT summary,tool,ok FROM agent_actions
        WHERE messageId=? AND (kind='act' OR tool='update') ORDER BY seq`)
    const all = (botSteps?.all(messageId) ?? []).filter(({ summary }) => !hasSecret(summary) && !containsSecret?.(summary))
    const lines = all
      .slice(-STEPS)
      .map(({ summary, tool, ok }) =>
        tool === 'update' || ok === 1 ? summary : summary + (ok ? ' (not confirmed)' : ' (failed)'),
      )
    // Never let a short list pass for the whole of what was done.
    return all.length > STEPS ? [`(${all.length - STEPS} earlier steps not shown)`, ...lines] : lines
  }

  // A message he sent while a reply was being written, answered by that reply,
  // reads before it: both messages in order, then the one answer.
  function inOrder(rows) {
    if (!steered && table.get('steers'))
      steered = db.prepare(`SELECT messageId,replyId FROM steers
        WHERE state='answered' AND messageId IN (SELECT value FROM json_each(?))`)
    const joined = new Map(
      (steered?.all(JSON.stringify(rows.map((row) => row.id))) ?? []).map((s) => [s.messageId, s.replyId]),
    )
    const shown = new Set(rows.map((row) => row.id))
    const moved = (row) => shown.has(joined.get(row.id))
    // Newest first here, so a message that reads before a reply follows it.
    return rows
      .filter((row) => !moved(row))
      .flatMap((row) => [
        row,
        ...rows.filter((other) => joined.get(other.id) === row.id).map((other) => ({ ...other, joined: true })),
      ])
  }

  // Exchanges that broke off stay in view: he should never have to repeat
  // what he asked, and the bot must see that it was not completed.
  function recent(job, allowed, containsSecret) {
    const before = db.prepare('SELECT rowid FROM runs WHERE id=?').get(job.historyBefore ?? job.runId)?.rowid
    if (!before) return []
    // Walk the latest runs in order to avoid sorting an entire active chat.
    // For a quiet chat, fill any remaining slots using its thread index
    // instead of walking arbitrarily many unrelated runs.
    const start = Math.max(1, before - 1024)
    const columns = 'm.id,m.runId,m.botId,m.text,m.status,m.createdAt,r.status AS run'
    const shown = "m.status<>'working' AND r.status IN ('done','error','stopped','paused')"
    const rows = []
    // Hidden exchanges are passed over first, so they use up no places.
    function take(found) {
      for (const row of found) {
        if (rows.length === RECENT) break
        if (allowed(row.runId)) rows.push(row)
      }
    }
    take(
      db
        .prepare(
          `SELECT ${columns} FROM runs r CROSS JOIN messages m ON m.runId=r.id
          WHERE m.threadId=? AND r.rowid>=? AND r.rowid<? AND ${shown}
          ORDER BY r.rowid DESC,m.rowid DESC`,
        )
        .iterate(job.threadId, start, before),
    )
    if (start > 1 && rows.length < RECENT)
      take(
        db
          .prepare(
            `SELECT ${columns} FROM messages m JOIN runs r ON r.id=m.runId
            WHERE m.threadId=? AND r.rowid<? AND ${shown}
            ORDER BY r.rowid DESC,m.rowid DESC`,
          )
          .iterate(job.threadId, start),
      )

    // The latest two exchanges come first and share up to half the room, so what
    // "the second one" points at is there in full. Then, newest first, every older
    // message gets room for an ordinary message whole until the room runs out:
    // the rest is left to recall, so a long chat never shrinks each message to a
    // stub. What is left after that goes to long messages.
    const reserve = Math.min(TRAILS, 6000)
    let remaining = BUDGET - 2 - reserve
    const items = inOrder(rows).map((row, i) => {
      const record = { id: row.id, at: new Date(row.createdAt).toISOString(), from: speaker(row.botId) }
      // He pressed Stop: that request is over unless he asks again. Anything else that broke off was not completed.
      const halted = row.run === 'stopped'
      if (halted && !row.botId) record.note = 'He stopped this request himself. Do not carry it out or finish it unless he asks again now.'
      if (row.joined) record.note = 'He sent this while you were still working. The reply right after it answers it too.'
      const broke = row.botId && (row.status !== 'done' || row.run !== 'done')
      const said = shownText(db, row)
      const full = broke ? (row.text + (halted ? ' (stopped by the owner)' : ' (did not finish)')).trim() : said
      const cap = i < 2 ? NEWEST : EACH
      return { record, botId: row.botId, full, cap, size: quoted(clip(full, cap)), give: 0, head: JSON.stringify({ ...record, text: '' }).length + 1 }
    })
    const latest = items.slice(0, LATEST)
    for (const item of latest) remaining -= item.head
    const share = Math.max(0, Math.min(LATEST_ROOM, remaining))
    remaining -= share - pour(latest, share)
    let kept = latest.length
    for (const item of items.slice(LATEST)) {
      const give = Math.min(item.size, WHOLE)
      if (item.head + give > remaining) break
      remaining -= item.head + give
      item.give = give
      kept++
    }
    items.length = kept
    for (const item of items.slice(LATEST)) {
      const more = Math.min(item.size - item.give, remaining)
      item.give += more
      remaining -= more
    }
    remaining = pour(latest, remaining)
    remaining += reserve
    let trails = Math.min(remaining, TRAILS)
    for (const item of items) {
      if (!item.botId) continue
      const did = trail(item.record.id, containsSecret)
      const cost = () => JSON.stringify({ did }).length
      while (did.length && cost() > trails) did.shift()
      if (!did.length) continue
      trails -= cost()
      item.did = did
    }
    return items
      .map(({ record, full, cap, give, did }) => ({
        ...record,
        text: fit(full, cap, give),
        ...(did && { did }),
        // Part of it is missing here, so recall may still bring the rest.
        ...(give < quoted(full) && { clipped: true }),
      }))
      .reverse()
  }

  // The shortlist and any engine nominations are identifiers only.
  function older(job, matches = new Set(), included, allowed) {
    const query = localQuery(job.task)
    const { terms, codes } = query
    if (!terms.length && !matches.size) return []
    const before = job.historyBefore ?? job.runId
    const local = terms.length ? search(job.threadId, before, query, included) : new Set()
    for (const id of matches) local.add(id)
    if (!local.size) return []
    const rows = db
      .prepare(
        `SELECT m.id,m.runId,m.botId,m.text,m.createdAt,r.rowid AS turn
        FROM json_each(?) j CROSS JOIN messages m ON m.id=j.value
        CROSS JOIN runs r ON r.id=m.runId
        WHERE m.threadId=? AND m.status='done'
          AND r.rowid<(SELECT rowid FROM runs WHERE id=?) AND ${eligibleRun}`,
      )
      .iterate(JSON.stringify([...local]), job.threadId, before)
    const candidates = []
    const frequency = new Map()
    for (const row of rows) {
      if (included.has(row.id)) continue
      // A ticket prefix or number on its own is not a match for a code.
      if (codes.size && !(row.text.toLowerCase().match(references) ?? []).some((code) => codes.has(code)))
        continue
      const { hits, exact, adjacent } = matchTerms(row.text, query)
      if (!hits.length && !matches.has(row.id)) continue
      if (!allowed(row.runId)) continue
      for (const term of hits) frequency.set(term, (frequency.get(term) ?? 0) + 1)
      candidates.push({ row, hits, exact, adjacent })
    }
    // A rare project name or number distinguishes otherwise similar notes.
    // Adjacent words distinguish similar names that share individual terms.
    const ranked = candidates.map(({ row, hits, exact, adjacent }) => {
      const correction = !row.botId && /^\s*(correction|actually|update|instead)\b/i.test(row.text)
      const question = /\?\s*$/.test(row.text) && !correction && !matches.has(row.id)
      const relevance = hits.reduce(
        (sum, term) =>
          sum + (exact.has(term) ? 1 : 0.8) * (1 + Math.log((1 + candidates.length) / frequency.get(term))),
        0,
      )
      const score = relevance + 3 * adjacent + (correction ? 2 : 0) + (matches.has(row.id) ? 1 : 0)
      return { score, question, row, hits }
    })
    // Long project logs can match thousands of times. Locate the best passage
    // only after ranking, stopping as soon as enough distinct excerpts fit.
    const seen = new Set()
    const selected = []
    ranked.sort(
      (a, b) =>
        Number(a.question) - Number(b.question) ||
        b.score - a.score ||
        Number(!!a.row.botId) - Number(!!b.row.botId) ||
        b.row.turn - a.row.turn,
    )
    let replies = 0
    for (const { row, hits } of ranked) {
      const text = excerpt(row.text, hits, query)
      if (seen.has(text) || (row.botId && replies === EXCERPTS / 2)) continue
      if (row.botId) replies++
      seen.add(text)
      selected.push({ ...row, text })
      if (selected.length === EXCERPTS) break
    }
    return selected
      .sort((a, b) => a.turn - b.turn || Number(!!a.botId) - Number(!!b.botId))
      .map(({ id, botId, createdAt, text }) => ({
        id,
        at: new Date(createdAt).toISOString(),
        from: speaker(botId),
        text,
      }))
  }

  return {
    linked: (threadId) => scopes.has(threadId),
    inspect,
    record: (messageId, sources) => recordSources.run(messageId, JSON.stringify(sources)),
    bind,
    saved,
    remote,
    canRecall,
    recent,
    older,
    close: () => controller.abort(),
  }
}
