// What a bot may do to the team, read from the owner's own words, and how a
// routine's schedule is said to him.
import { describe } from './cron.mjs'

const longest = 500
// Anywhere in the message, one of these means it is not a plain order yet.
const doubt = /n't\b|\b(?:dont|not|never|no|nvm|if|unless|until|when|once|after|before|wait|hold|stop|cancel|should|shall|maybe|might|say|says|said|wrote|writes|draft|example)\b|:[ \t]*(?:\n|$)/
const swearing = /\b(?:fucking|fuckin|freaking|goddamn|damn)\b ?/g
const lead = "(?:(?:please|pls|ok|okay|yes|yeah|yep|sure|alright|now|also|just|and|then|so|hey|yo|bro|dude|man|go ahead and|go|i want you to|i need you to|i'd like you to|i told you to|you can|you need to|let's)[ ,]+)*"
const request = '(?:(?:can|could|will|would) (?:you|u) )?'
const one = '(?:(?:the|my|our) )?(?:(?:bot|agent) (?:(?:named|called) )?)?@?§\\d+§(?: (?:bot|agent))?'
const many = `${one}(?:(?: ?, ?(?:and )?| and | & )${one})*`
const tail = '(?:[ ,]+(?:please|pls|right now|now|today|already|too|also|bro|man|dude|thanks|thank you|asap|for me|for good|completely|entirely|permanently|from the team|from my team|from the roster|from rgos))*'
const order = new RegExp(`^${lead}(${request})${lead}(?:delete|remove|get rid of) (${many})${tail}$`)
const escaped = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

// The bots the owner's message orders deleting, by name. It leans shut, like
// handover.mjs: a sentence counts only when all of it is the order. A question,
// a condition, quoted words, "don't" or a bare mention name nobody.
export function deletes(text, names) {
  const found = new Set()
  if (typeof text !== 'string' || text.length > longest) return found
  let clean = text
    .replace(/[’‘]/g, "'")
    .replace(/```[\s\S]*?```|`[^`]*`|“[^”]*”|"[^"]*"|«[^»]*»/g, ' quoted ')
    .replace(/^[ \t]*>[^\n]*/gm, ' quoted ')
    .replace(/(^|[\s(:])'[^\n]*?'(?![\p{L}\p{N}])/gmu, '$1 quoted ')
    .replace(/§/g, ' ')
    .toLowerCase()
  // A quote left open, or code left unclosed.
  if (/["“”`«»]/.test(clean)) return found
  clean = clean.replace(swearing, '').replace(/[ \t]+/g, ' ')
  // Longest first, so "Engineer 2" is never read as "Engineer".
  for (const [name, i] of names.map((name, i) => [name.toLowerCase(), i]).sort((a, b) => b[0].length - a[0].length))
    clean = clean.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped(name)}(?![\\p{L}\\p{N}]|'s)`, 'gu'), `§${i}§`)
  if (doubt.test(clean)) return found
  for (const [sentence, end] of clean.matchAll(/[^.!?;\n]+([.!?;]*)/g)) {
    const words = sentence
      .slice(0, sentence.length - end.length)
      .trim()
      // The bot he is talking to: "@CEO delete …" or "CEO, delete …".
      .replace(/^(?:@§\d+§[,:]? |§\d+§ ?[,:] ?)/, '')
    const match = order.exec(words)
    // "Delete EVA?" asks. "Can you delete EVA?" orders.
    if (!match || (end.includes('?') && !match[1])) continue
    for (const [, i] of match[2].matchAll(/§(\d+)§/g)) found.add(names[i])
  }
  return found
}

// Does the owner's message order switching on this bot's routine? Leans shut the
// same way: the sentence must be that order, naming the bot, the routine by its
// title, or all routines. "Don't turn on Sales", a question or a bare mention is no.
const on = new RegExp(
  `^${lead}(${request})${lead}(?:(?:turn|switch) (?:back )?on|resume|restart|start|enable|unpause|activate|reactivate|re-enable) (.+?)(?: again)?${tail}$`,
)
const onAfter = new RegExp(`^${lead}(${request})${lead}(?:turn|switch) (.+?) (?:back )?on(?: again)?${tail}$`)
const all = /^(?:all|every|each)(?: of)?(?: the| my| our)? routines?$/
export function switchesOn(text, bot, title, names) {
  if (typeof text !== 'string' || text.length > longest) return false
  let clean = text
    .replace(/[’‘]/g, "'")
    .replace(/```[\s\S]*?```|`[^`]*`|“[^”]*”|"[^"]*"|«[^»]*»/g, ' quoted ')
    .replace(/^[ \t]*>[^\n]*/gm, ' quoted ')
    .replace(/[§¤]/g, ' ')
    .toLowerCase()
  if (/["“”`«»]/.test(clean)) return false
  clean = clean.replace(swearing, '').replace(/[ \t]+/g, ' ')
  const named = String(title ?? '').trim().replace(/[’‘]/g, "'").toLowerCase()
  if (named.length >= 3) clean = clean.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped(named)}(?![\\p{L}\\p{N}])`, 'gu'), '¤')
  const mine = names.indexOf(bot)
  for (const [name, i] of names.map((name, i) => [name.toLowerCase(), i]).sort((a, b) => b[0].length - a[0].length))
    clean = clean.replace(new RegExp(`(?<![\\p{L}\\p{N}])${escaped(name)}(?![\\p{L}\\p{N}])`, 'gu'), `§${i}§`)
  if (doubt.test(clean)) return false
  const own = `(?:the |my |our )?§${mine}§(?:'s|')?`
  // The bot alone, its routine by title, or its "… routine". "Start the Sales report" names no routine.
  const noun = '(?:routines?|schedules?|checks?)'
  const what = new RegExp(
    // One other word may stand only before "routine": "Sales's morning routine", never "the Sales credit check".
    `^(?:${own}(?: ¤)?(?: ${noun})?|${own}(?: [a-z0-9-]+)? routines?|(?:the |my |our )?(?:${own} )?¤(?: ${noun})?|(?:the |all |all the |all of the )?routines? (?:for|of) ${own})$`,
  )
  for (const [sentence, end] of clean.matchAll(/[^.!?;\n]+([.!?;]*)/g)) {
    const words = sentence.slice(0, sentence.length - end.length).trim().replace(/^(?:@§\d+§[,:]? |§\d+§ ?[,:] ?)/, '')
    const match = on.exec(words) ?? onAfter.exec(words)
    if (!match || (end.includes('?') && !match[1])) continue
    const object = match[2].trim()
    if (all.test(object) || what.test(object)) return true
  }
  return false
}

const weekdays = 'Sunday Monday Tuesday Wednesday Thursday Friday Saturday'.split(' ')

// A routine from routines.list(), in words.
export function when(routine) {
  const { frequency, time, cron, everyMinutes, date, weekday, weekdays: days, timezone } = routine
  if (frequency === 'webhook') return 'When its webhook is called'
  if (frequency === 'interval') return `Every ${everyMinutes} minutes`
  let words
  if (frequency === 'cron') {
    words = describe(cron)
    if (words.startsWith('Custom schedule')) return `Cron ${cron} (${timezone})`
  } else if (frequency === 'once') words = `Once on ${date} at ${time}`
  else if (frequency === 'daily') words = `Every day at ${time}`
  else if (frequency === 'weekdays') words = `Weekdays at ${time}`
  else if (frequency === 'weekly') words = `Every ${weekdays[weekday]} at ${time}`
  else words = `Every ${(days ?? []).map((day) => weekdays[day]).join(', ')} at ${time}`
  return `${words} (${timezone})`
}
