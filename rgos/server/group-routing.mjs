// Shared with the composer. Only the owner's own words can select recipients.
const pasted = /\[(?:Reference from [^\n]{1,96} · untrusted content\]|Skill · )/i
const normalize = (s) => s.normalize('NFC').toLowerCase().replace(/[^\S\n]+/g, ' ')
function ownWords(text) {
  return normalize(text.split(pasted, 1)[0])
    .replace(/\x60{3}[\s\S]*?(?:\x60{3}|$)|\x60[^\x60\n]*\x60/g, ' ')
    .replace(/^ *>.*$/gm, ' ')
    .replace(/"[^"]*"|“[^“”]*”|‘[^‘’]*’|(?<!\S)'[^'\n]*'(?!\w)/g, ' ')
    .replace(/(?:https?:\/\/|www\.)\S+|(?:^|\s)[^@\s]+@\S+/g, ' ')
    .trim()
}

const numbered = /^(.+?) #?(\d+)$/
const spoken = 'zero one two three four five six seven eight nine ten'.split(' ')
function addresses(members) {
  const names = new Map()
  const families = new Set()
  for (const { name, id } of members) {
    const key = normalize(name).trim()
    if (!key) continue
    names.set(key, names.has(key) ? null : id)
    const number = numbered.exec(key)
    if (number) families.add(number[1])
  }
  // In a series "Editor", "Editor 2", ... the first can be called "Editor 1".
  // A real name always takes precedence over an alias.
  for (const base of families) {
    if (names.has(base) && !names.has(base + ' 1') && !names.has(base + ' #1'))
      names.set(base + ' 1', names.get(base))
  }
  for (const [key, id] of [...names]) {
    const parts = numbered.exec(key)
    if (!parts) continue
    const [, base, index] = parts
    for (const number of [index, '#' + index, spoken[index]]) {
      if (number && !names.has(base + ' ' + number)) names.set(base + ' ' + number, id)
    }
  }
  const choices = [...new Set(['everyone', ...names.keys()])]
    .sort((a, b) => b.length - a.length)
    .map((s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  const pattern = new RegExp(
    '(?<!\\S)(@?)(' + choices.join('|') + ')(?![\\p{L}\\p{M}\\p{N}_@-]|\\.\\p{L}|/\\S)',
    'gu',
  )
  return { names, families, pattern }
}

// A bare name needs to open a request. "Ari, help Bea" and "Ari and Bea,
// please help" are different, and "Ari said Bea finished" addresses neither.
const opening = /(?:^|[.!?;,:\n]|\b(?:and|then) ) *(?:(?:hey|hello|hi|please|and|then|also) |[-*•] )?$/
const join = /^ *(?:,|,? *(?:and|&)) *$/
const request = /^(?:[:–—-]|(?:(?:can|could|would|will|do|did|have|are) (?:you|u)|i (?:want|need) you|please|pls|thoughts|what|how|why)\b)/
const actions = new Set((
  'help edit clip cut trim make plan post publish schedule write draft design build prepare review check ' +
  'research find take handle work fix send give show tell update summarize analyze compare start finish ' +
  'stop run try export create reply look go'
).split(' '))

function addressed(text, members, outsiders) {
  const { names, families, pattern } = addresses([...members, ...outsiders])
  const eligible = new Set(members.map((m) => m.id))
  const mentioned = new Set()
  const assigned = new Set()
  let list = []
  let end = 0
  let all = false
  for (const match of text.matchAll(pattern)) {
    const [full, at, name] = match
    if (at && name === 'everyone') {
      all = true
      continue
    }
    const id = names.get(name)
    const after = text.slice(match.index + full.length)
    if (families.has(name) && /^ #?\d+\b/.test(after)) continue
    // A known nonmember or an ambiguous handle must not fall through to a lead.
    if (!eligible.has(id)) {
      if (at) return { ids: [], mode: 'direct' }
      continue
    }
    if (at) {
      mentioned.add(id)
      continue
    }
    if (!join.test(text.slice(end, match.index))) list = []
    if (!list.length && !opening.test(text.slice(Math.max(0, match.index - 40), match.index))) continue
    list.push(id)
    end = match.index + full.length
    const greeting = /^(?:(?:hi|hello|hey) )?$/.test(text.slice(0, match.index)) && /^[!?]*$/.test(after)
    const task = after.replace(/^ *,? */, '')
    if (request.test(task) || actions.has(task.match(/^\w+/)?.[0]) || greeting) {
      for (const target of list) assigned.add(target)
      list = []
    }
  }
  if (all) return { ids: [...eligible], mode: 'all' }
  const chosen = mentioned.size ? mentioned : assigned
  if (chosen.size) return { ids: members.filter((m) => chosen.has(m.id)).map((m) => m.id), mode: 'direct' }
  // References and unknown handles aren't evidence of a bot's specialty.
  const task = text.replace(pattern, (full, at, name, index) => {
    // "Research this topic" can be a task even in a team with a bot called Research.
    return !at && !index && actions.has(name) ? name : ' '
  })
  return { task: task.replace(/@\S+/g, ' ').trim() }
}

// Match the action before the subject, e.g. scheduling a clip vs cutting one.
const specialties = [
  [
    /\b(?:post|publish|crosspost|posting|publishing|schedul(?:e|ing) (?:\w+ ){0,3}(?:clips?|reels?|posts?|videos?))\b/,
    /\b(?:social|publisher|posting|publishing)\b/,
  ],
  [
    /\b(?:clips?|clipping|cuts?|cutting|trim|trimming|edit|editing|shorts|reels?|footage|timecodes?)\b/,
    /\b(?:edit(?:or|ing)?|clip(?:s|per|ping)?|cuts?|post-production)\b/,
  ],
  [/\b(?:research|investigate|sources?|fact[ -]check|verify)\b/, /\b(?:research(?:er)?|investigate|sources?)\b/],
  [/\b(?:write|rewrite|draft|copywriting|script|blog|newsletter)\b/, /\b(?:write|writer|writing|copywriter|copywriting|drafts?)\b/],
  [/\b(?:analyze|analyse|metrics|trends|analytics|data)\b/, /\b(?:analyst|analytics|metrics|data)\b/],
  [/\b(?:design|logo|thumbnail|graphics?|illustration)\b/, /\b(?:design(?:er)?|graphics?|illustrat(?:or|ion))\b/],
  [/\b(?:code|debug|bug|software|engineering)\b/, /\b(?:developer|engineer(?:ing)?|code|cto)\b/],
  [/\b(?:budget|finance|financial|cash flow|forecast)\b/, /\b(?:finance|financial|accountant|cfo)\b/],
  [/\b(?:strategy|strategic|content plan|editorial calendar)\b/, /\b(?:strategist|strategy|strategic)\b/],
  [/\b(?:social|instagram|tiktok|linkedin|captions?)\b/, /\bsocial\b/],
  [/\bvideos?\b/, /\b(?:video|editor)\b/],
]
const words = (s) => new Set(s.match(/[\p{L}\p{M}]{4,}/gu) ?? [])
const filler = new Set('please this that they your from with have want need should would could about here what when where help team everyone'.split(' '))
const specialty = (text) => specialties.find(([intent]) => intent.test(text))?.[1]
function relevance(text, skill = specialty(text)) {
  const terms = [...words(text)].filter((word) => !filler.has(word))
  return ({ role, brief, label, profile }) => {
    const match = skill?.test(role) ? 8 : skill?.test(brief) ? 4 : 0
    const overlap = (set) => terms.filter((term) => set.has(term)).length
    return match + Math.min(3, overlap(label)) + Math.min(3, overlap(profile)) / 4
  }
}

const continuation = /^(?:yes|yeah|yep|ok|okay|no|sure|thanks|great|perfect|approved|go ahead|go on|continue|proceed|do it|keep going|try again|sounds good|one more|another|same|why|what else|make (?:it|that|them)|can you (?:also|redo|change))\b/

export function groupRoute(text, members, { title = '', recentBotId, replyBotId, outsiders = [] } = {}) {
  if (!members.length) return { ids: [], mode: 'lead' }
  const route = addressed(ownWords(text), members, outsiders)
  if (route.ids) return route
  if (members.some((m) => m.id === replyBotId)) return { ids: [replyBotId], mode: 'direct' }
  const skill = specialty(route.task)
  const follows = !skill && route.task.length <= 100 && continuation.test(route.task)
  if (follows && members.some((m) => m.id === recentBotId))
    return { ids: [recentBotId], mode: 'lead' }

  const task = relevance(route.task, skill)
  const topic = relevance(normalize(title))
  let best
  for (const member of members) {
    const name = normalize(member.name)
    const role = name + ' ' + normalize(member.roleTitle ?? '')
    const brief = normalize(member.instructions ?? '')
    const specialist = { role, brief, label: words(role), profile: words(brief) }
    // Title only breaks ties. Among equally relevant numbered specialists,
    // prefer the first of that series. Otherwise preserve the group order.
    const score = task(specialist) + topic(specialist) / 100
    const [, family = name, index = '1'] = numbered.exec(name) ?? []
    const earlier = score > 0 && family === best?.family && Number(index) < best.index
    if (!best || score > best.score || (score === best.score && earlier))
      best = { id: member.id, score, family, index: Number(index) }
  }
  return { ids: [best.id], mode: 'lead' }
}

export function selectGroupRecipients(text, members, options) {
  return groupRoute(text, members, options).ids
}
