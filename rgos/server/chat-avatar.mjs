// Only a direct owner request can create a review. Model output, delegated
// jobs and automated prompts have no way to approve or apply it.
const avatar = /\b(?:profile\s*(?:pictures?|pics?|photos?|images?|icons?)|avatars?|pfps?)\b/i
const initials = /\b(?:initials?|letters?|abbreviat(?:e|ed|ions?)|monograms?)\b/i
const all = /\b(?:all|every|everyone|everybody|each|whole team|entire team|whole roster)\b/i
const word = (s) => s.toLocaleLowerCase('en-US')
const chars = (s) => Array.from(s.toUpperCase()).slice(0, 3).join('')
function suggest(name, used) {
  const words = name.match(/[\p{L}\p{N}]+/gu) || []
  const raw = words.join('')
  const first = words[0] || ''
  const base =
    chars(
      Array.from(raw).length <= 3
        ? raw
        : /^[A-Z]{3}$/.test(first)
          ? first
          : words.map((w) => Array.from(w)[0]).join(''),
    ) || 'A'
  const extra = Array.from(words.at(-1) || '')[1] || ''
  const options = [base, base + extra, raw]
  for (const s of options) if (s && !used.has(chars(s))) return chars(s)
  for (let n = 2; n <= 99; n++) {
    const next =
      Array.from(base)
        .slice(0, 3 - String(n).length)
        .join('') + n
    if (!used.has(next)) return next
  }
  return base
}
function mentions(s, name) {
  const safe = name.replace(/[.*+?^$\u007b\u007d()|[\]\\]/g, '\\$&')
  return new RegExp('(?:^|[^\\p{L}\\p{N}_])' + safe + '(?=$|[^\\p{L}\\p{N}_])', 'iu').test(s)
}
export function createChatAvatar(db, message, appearance, check) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS avatar_reviews (messageId TEXT PRIMARY KEY REFERENCES messages ON DELETE CASCADE, plan TEXT NOT NULL)',
  )
  const scheduled = db.prepare('SELECT 1 FROM routine_history WHERE requestId=?')
  function propose(p, thread, runId, speaker, bots, files) {
    const input = p.text.trim()
    if (
      !input ||
      input.length > 620 ||
      /\[Reference from |\[Skill · |[\r\n]/i.test(input) ||
      scheduled.get(p.requestId)
    )
      return false
    const author = bots.find((b) => b.id === speaker)
    if (!author) return false
    const addressed = word(input).startsWith('@' + word(author.name) + ' ')
    const s = addressed ? input.slice(author.name.length + 2).trim() : input
    const command = /^\/avatar\s+/i.test(s)
    if (
      !command &&
      !(
        avatar.test(s) ||
        (/\b(?:initials|abbreviations|monograms)\b/i.test(s) && /\b(bots?|agents?|team)\b/i.test(s))
      )
    )
      return false
    if (
      !command &&
      !/^(?:(?:hey|hi|okay|ok)[, !]+)?(?:(?:can|could|would|will) you\s+)?(?:please\s+)?(?:change|update|replace|switch|set|make|use|give|put|turn|reset)\b/i.test(
        s,
      )
    )
      return false
    const say = (text) => {
      message(thread.id, runId, speaker, text)
      return true
    }
    const text = s.replace(/^\/avatar\s+/i, '')
    const literal = text.match(/(?:\bto|\bas|=)\s*["'“]?([\p{L}\p{N}]{1,3})["'”]?[.?!]*$/iu)?.[1]
    const explicit =
      literal && !files.length && !/^(?:it|me|one|you|all|pic|the|my)$/i.test(literal)
        ? chars(literal)
        : undefined
    // A comparison describes the desired look, not additional recipients.
    const targetText = (explicit ? text.slice(0, text.lastIndexOf(literal)) : text).replace(
      /\b(?:like|as)\s+(?:everyone|everybody)\s+else(?:['’]s)?\b/gi,
      '',
    )
    const batch = all.test(targetText)
    const named = bots.filter((b) => mentions(targetText, b.name))
    const exact = named.filter((a) => !named.some((b) => a !== b && mentions(b.name, a.name)))
    const self =
      /\byour\b/i.test(text) ||
      /^me\b/i.test(text) ||
      (!thread.group &&
        /^(?:use|set|make) (?:this|the attached (?:picture|photo|image)) (?:as )?(?:the )?(?:profile (?:picture|photo|pic)|avatar)[.!?]?$/i.test(
          text,
        ))
    const targets = batch ? bots : exact.length ? exact : self ? [author] : []
    const showLabels = initials.test(text) || !!explicit
    const shapeOnly = /\b(?:circles?|circular|round)\b/i.test(text)
    if (
      shapeOnly &&
      (batch ||
        targets.length !== 1 ||
        showLabels ||
        files.length ||
        (self && (targets[0].id !== speaker || (thread.group && !p.botId && !addressed))) ||
        /\b(?:not|from|never|except|without)\s+(?:a\s+)?(?:circle|circular|round)\b/i.test(text))
    )
      return say('I can make one existing picture circular at a time. Name one bot and ask for just that change.')
    if (!targets.length || (!batch && targets.length !== 1) || (batch && !showLabels) || (batch && explicit))
      return say(
        'I can change bot pictures here. Try “Set all bot avatars to initials”, “Set Sales’s avatar to S” or attach one picture and say “Use this as Sales’s profile picture”.',
      )
    if (showLabels && files.length)
      return say('Choose one change at a time. Send the initials request without a file.')
    if (
      !showLabels &&
      (files.length > 1 ||
        (files.length &&
          (!/^image\/(png|jpeg|webp)$/.test(files[0].type) || files[0].size > 10 * 1024 * 1024)))
    )
      return say('Attach one JPG, PNG or WebP up to 10 MB and ask again.')
    const roster = appearance.decorate(bots)
    const byId = new Map(roster.map((b) => [b.id, b]))
    if (shapeOnly) {
      const look = byId.get(targets[0].id).appearance
      if (!look?.photo && !look?.letters)
        return say('I can make saved initials or a photo circular. Change bot icons in bot settings.')
      if (look.shape === 'Circle') return say('The synced picture for ' + targets[0].name + ' is already a circle.')
    }
    const used = new Set()
    const items = targets.map(({ id, name }) => {
      const look = byId.get(id).appearance
      const letters = showLabels ? explicit || suggest(name, used) : undefined
      if (letters) used.add(letters)
      return {
        id,
        name,
        version: look?.version ?? null,
        color: look?.color ?? '#455366',
        shape: shapeOnly ? 'Circle' : look?.shape ?? 'Circle',
        letters,
      }
    })
    const plan = { items, batch, attachment: files[0]?.id, shapeOnly: shapeOnly || undefined }
    const id = message(
      thread.id,
      runId,
      speaker,
      shapeOnly
        ? 'Make the profile picture for ' + items[0].name + ' a circle?'
        : showLabels
          ? 'Review the initials below. You can edit each one before applying.'
          : 'Choose the crop for ' + items[0].name + ' and apply it here.',
    )
    db.prepare('INSERT INTO avatar_reviews VALUES(?,?)').run(id, JSON.stringify(plan))
    return true
  }
  function finish(p, bots) {
    check(typeof p.messageId === 'string', 'Choose an avatar review.')
    const row = db
      .prepare(
        'SELECT a.plan,m.runId,m.threadId,m.botId,t.members FROM avatar_reviews a JOIN messages m ON m.id=a.messageId JOIN threads t ON t.id=m.threadId WHERE a.messageId=?',
      )
      .get(p.messageId)
    check(row, 'This review has already closed.')
    const { items, batch, shapeOnly } = JSON.parse(row.plan)
    let receipt = 'No profile pictures changed.'
    if (p.type === 'confirmBotAvatar') {
      check(
        p.confirmed === true && JSON.parse(row.members).includes(row.botId),
        'Review the avatar change again.',
      )
      const roster = new Map(appearance.decorate(bots).map((b) => [b.id, b]))
      check(
        (!batch || bots.length === items.length) &&
          items.every(
            (t) =>
              roster.get(t.id)?.name === t.name &&
              (roster.get(t.id).appearance?.version ?? null) === t.version,
          ),
        'The roster or a picture changed. Ask again for a new preview.',
      )
      const labels = !!items[0].letters
      check(
        shapeOnly
          ? items.length === 1 && p.letters === undefined && p.pixels === undefined
          : labels
            ? Array.isArray(p.letters) && p.letters.length === items.length && p.pixels === undefined
            : items.length === 1 && typeof p.pixels === 'string' && !p.letters,
        'Check the selected pictures.',
      )
      for (const [i, t] of items.entries()) {
        check(
          !labels || (typeof p.letters[i] === 'string' && /^[\p{L}\p{N}]{1,3}$/u.test(p.letters[i])),
          'Use one to three letters or digits per bot.',
        )
        let content = labels ? { letters: p.letters[i] } : { pixels: p.pixels }
        if (shapeOnly) {
          const saved = roster.get(t.id).appearance
          content = saved.photo ? { keepPhoto: true } : { letters: saved.letters }
        }
        appearance.save(t.id, {
          version: t.version,
          confirmed: true,
          color: t.color,
          shape: t.shape,
          ...content,
        })
      }
      receipt =
        items.length === 1
          ? 'Updated the profile picture for ' + items[0].name + (labels ? ' to ' + p.letters[0] : '') + '.'
          : 'Updated ' + items.length + ' bot profile pictures to initials.'
    }
    db.prepare('DELETE FROM avatar_reviews WHERE messageId=?').run(p.messageId)
    db.prepare('UPDATE messages SET text=? WHERE id=?').run(receipt, p.messageId)
    return { type: 'message', threadId: row.threadId, runId: row.runId }
  }
  return { propose, finish }
}
