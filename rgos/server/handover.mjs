// Which teammates the owner told a bot to message. A written rule was not
// enough: asked for a plan, a bot still messaged three teammates. So the
// ask_teammate tool opens only for the names the owner's own words hand work to.
// The model still has to want to send something, so this is the second key.
//
// It leans shut. A sentence counts when it is one of a few plain orders ("tell
// EVA to …"), and it gives one order: the rest is what the teammate should do.
// When it stays shut by mistake the bot asks "Want me to tell NAME to …?", and
// a yes opens exactly that. Opening by mistake would message people unasked.
// Words are read once, left to right.
const longest = 20000
const set = (words) => new Set(words.split(' '))
const phrases = (text) => text.split('|').map((phrase) => phrase.split(' ')).sort((a, b) => b.length - a.length)

const numbers = { two: '2', three: '3', four: '4', five: '5', six: '6' }
const vague = set('client content media social the team bot agent')
const small = set('only just both the my our your fucking damn goddamn')
const joins = set(', and & plus')
const pronouns = set("them him her 'em")
const crowds = phrases(
  'team|whole team|entire team|rest of the team|everyone|everybody|all bots|all agents|all teammates|all the bots|all the agents|all of the bots|all of the agents|' +
    'all my bots|all my agents|every bot|every agent|each bot|each agent|bots|agents|teammates|other bots|other agents|all the other bots|all the other agents',
)
const leads = phrases(
  "please|pls|just|also|now|then|so|and|ok|okay|yes|yeah|yep|sure|hey|yo|bro|dude|man|alright|all right|obviously|-|•|cool|great|perfect|first|next|finally|you can|you'll|you will|fucking|fuckin|freaking|god|jesus|christ|ffs|damn|dammit|goddamn|bruh|well|seriously|literally|come on|for fuck's sake|for fucks sake|" +
    "go ahead and|go and|go|basically|honestly|look|listen|let's|i need you to|i want you to|i'd like you to|you need to|make sure you|make sure to|be sure to|don't forget to|do not forget to",
)
const requests = phrases("can you|could you|would you|will you|can u|could u|why don't you")
const offers = phrases('want me to|do you want me to|should i|shall i|would you like me to|okay if i|ok if i')
const says = set('tell ask message msg mesage dm ping notify inform instruct brief wake')
const pairs = phrases('check with|talk to|talk with|speak to|speak with|coordinate with|work with|follow up with|reach out to|delegate to|loop in|bring in|forward to|hand over to|hand off to')
const passes = set('give send assign hand pass forward delegate relay')
const objects = set('it this that these those them everything the a an my our')
const handed = set('it this that these those them the my our')
// What may follow the names. "Tell Sales apart", "ask the team at FedEx" and "message Rachel left" may not.
const follows = set(
  "instead to not that about for what what's when which how if whether where why who , : i i'm i'll i've we we're we'll he she it it's they the my our this these those please now right today tomorrow tonight asap again too only then already bro man dude god",
)
const works = set(
  'add analyze answer book build buy call change check clean compare connect create delete deploy design do download draft edit figure find finish fix get go grab handle help launch list load look make move open pause pay plan post ' +
    'prepare publish pull put record remove reply report research resume review run save schedule send set start stop summarize switch take test try turn update upload use write',
)
const negations = set("don't never without shouldn't stop quit not")
const contacts = set('message messaging msg dm contact contacting tell telling ask asking ping pinging notify notifying involve involving include including bother bothering text texting email emailing wake waking send sending execute do')
const nobody = set('anyone anybody nobody anything it this that either everyone everybody them')
const reported = set('said says saying told asked asks wrote writes mentioned thinks wants wanted suggested reads')
const waits = set('if when once after before until unless while')
const consents = set('approve confirm say give ok okay sign decide agree')
// Words that turn what follows into somebody's text or a list, not an order.
const papers = set('draft proofread rewrite rephrase reword translate transcript checklist snippet template example agenda reminder ticket script spanish wording words plan option options said saying reads')
const agrees = phrases("yes|yeah|yep|yup|ya|ok|okay|sure|go|go ahead|go for it|do it|do that|do so|please do|sounds good|perfect|approved|let's do it|let's go|make it happen|proceed|absolutely|definitely")
const polite = set('please now bro man today thanks then both ,')
const drops = phrases("never mind|nevermind|forget it|forget that|forget about it|scratch that|cancel it|cancel that|hold off|hold on|no wait|not yet|changed my mind|second thought|i mean|check with me|ask me first|run it by me|show me first")
const looks = phrases('how would|how does|does this|is this')
const corrects = set('no nope nah actually wait only just instead sorry correction not leave')
// A correction that opens a sentence is part of how he gives the order: "no wait, ask Bea".
const redirects = phrases("no wait|no|nope|nah|wait|actually|actualy|hold on|hang on|scratch that|never mind|nevermind|nvm|forget that|forget it|instead|fuck that|fuck no|on second thought|i changed my mind|changed my mind")
const swearing = set('fuck wtf shit ugh lol')
// These keep whoever the last order named: "tell Bea to post. wait, tell her to hold it".
const soft = new Set(['said', 'no wait', 'wait', 'actually', 'actualy', 'hold on', 'hang on'])
// After an order, these take it back.
const retracts = phrases("no no|no don't|no i'll|no i will|wait no|wait actually|wait i'll|actually no|actually nah|actually don't|actually i'll|actually i will|actually let me|actually wait|nah|nope|jk|just kidding")
const filler = set('bro man dude please pls fuck lol , no nah jk')
const asides = set('with about for on it this that yet')
// "Ask Bea before you post" orders the bot's own steps. "Before I …" waits for him.
const times = set('morning evening meeting anything everything thing')
const doubts = set("not no don't never without wait hold draft review before until unless only keep but actually first cancel stop if instead except can i'll see")

// Lower case words and marks. Quoted text is somebody's words, not an order.
function words(text) {
  const clean = String(text ?? '')
    .replace(/```[^`]*```|`[^`]*`|“[^”]*”|"[^"]*"/g, ' … ')
    .replace(/^[ \t]*>[^\n]*/gm, ' … ')
    .replace(/[’‘]/g, "'")
    .replace(/[*_]/g, '')
    .toLowerCase()
  const list = []
  for (const [word] of clean.matchAll(/[.!?;:,…\n]|[^\s.!?;:,…]+/g)) {
    const last = list.at(-1)
    if (word === '\n' && negations.has(last)) continue
    if (word === 't' && ['don', 'can', 'won', 'shouldn'].includes(last)) list[list.length - 1] = last + "'t"
    else if (word === 'dont') list.push("don't")
    else if (word === 'not' && (last === 'do' || last === 'does')) list[list.length - 1] = "don't"
    else list.push(word)
  }
  return list
}
function sentences(list) {
  const result = []
  let now = []
  const close = (word) => {
    if (now.length) result.push({ list: now, question: word === '?', heading: now.at(-1) === ':' })
    else if (word === '?' && result.length) result.at(-1).question = true
    now = []
  }
  for (const word of list) {
    if ('.!?;\n…'.includes(word)) close(word)
    else now.push(word)
  }
  close()
  return result
}
const starts = (list, at, phrase) => phrase.every((word, i) => list[at + i] === word)
const take = (list, at, options) => options.find((phrase) => starts(list, at, phrase))?.length ?? 0
const drop = (list) => list.some((_, i) => take(list, i, drops))
// "I said ask Bea", "like I told you, message Bea": his own order, said again.
function repeats(list, at) {
  let i = at + (['like', 'as'].includes(list[at]) ? 1 : 0)
  if (list[i++] !== 'i') return 0
  while (['literally', 'just', 'already', 'fucking', 'fuckin'].includes(list[i])) i++
  if (list[i] === 'said') i++
  else if (list[i] === 'told' && ['you', 'u', 'ya'].includes(list[i + 1])) i += 2
  else return 0
  return i + (list[i] === 'to' ? 1 : 0) - at
}
// The corrections a sentence opens with, who it turns down on the way, and where
// the words after all that begin.
function opens(list, read) {
  const said = []
  const refused = []
  let at = 0
  while (at < list.length) {
    const no = read.refusal(list, at)
    if (no) {
      refused.push(...no.ids)
      at = no.next
      continue
    }
    const again = repeats(list, at)
    if (again) {
      said.push('said')
      at += again
      continue
    }
    const word = take(list, at, redirects)
    if (word) said.push(list.slice(at, at + word).join(' '))
    const step = word || take(list, at, leads) || (list[at] === ',' || swearing.has(list[at]) ? 1 : 0)
    if (!step) break
    at += step
  }
  return { said, refused, at }
}
// "…, actually no", "… wait no", "…, no, I'll do it". "Tell Bea to wait" and "no rush" are not.
function takenBack(list, from) {
  return list.some((word, i) => {
    if (i < from) return false
    const apart = !i || list[i - 1] === ',' || list[i - 1] === 'but'
    const rest = list.slice(i).filter((next) => next !== ',')
    const alone = rest.slice(1).every((next) => filler.has(next))
    if (alone && (word === 'nah' || word === 'nvm' || (apart && ['no', 'wait', 'actually'].includes(word)))) return true
    const length = take(rest, 0, retracts)
    if (length && (apart || rest.slice(length).every((next) => filler.has(next)) || says.has(rest[length]))) return true
    return apart && ['no', 'wait', 'actually'].includes(word) && says.has(rest[1])
  })
}

function reader(roster, members) {
  const spelled = roster.map(({ id, name }) => ({ id, name: words(name).map((word) => (word === '&' ? 'and' : word)) })).filter((bot) => bot.name.length)
  const known = []
  for (const { id, name } of spelled) {
    known.push({ id, name })
    // "Finance" is enough for Finance & Legal, but not a word that says little.
    const [word] = name
    if (name.length > 1 && word.length > 2 && !vague.has(word) && spelled.filter((bot) => bot.name[0] === word).length === 1)
      known.push({ id, name: [word] })
  }
  known.sort((a, b) => b.name.length - a.name.length)
  const digit = (word) => numbers[word] ?? word?.replace(/^#(?=\d)/, '')
  const same = (said, word, i) => (i ? said : said?.replace(/^@/, '')) === word || (said === '&' && word === 'and') || (/^\d$/.test(word) && digit(said) === word)
  function person(list, at) {
    const bot = known.find(({ name }) => name.every((word, i) => same(list[at + i], word, i)))
    if (!bot) return
    const next = at + bot.name.length
    // "Engineer 3" is nobody, not Engineer 2.
    return /^\d+$/.test(digit(list[next]) ?? '') ? undefined : { id: bot.id, next }
  }

  // "Rachel, Sales and the CTO", "the whole team except EVA", "her". Stops at the first other word.
  function recipients(list, at, nested) {
    const found = { ids: new Set(), not: new Set(), crowd: false, they: false, next: at }
    for (let i = at, any = false; ; any = true) {
      if (any) {
        if (!joins.has(list[i])) break
        while (joins.has(list[i])) i++
      }
      for (let n = 0; n < 3 && small.has(list[i]); n++) i++
      if (['bot', 'agent'].includes(list[i]) && ['named', 'called'].includes(list[i + 1])) i += 2
      if (['teammate', 'colleague'].includes(list[i]) && person(list, i + 1)) i++
      const someone = person(list, i)
      const crowd = !someone && take(list, i, crowds)
      if (someone) found.ids.add(someone.id)
      else if (crowd) found.crowd = true
      else if (pronouns.has(list[i])) found.they = true
      else break
      i = found.next = someone ? someone.next : i + (crowd || 1)
    }
    if (found.next === at) return
    const gap = list[found.next] === ',' ? 1 : 0
    if (!nested && ['except', 'excluding'].includes(list[found.next + gap])) {
      const start = found.next + gap + 1
      const out = recipients(list, start + (list[start] === 'for' ? 1 : 0), true)
      if (!out) return
      found.not = out.ids
      found.next = out.next
    }
    // "Everyone in this chat" is the group, and nobody else in a direct chat.
    if (members && found.crowd && list[found.next] === 'here') found.next++
    if (members && found.crowd && list[found.next] === 'in' && /^(?:chat|group|room|thread)$/.test(list[found.next + 2])) found.next += 3
    return found
  }
  // "Don't ask Bea, …" and "not Bea, …": one teammate turned down before an order.
  function refusal(list, at) {
    const verb = list[at] === "don't" && contacts.has(list[at + 1])
    if (!verb && list[at] !== 'not') return
    const to = recipients(list, at + (verb ? 2 : 1))
    if (!to || to.crowd || to.they) return
    let i = to.next
    while (asides.has(list[i])) i++
    return list[i] === ',' ? { ids: to.ids, next: i + 1 } : undefined
  }
  // "Message Sales and tell them to switch", "give it to the CEO and see what is
  // missing" go on with the order. "Sales and Marketing" does not.
  const carries = (list, at) => (says.has(list[at]) && pronouns.has(list[at + 1])) || ['have', 'let', 'get'].includes(list[at]) && pronouns.has(list[at + 1]) || ['see', 'make', 'check', 'find'].includes(list[at])
  const clear = (list, to) => {
    const next = to && list[to.next]
    // "Ask Bea first" says what comes first. It is not doubt.
    if (next === 'first' || next === 'frist') {
      const then = list[to.next + 1]
      return then === undefined || follows.has(then) || ['and', 'before', 'thing'].includes(then) ? to : undefined
    }
    if (next === 'before') {
      const then = list[to.next + 1]
      return then === 'you' || (then?.endsWith('ing') && !times.has(then)) ? to : undefined
    }
    const on = next === 'and' && carries(list, to.next + 1)
    return to && (next === undefined || follows.has(next) || on) ? to : undefined
  }

  // An order at this place, or nothing.
  function order(list, at, question) {
    let asked = false
    for (let n = 0; n < 12; n++) {
      const request = take(list, at, requests)
      const lead = request || take(list, at, leads) || (list[at] === ',' ? 1 : 0)
      if (!lead) break
      asked ||= !!request
      at += lead
    }
    // "I think we should have the CTO build it" is how he decides. "We should tell them one day" is not.
    for (const [musing, verb] of [[['i', 'think', 'we', 'should'], 'have'], [['we', 'should'], 'have'], [['we', 'can'], 'have'], [['i', 'need', 'to'], 'get']])
      if (starts(list, at, musing) && list[at + musing.length] === verb) at += musing.length
    // "Or ask him" and "so just ask him" go on from his last message. Only for a pronoun, so "or tell Sales" stays as it was.
    let skip = at
    for (let step; (step = (opening.has(list[skip]) ? 1 : 0) || take(list, skip, leads)); ) skip += step
    if (skip > at && says.has(list[skip]) && pronouns.has(list[skip + 1])) at = skip
    const word = list[at]
    if (word?.startsWith('@')) {
      // "@Rachel please switch over", not "@Rachel hasn't replied".
      const to = recipients(list, at)
      if (!to || to.crowd || to.they) return
      let i = to.next + (list[to.next] === ',' ? 1 : 0)
      const polite = take(list, i, requests) || (['please', 'pls'].includes(list[i]) ? 1 : 0)
      i += polite
      return polite || works.has(list[i]) ? to : undefined
    }
    if (question && !asked) return
    const pair = take(list, at, pairs)
    if (says.has(word) || pair) return clear(list, recipients(list, at + (pair || 1)))
    if (['get', 'have', 'let', 'loop', 'bring'].includes(word)) {
      const to = recipients(list, at + 1)
      const next = to && list[to.next]
      if (word === 'get') return next === 'to' || (to && starts(list, to.next, ['up', 'to', 'date'])) ? to : undefined
      if (word === 'let') return next === 'know' ? to : undefined
      if (word !== 'have') return next === 'in' ? to : undefined
      // "Have the bots set it up yet" asks, whatever the punctuation.
      return works.has(next) && !to.crowd && !list.includes('yet') && !list.includes('already') ? to : undefined
    }
    // "Make sure all the bots have that."
    if (word === 'make' && list[at + 1] === 'sure') {
      const to = recipients(list, at + 2)
      // "… has access without messaging her" is the opposite.
      return to && ['have', 'has', 'know', 'knows'].includes(list[to.next]) && !list.slice(to.next).some((word) => negations.has(word)) ? to : undefined
    }
    if (!passes.has(word)) return
    // "Give Rachel the list" and "give the list to Rachel", with a short object.
    const straight = recipients(list, at + 1)
    if (straight && handed.has(list[straight.next])) return straight
    if (!objects.has(list[at + 1])) return
    for (let i = at + 2; i <= at + 6; i++) {
      if (list[i] !== 'to') continue
      const to = recipients(list, i + 1)
      return to && (!list[to.next] || /^(?:,|so|please|now|today|tomorrow|tonight|asap|right|first|frist|instead)$/.test(list[to.next]) || (list[to.next] === 'and' && carries(list, to.next + 1))) ? to : undefined
    }
  }
  function resolve(to, people) {
    const found = new Set(to.ids)
    if (to.crowd) for (const id of members ?? roster.map((bot) => bot.id)) found.add(id)
    if (to.they) for (const id of people) found.add(id)
    for (const id of to.not) found.delete(id)
    return found
  }

  // The one order a sentence gives, if it gives one: who, and which words it covers.
  function given({ list, question }, people) {
    const doing = works.has(list[take(list, 0, leads)])
    // "Only if I approve" is not yet.
    if (list.some((word, i) => waits.has(word) && list[i + 1] === 'i' && consents.has(list[i + 2])) || list.includes('confirm')) return
    let at = 0
    let shut = false
    for (let i = 0; i <= list.length; i++) {
      if (i === at) {
        const to = !shut && order(list, i, question)
        if (to) {
          const but = list.indexOf('but', to.next)
          return { ids: resolve(to, people), from: i, to: but < 0 ? list.length : but }
        }
      }
      const word = list[i]
      const own = ['i', 'we'].includes(list[i - 1])
      // What follows is a condition, a story or ruled out, until "but".
      if (word === 'but') shut = false
      else if (reported.has(word) || papers.has(word) || waits.has(word) || (negations.has(word) && !own && list[i + 1] !== 'forget')) shut = true
      // "I can't join, so tell …", "Get the numbers and tell …", "…, but tell …"
      if (word === 'but' || (word === 'so' && (says.has(list[i + 1]) || ['make', 'have', 'give', 'send'].includes(list[i + 1]))) || (word === ',' && ['so', 'just', 'please'].includes(list[i + 1])) || (['and', 'then'].includes(word) && doing)) at = i + 1
    }
  }

  // What the owner rules out, outside the order itself.
  function without(found, all, orders) {
    for (const [n, { list }] of all.entries()) {
      const mine = orders.get(n)
      if (drop(list)) return new Set()
      if (orders.size && n >= Math.min(...orders.keys()) && takenBack(list, mine ? mine.from + 1 : 0)) return new Set()
      if (!mine && orders.size && Math.min(...orders.keys()) < n && corrects.has(list[0])) return new Set()
      for (let i = 0; i < list.length; i++) {
        if (mine && i >= mine.from && i < mine.to) continue
        if (!negations.has(list[i]) || list[i + 1] === 'forget') continue
        for (let j = i + 1; j < Math.min(list.length, i + 10) && list[j] !== 'but'; j++) {
          if (list[j] === ',' && ['so', 'just', 'please'].includes(list[j + 1])) break
          if (!contacts.has(list[j])) continue
          const to = recipients(list, j + 1)
          if (to?.crowd || to?.they) return new Set()
          if (to) for (const id of to.ids) found.delete(id)
          const who = list.slice(j + 1, j + 5)
          if (!to && who.some((word, k) => (nobody.has(word) || /^(?:message|messages|msg|dm|dms)$/.test(word)) && who[k + 1] !== 'else')) return new Set()
          break
        }
      }
    }
    return found
  }
  // Every teammate a message names, wherever in it. Group words name nobody.
  function named(text, self) {
    const found = new Set()
    const list = words(text)
    for (let i = 0; i < list.length; i++) {
      const someone = person(list, i)
      if (!someone) continue
      found.add(someone.id)
      i = someone.next - 1
    }
    found.delete(self)
    return found
  }
  return { given, order, recipients, refusal, resolve, without, person, named }
}

// Who "him" is when this message and the last offer name nobody: the one
// teammate in the newest earlier message that names any, else in the reply.
// Two names there, or text too long to read whole, means nobody.
const ruledOut =
  /\b(?:not|never|no longer|stop|without|don['’]?t|doesn['’]?t|won['’]?t|shouldn['’]?t)\b[^.!?\n]{0,40}(?:\b(?:tell|ask|messag|msg|dm|ping|notif|inform|involv|contact|bother|loop|includ|bring)\w*|\btalk(?:ing)? to\b|\bgo(?:ing)? to\b)/i
// "Ask him" as the whole point of the message means the teammate just named.
// After "John called. Tell him no", or in "call the doctor and ask him", it is someone else.
const opening = set('or then so just please well okay ok and bro man ,')
function direct(list) {
  let at = 0
  for (let step; (step = (opening.has(list[at]) ? 1 : 0) || take(list, at, leads) || take(list, at, requests)); ) at += step
  return says.has(list[at]) && pronouns.has(list[at + 1])
}
// So do "leave Bea out of this" and "do it without Bea".
const leaves = set('leave leaving keep keeping cut count')
function leftOut(read, text) {
  const list = words(text)
  for (let i = 0; i < list.length; i++) {
    const someone = read.person(list, i)
    if (!someone) continue
    const lead = list.slice(Math.max(0, i - 3), i)
    if (lead.at(-1) === 'without' || (lead.at(-2) === 'without' && small.has(lead.at(-1)))) return true
    if (lead.some((word) => leaves.has(word)) && list.slice(someone.next, someone.next + 2).includes('out')) return true
    i = someone.next - 1
  }
  return false
}
function before(read, self, earlier, reply) {
  for (const text of [...earlier.toReversed(), reply]) {
    if (String(text ?? '').length > longest) break
    const found = read.named(text, self)
    // "Never message Bea again" names her to keep her out.
    if (found.size) return found.size === 1 && !ruledOut.test(String(text)) && !leftOut(read, text) ? found : new Set()
  }
  return new Set()
}

/**
 * @param text the owner's message, or the saved words of their routine
 * @param roster the whole team, the answering bot included
 * @param self id of the answering bot
 * @param reply what this bot last answered here, when the owner may be answering it
 * @param members bot ids of the group chat, where "everyone" means these
 * @param earlier the owner's previous messages in this chat, oldest first, for who "him" is
 */
export function handedTo(text, roster, self, reply = '', members, earlier = []) {
  const nothing = new Set()
  if (String(text ?? '').length > longest) return nothing
  const read = reader(roster, members)
  const all = sentences(words(text))
  let offered = offer(read, reply)
  // A message that names someone itself never borrows a name from before it.
  const antecedent = read.named(text, self).size ? nothing : before(read, self, earlier, reply)
  const orders = new Map()
  let found = new Set()
  // Where his last correction starts over, and the corrections that stood alone just before.
  let from = 0
  const heard = [...all]
  let pending = []
  for (const [n, sentence] of all.entries()) {
    const { said, refused, at } = opens(sentence.list, read)
    const corrections = [...pending, ...said]
    pending = at === sentence.list.length ? corrections : []
    const to = !pending.length && read.order(sentence.list, at, sentence.question)
    // "Ask Bea instead" turns down what came before, the same as "no, ask Bea".
    const instead = to && sentence.list[to.next] === 'instead'
    const rest = to && (corrections.length || instead || refused.length) ? { list: sentence.list.slice(at), question: sentence.question } : undefined
    const again = rest && (corrections.length || instead)
    // "Tell her" means whoever was just handed work, offered or last named, never a guess.
    let people = found.size ? found : offered.size ? offered : n === 0 && direct(sentence.list) ? antecedent : nothing
    if (again) {
      // "Him" is not someone he has just turned down.
      const turned = instead || corrections.some((word) => !soft.has(word))
      const declined = (instead || corrections.some((word) => word !== 'said' && !word.startsWith('actual'))) && [...antecedent].some((id) => offered.has(id))
      people = found.size ? (turned ? nothing : found) : direct(rest.list) && !declined ? antecedent : nothing
      // What came before is dropped: an offer, an earlier sentence.
      offered = nothing
      found = new Set()
      orders.clear()
      from = n
    }
    if (rest) {
      heard[n] = rest
      for (const id of refused) found.delete(id)
    }
    const mine = read.given(heard[n], people)
    if (mine) for (const id of refused) mine.ids.delete(id)
    if (mine) {
      orders.set(n - from, mine)
      for (const id of mine.ids) found.add(id)
    }
    // A heading, a draft or a story makes text of all that follows it.
    if (sentence.heading || (!mine && (take(sentence.list, 0, looks) || sentence.list.some((word) => papers.has(word))))) break
  }
  found = read.without(found, heard.slice(from), orders)
  found.delete(self)
  if (!found.size && !orders.size && offered.size) found = agreed(read, all, offered, self)
  found.delete(self)
  return found
}

// "Yes", "Go ahead, but not Sales" or "Yes. Only EVA." to an offer.
function agreed(read, all, offered, self) {
  const none = new Set()
  if (!all.length || all[0].question) return none
  const [{ list }, ...rest] = all
  const me = list[0].startsWith('@') && read.person(list, 0)
  let at = me && me.id === self ? me.next : 0
  while (polite.has(list[at])) at++
  if (!take(list, at, agrees)) return none
  for (let step; (step = take(list, at, agrees) || (polite.has(list[at]) ? 1 : 0)); ) at += step
  // What comes after a yes may name fewer people. Any doubt leaves it shut.
  let found = new Set(offered)
  for (const [n, words] of [list.slice(at), ...rest.map((sentence) => sentence.list)].entries()) {
    if (!words.length) continue
    const but = words[0] === 'but' ? 1 : 0
    const only = ['only', 'just'].includes(words[but])
    const limit = (only || ['not', 'except'].includes(words[but])) && read.recipients(words, but + 1)
    if (limit && limit.ids.size && limit.next === words.length) found = new Set([...found].filter((id) => limit.ids.has(id) === only))
    else if (!n || drop(words) || words.some((word, i) => doubts.has(word) || (word === 'leave' && read.recipients(words, i + 1)))) return none
  }
  return found
}

// The question a reply ends with, when it offers to message someone.
function offer(read, reply) {
  const last = sentences(words(String(reply ?? '').slice(-longest))).at(-1)
  if (!last?.question) return new Set()
  const at = last.list[0] === ',' ? 1 : 0
  const step = take(last.list, at, offers)
  const to = step && read.order(last.list, at + step, false)
  return to ? read.resolve(to, []) : new Set()
}
