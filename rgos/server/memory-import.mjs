// Reviewed imports create ordinary owner messages. The transcript is the
// source of truth. Only access ceilings and links are stored separately.
import { randomUUID } from 'node:crypto'

const kinds = {
  profile: 'Profile',
  preference: 'Preference',
  person: 'People',
  project: 'Project',
  process: 'Process',
}
// The owner's own notes carry no assistant label.
const sources = ['Mine', 'ChatGPT', 'Claude', 'Gemini', 'Grok', 'Other']
const normalize = (text) => text.trim().normalize('NFKC').replace(/\s+/gu, ' ').toLowerCase()
const exact = (input, keys) =>
  input &&
  typeof input === 'object' &&
  !Array.isArray(input) &&
  Object.keys(input).length === keys.length &&
  keys.every((k) => Object.hasOwn(input, k))
const check = (ok, reason = 'Review the notes and choose the bots again.') => {
  if (!ok) throw Object.assign(Error(reason), { expose: true, status: 400 })
}
const ttl = 180000
function checkedNotes(data, permissions) {
  check(exact(data, ['action', 'source', 'notes', 'threadIds']) && sources.includes(data.source))
  check(
    Array.isArray(data.notes) && data.notes.length > 0 && data.notes.length <= 24,
    'Choose between 1 and 24 notes.',
  )
  check(
    Array.isArray(data.threadIds) &&
      data.threadIds.length > 0 &&
      data.threadIds.length <= 8 &&
      new Set(data.threadIds).size === data.threadIds.length,
    'Choose up to eight different direct chats.',
  )
  const seen = new Set()
  let total = 0
  return data.notes.map((item, i) => {
    const label = 'Note ' + (i + 1)
    check(exact(item, ['kind', 'text']) && typeof item.kind === 'string' && Object.hasOwn(kinds, item.kind))
    const text = item.text
    check(
      typeof text === 'string' &&
        text.trim().length &&
        text.length <= 500 &&
        !/[\p{Cc}\p{Cs}\p{Cf}\p{Zl}\p{Zp}]/u.test(text),
      label + ' needs one line of up to 500 characters.',
    )
    total += text.length
    check(total <= 8000, 'Choose up to 8,000 characters in total.')
    const key = normalize(text)
    check(!seen.has(key), label + ' repeats an earlier note.')
    seen.add(key)
    // The wording is the owner's to choose. Only the label of a retired
    // shared post is declined, because RGOS never reuses those exchanges.
    check(
      !permissions.retiredImport(text),
      label + ' quotes a shared post from an older version. Edit or remove it.',
    )
    const from = data.source === 'Mine' ? '' : ' · ' + data.source
    return { key, text: 'Remember: ' + kinds[item.kind] + from + ' — ' + text.trim() }
  })
}

export function createMemoryImport(
  db,
  { memory, permissions, transaction, message, broadcast, now = Date.now },
) {
  const reviews = new Map()
  const target = db.prepare(`SELECT b.id AS botId,b.name,b.models,r.revision
    FROM threads t JOIN bots b ON b.id=json_extract(t.members,'$[0]')
    LEFT JOIN profile_revisions r ON r.botId=b.id
    WHERE t.id=? AND t.isGroup=0 AND json_array_length(t.members)=1 AND b.name=t.title`)
  const imports = db.prepare(`SELECT m.text FROM messages m JOIN import_permissions i ON i.runId=m.runId
      WHERE m.threadId=? AND m.botId IS NULL`)
  const eligible = db.prepare(`SELECT 1 FROM import_permissions i JOIN bots b ON b.id=i.botId
      WHERE i.runId=? AND b.models=i.allowed AND NOT EXISTS(SELECT 1 FROM recall_exclusions WHERE runId=i.runId)`)
  const create = db.prepare("INSERT INTO runs VALUES(?,?,?,?,NULL,'done',?)")
  let closed = false
  function discard(key) {
    clearTimeout(reviews.get(key)?.timer)
    reviews.delete(key)
  }
  function plan(threadIds, notes) {
    return threadIds.map((threadId) => {
      const row = typeof threadId === 'string' && threadId.length <= 64 && target.get(threadId)
      check(row, 'Choose a direct conversation with an existing bot.')
      const skip = new Set()
      for (const { text } of imports.iterate(threadId)) {
        const sep = text.indexOf(' — ')
        if (sep !== -1) skip.add(normalize(text.slice(sep + 3)))
      }
      const missing = notes.filter((n) => !skip.has(n.key)).map((n) => n.text)
      const info = {
        threadId,
        name: row.name,
        models: JSON.parse(row.models),
        linked: memory.linked(threadId),
        added: missing.length,
        skipped: notes.length - missing.length,
      }
      return { botId: row.botId, revision: row.revision, info, missing }
    })
  }
  async function action(data, session) {
    const valid = () => !closed && session.valid() && !session.signal.aborted
    check(valid(), 'Sign in again to review the notes.')
    if (data?.action === 'review') {
      const notes = checkedNotes(data, permissions)
      const targets = plan(data.threadIds, notes)
      // Only one unapproved paste per session, never a durable clipboard.
      for (const [key, review] of reviews) if (review.owner === session.key) discard(key)
      check(reviews.size < 32, 'Close an existing review or wait three minutes.')
      const token = randomUUID()
      const expires = now() + ttl
      const timer = setTimeout(() => discard(token), ttl)
      timer.unref()
      reviews.set(token, { owner: session.key, notes, targets, expires, timer })
      return { token, expires, targets: targets.map((t) => ({ ...t.info, models: [...t.info.models] })) }
    }
    const review = reviews.get(data?.token)
    if (data?.action === 'discard') {
      check(exact(data, ['action', 'token']))
      if (review?.owner === session.key) discard(data.token)
      return { discarded: true }
    }
    check(exact(data, ['action', 'token', 'approved']) && data.action === 'approve' && data.approved === true)
    check(
      review && review.owner === session.key && review.expires > now(),
      'Review expired or already used. Check Chat memory first.',
    )
    discard(data.token)
    // The destination, profile, model list and exact duplicate set must all
    // match the review, even if another device just approved an import.
    const records = transaction(() => {
      const current = plan(
        review.targets.map((t) => t.info.threadId),
        review.notes,
      )
      check(
        JSON.stringify(current) === JSON.stringify(review.targets),
        'A bot or its imported notes changed. Review the import again.',
      )
      check(valid() && review.expires > now())
      const added = []
      for (const { botId, info, missing } of current)
        for (const text of missing) {
          const runId = randomUUID()
          create.run(runId, info.threadId, randomUUID(), botId, now())
          const id = message(info.threadId, runId, null, text)
          permissions.captureImport(runId, botId, info.models)
          memory.bind(info.threadId, id)
          added.push({ runId, threadId: info.threadId, task: text, linked: info.linked })
        }
      return added
    })
    if (records.length) broadcast(records.map((r) => r.runId))
    const linked = records.filter((r) => r.linked)
    let saved = 0
    // Serialize commits within a workspace, in parallel across separate
    // workspaces. Never replay an unconfirmed external write on restart.
    if (linked.length) {
      const signal = AbortSignal.any([session.signal, AbortSignal.timeout(15000)])
      await Promise.all(
        review.targets.map(async ({ info }) => {
          for (const job of linked) {
            if (job.threadId !== info.threadId) continue
            if (signal.aborted || !valid()) break
            if (!eligible.get(job.runId)) continue
            const result = await memory.remote(job, signal)
            if (result.saved === true) saved++
          }
        }),
      )
    }
    return {
      added: records.length,
      skipped: review.notes.length * review.targets.length - records.length,
      saved,
      unconfirmed: linked.length - saved,
    }
  }
  return {
    action,
    close() {
      closed = true
      for (const token of reviews.keys()) discard(token)
    },
  }
}
