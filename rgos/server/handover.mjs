// Which teammates the owner told a bot to message. A written rule was not
// enough: asked for a plan, a bot still messaged three teammates. So the
// ask_teammate tool opens only for the names the owner's own words hand work to.
// A lead handling group work has a separate, in-group-only permission below.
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
const corrects = set('no nope nah naw actually wait only just instead sorry correction not leave')
// A correction that opens a sentence is part of how he gives the order: "no wait, ask Bea".
const redirects = phrases("no wait|no|nope|nah|wait|actually|actualy|hold on|hang on|scratch that|never mind|nevermind|nvm|forget that|forget it|instead|fuck that|fuck no|on second thought|i changed my mind|changed my mind|naw|na|noo|nooo|omg no|um actually|oh wait|hmm no|but actually|or actually|or rather|rather|hold up|my bad|fuck it|screw that|never mind that|cancel that|no stop|correction|acutally")
const swearing = set('fuck wtf shit ugh lol omg um oh hmm sorry :')
// These keep whoever the last order named: "tell Bea to post. wait, tell her to hold it".
const soft = new Set(['said', 'no wait', 'wait', 'actually', 'actualy', 'hold on', 'hang on'])
// After an order, these take it back.
const retracts = phrases("no no|no don't|no i'll|no i will|wait no|wait actually|wait i'll|actually no|actually nah|actually don't|actually i'll|actually i will|actually let me|actually wait|nah|naw|nope|jk|just kidding")
const retractStarts = new Set(retracts.map(([first]) => first))
const filler = set('bro man dude please pls fuck lol , no nah jk')
const asides = set('with about for on it this that yet')
// "Ask Bea before you post" orders the bot's own steps. "Before I …" waits for him.
const times = set('morning evening meeting anything everything thing')
// A newer reading hears more of him than a plain order, so it stands on less:
// before it only short talk to the bot, after it only a tail known to be
// harmless. What is not on these lists shuts it.
const his = set("me my i i'm i've i'll im")
const approvals = set('ok okay yes approval approve review green or but unless if')
// "Before you send me anything" is the bot's own step. "Before you get my ok" waits for him.
const giving = set('send show post give tell message email')
function ownStep(list, at) {
  const comma = list.indexOf(',', at)
  const clause = list.slice(at + 1, comma < 0 ? list.length : comma)
  const [who, verb] = clause
  if (!(who === 'you' || who === 'we' || (who?.endsWith('ing') && !times.has(who)))) return false
  if (clause.some((word) => approvals.has(word))) return false
  return !clause.some((word) => his.has(word)) || (who === 'you' && giving.has(verb))
}
// What the teammate is to be told or asked. It is his words to them, not his doubt.
const topics = set("to about that what what's whats how whether where why who for of the my our this these those in know have has")
const telling = set('tell message msg mesage dm notify inform instruct brief let ping wake')
const toThem = set("i i'm i'll i've im we we're we'll he she it it's they don't you your")
const others = set('you she he they it the her')
function topic(list, at, tells) {
  const [word, then] = [list[at], list[at + 1]]
  if (topics.has(word) || wonders(list.slice(at, at + 3))) return true
  // A last "stop" or "dont" is no message to anyone.
  if (works.has(word)) return then !== undefined
  if (word === 'not') return then === 'to'
  if (word === 'if' || word === 'when') return others.has(then)
  return tells && toThem.has(word) && then !== undefined
}
// A wait he must lift is still his, however far into the message it sits: "… once
// you hear from me", "… when I tell you", "… ill do it". "When she's back" is hers.
const holding = set('if when once until unless after')
const waiters = set("i i've ive i'm im i'll we we've we're we'll")
const asking = set("what what's whats how whether why who where")
const mineNow = phrases("ill do it|i'll do it|i got it|ima do it|imma do it|or don't")
const idle = set('lol bro man dude haha')
// A wait on his signal: a waiting word, then within the clause his ok, his word
// or somebody's say-so. "When I'm back" and "after my call with Dan" are only
// when, and "not to post until friday" is what the teammate is told.
const waiting = phrases('if|when|once|until|till|after|unless|as soon as|the moment|not before')
const first = set("i i've ive i'm im i'll ill we we've we're we'll me my our us")
const signals = phrases(
  'ok|okay|oks|okays|okayed|k|go|go-ahead|green light|greenlight|thumbs up|nod|blessing|yes|word|say|said|say-so|sign-off|signoff|sign off|signed off|' +
    'approval|approve|approved|permission|confirm|confirmed|confirmation|review|reviewed|check|checked|look|looked|decide|decided|decision|' +
    'tell|told|text|texted|ping|pinged|message|messaged|call|called|let you know|get back to|got back to|hear from|heard from|hear back|reply|replied|answer|answered|talk|talked',
)
const fromHim = phrases(
  "you get my|you have my|you got my|you hear my|you've got my|you get it from me|you hear from me|you hear back from me|you get word from me|hear back from me",
)
const saySo = phrases(
  "says ok|says okay|says yes|says so|says go|say ok|say yes|say so|approves|approve|signs off|sign off|agrees|agree|confirms|greenlights|oks it|" +
    "gives the word|gives the signal|gives the go|gives go ahead|gives the go-ahead|gives the go ahead|gives the ok|gives the okay|gives an ok|gives the green light|gives a thumbs up|is fine with|is ok with|is okay with|is good with",
)
// "After the green light" and "once approved" need no "my" and no subject.
const theSignal = phrases('the green light|the greenlight|the go-ahead|the go ahead|the ok|the okay|the word|the signal|the approval|the sign-off|the go')
const done = phrases('approved|confirmed|cleared|signed off')
function onHisSignal(list) {
  return list.some((_, i) => {
    const length = take(list, i, waiting)
    if (!length) return false
    const comma = list.indexOf(',', i + length)
    const clause = list.slice(i + length, comma < 0 ? list.length : comma)
    const signal = clause.some((word, j) => {
      const said = take(clause, j, signals)
      // "My call with Dan" is on his calendar, and "go to" is a trip.
      return said > 0 && !(word === 'call' && clause[j + 1] === 'with') && !(word === 'go' && clause[j + 1] === 'to')
    })
    const named = clause.some((_, j) => {
      const said = take(clause, j, theSignal)
      return said > 0 && !['to', 'live'].includes(clause[j + said])
    })
    return named || take(clause, 0, done) > 0 || (signal && clause.some((word) => first.has(word))) || clause.some((_, j) => take(clause, j, fromHim) || take(clause, j, saySo))
  })
}
// "On my go", "pending approval": a wait with no waiting word.
const marks = ['go', 'signal', 'word', 'ok', 'okay', 'go-ahead', 'go ahead', 'green light', 'say', 'say-so', 'approval', 'nod', 'sign-off', 'blessing', 'permission']
const unworded = phrases(
  marks.flatMap((mark) => [`on my ${mark}`, `with my ${mark}`, `pending ${mark}`, `pending my ${mark}`, `pending the ${mark}`]).join('|'),
)
// "Ask Bea if I should …" is the question itself.
const wonders = (list) => list[0] === 'if' && ['i', 'we'].includes(list[1]) && ['should', 'can', 'could', 'need'].includes(list[2])
// In a plain order, "to …", "that …", "if she …" and his own plans are what the
// teammate gets. Returns where that ends, so a wait after a comma still counts.
function message(list, tells) {
  const [word, next] = list
  const theirs = ['she', 'he', 'they'].includes(next)
  const his =
    tells &&
    (["i", "i'm", "i'll"].includes(word) ||
      // "Tell Bea when I get back we go over it" goes on. "Tell Bea when I give the ok" waits.
      (word === 'when' && next === 'i' && list.slice(3).some((later) => later === 'we')))
  const told = word === 'to' || word === 'that' || (word === 'not' && next === 'to') || (word === 'if' && (theirs || next === 'i' || next === 'we')) || (word === 'when' && theirs)
  if (!told && !his) return 0
  const comma = list.indexOf(',')
  return comma < 0 ? list.length : comma + 1
}
function held(content) {
  let end = content.length
  while (end && idle.has(content[end - 1])) end--
  // "Tell Bea I got it" is the message itself. After something else it is him taking the job back.
  if (mineNow.some((phrase) => end > phrase.length && starts(content, end - phrase.length, phrase))) return true
  // "To call me when I'm back" and "what happens if I cancel" are hers to read.
  if (wonders(content) || asking.has(content[0]) || content[0] === 'to' || content[0] === 'not') return false
  return content.some((word, i) => holding.has(word) && waiters.has(content[i + 1]))
}
const tails = phrases(
  ",|ok|okay|pls|plz|please|lol|lmao|haha|thanks|thank you|thx|ty|now|right now|right away|rn|asap|today|tonight|tomorrow|already|again|too|also|as well|thing|real quick|quick|quickly|" +
    "bro|man|dude|bruh|goddamn|damn|dammit|fuck|fucking|ffs|jesus|christ|idiot|you idiot|dumbass|you dumbass|asshole|twice|for me|go|do it|about it|about that|so we know|so you know|" +
    "when you can|when you get a sec|when you get a chance|when you get a minute|no rush|no excuses|no exceptions|no bullshit|don't bother me|don't bother me with it|why didn't you|why didnt you|why haven't you|why havent you|" +
    "and tell me what she says|tell me what she says|and let me know|let me know|let me know when done|and let me know when done|and report back|report back|and get back to me|get back to me|" +
    "its urgent|it's urgent|it is urgent|i need it today|we need it|and you didnt|and you didn't|and you didnt do it|and you didn't do it",
)
// "… then post it": the bot's own next step.
const halts = set("not don't dont no never nothing stop cancel wait hold pause save first if unless when before or my i i'll ill")
function harmless(list) {
  for (let at = 0; at < list.length; ) {
    if ((list[at] === 'then' || list[at] === 'and') && at + 1 < list.length) {
      let i = at + 1
      if (list[i] === 'then') i++
      // "… then tell me when she answers" waits on her, not on him.
      const report = starts(list, i, ['tell', 'me']) || starts(list, i, ['let', 'me', 'know'])
      const own = report || (works.has(list[i]) && !halts.has(list[i]))
      if (own && !list.slice(i).some((word) => halts.has(word) && !(report && word === 'when'))) return true
    }
    const step = take(list, at, tails)
    if (!step) return false
    at += step
  }
  return true
}
// Nothing follows the order at this place but what he tells them and a harmless tail.
function stands(list, at, tells) {
  while (['first', 'frist', 'instead'].includes(list[at])) at++
  const own = list[at] === 'before' && ownStep(list, at)
  if (own || topic(list, at, tells)) {
    const comma = list.indexOf(',', at)
    const end = comma < 0 ? list.length : comma
    if (!own && held(list.slice(at, end))) return false
    at = end
  }
  return harmless(list.slice(at))
}
// What may come before: an order, an answer, a hold on someone or a complaint.
// "Got this text." and "Bob texted." are none of these.
const chatter = set("no nope nah naw wait actually ok okay yes yeah forget that it never mind nevermind nvm scratch cancel stop hold on up shit fuck fucking bro man dude wtf ugh omg um oh hmm just lol damn goddamn sorry my bad i changed , what did say")
const complaints = set('useless wrong behind slow broken dumb stupid sucks terrible worthless late')
// Words that point at a text he has in front of him, not at the bot.
const shown = phrases(
  "this text|this email|this message|this post|this dm|this note|this from|this is from|this is what|this is a|this came|got this|got a|here's|heres|here is|" +
    'pasting|pasted|from|sends|sent|read|reading|listen|words|text|email',
)
const quoting = phrases('this is what|this is from|this came')
function talk(read, { list, question }) {
  const pasted = list.some((_, i) => take(list, i, shown))
  // "Tell EVA this is what Bob sent." hands over what follows.
  if (list.some((_, i) => take(list, i, quoting))) return false
  if (read.order(list, opens(list, read).at, question)) return !list.some((word) => waits.has(word))
  if (list.every((word) => chatter.has(word))) return true
  if (pasted) return false
  if (negations.has(list[0])) return !list.some((word) => waits.has(word) || his.has(word) || word === 'yet')
  return list.length <= 8 && !list.includes('message') && list.some((word) => complaints.has(word)) && !list.some((word) => reported.has(word))
}
// A plain order is taken back only by what his last clause says.
const takeaways = new Set(
  "don't|stop|cancel|never|or not|or don't|i'll do it|ill do it|leave it|skip it|drop it|forget it|no|nah|naw|nope|nvm|never mind|actually no|jk|abort|or nah|nobody|not|psych|don't bother|wait don't|im joking|i'm joking|just kidding|kidding|i got it|don't worry about it|let me do it|hmm no".split('|'),
)
function pulled(list) {
  const clause = list.slice(list.lastIndexOf(',') + 1).filter((word) => !['that', 'bro', 'man', 'dude', 'haha'].includes(word))
  return takeaways.has(clause.join(' ')) || ['lol no', 'lol jk'].includes(list.slice(-2).join(' '))
}
// Said after the order, and no part of it: cut so a newer reading can see past it.
const asideEnds = phrases("goddamn|you idiot|idiot|dumbass|twice|ok|okay|pls|lol|real quick|so we know|as well|and you didnt|and you didn't|and you didnt do it|and you didn't do it")
function trim(list) {
  let end = list.length
  for (let cut = true; cut; ) {
    cut = false
    for (const phrase of asideEnds)
      if (end > phrase.length && starts(list, end - phrase.length, phrase)) {
        end -= phrase.length
        if (list[end - 1] === ',') end--
        cut = true
        break
      }
  }
  return end === list.length ? list : list.slice(0, end)
}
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
const again = phrases('i said|i said to|i told you|i told you to|i told u|i told u to|i told ya to|i asked you to|i asked u to|told you to|told u to|i meant|i meant to|i mean')
function repeats(list, at) {
  let i = at + (['like', 'as'].includes(list[at]) ? 1 : 0)
  if (list[i] !== 'i' && list[i] !== 'told') return 0
  const words = []
  for (let j = i; words.length < 5 && j < list.length; j++) if (!['literally', 'just', 'already', 'fucking', 'fuckin'].includes(list[j])) words.push([list[j], j])
  const length = take(words.map(([word]) => word), 0, again)
  return length ? words[length - 1][1] + 1 - at : 0
}
// The corrections a sentence opens with, who it turns down on the way, and where
// the words after all that begin.
function opens(list, read) {
  const said = []
  const refused = []
  let swapped = false
  let at = 0
  while (at < list.length) {
    const no = read.refusal(list, at)
    if (no) {
      swapped = true
      refused.push(...no.ids)
      at = no.next
      continue
    }
    const repeated = repeats(list, at)
    // "I said no ask Bea" may well mean don't.
    if (repeated && list[at + repeated] === 'no' && list[at + repeated + 1] !== ',') break
    if (repeated) {
      said.push('said')
      at += repeated
      continue
    }
    const word = take(list, at, redirects)
    if (word) said.push(list.slice(at, at + word).join(' '))
    const step = word || take(list, at, leads) || (list[at] === ',' || swearing.has(list[at]) ? 1 : 0)
    if (!step) break
    at += step
  }
  return { said, refused, swapped, at }
}
// "…, actually no", "… wait no", "…, no, I'll do it". "Tell Bea to wait" and "no rush" are not.
function takenBack(list, from) {
  // Where the last word that says something is, so each place is looked at once.
  const last = list.findLastIndex((word) => !filler.has(word))
  return list.some((word, i) => {
    if (i < from || (!retractStarts.has(word) && !['no', 'wait', 'actually', 'nvm'].includes(word))) return false
    const apart = !i || list[i - 1] === ',' || list[i - 1] === 'but'
    if (last <= i && (word === 'nah' || word === 'nvm' || (apart && ['no', 'wait', 'actually'].includes(word)))) return true
    // A few words and where each sits, commas left out.
    const rest = []
    const places = []
    for (let j = i; rest.length < 5 && j < list.length; j++)
      if (list[j] !== ',') {
        rest.push(list[j])
        places.push(j)
      }
    const length = take(rest, 0, retracts)
    if (length && (apart || last <= places[length - 1] || says.has(rest[length]))) return true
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
    const verb = ["don't", 'stop'].includes(list[at]) && contacts.has(list[at + 1])
    if (!verb && list[at] !== 'not') return
    const start = at + (verb ? 2 : 1)
    const to = list[start] === 'me' ? { ids: new Set(), next: start + 1 } : recipients(list, start)
    if (!to || to.crowd || to.they) return
    let i = to.next
    while (asides.has(list[i])) i++
    if (list[i] === ',') return { ids: to.ids, next: i + 1 }
    return says.has(list[i]) || take(list, i, pairs) ? { ids: to.ids, next: i } : undefined
  }
  // "Message Sales and tell them to switch", "give it to the CEO and see what is
  // missing" go on with the order. "Sales and Marketing" does not.
  const carries = (list, at) => (says.has(list[at]) && pronouns.has(list[at + 1])) || ['have', 'let', 'get'].includes(list[at]) && pronouns.has(list[at + 1]) || ['see', 'make', 'check', 'find'].includes(list[at])
  const clear = (list, to) => {
    const next = to && list[to.next]
    // What only a newer reading hears is marked, and has to pass doubted().
    const late = () => Object.assign(to, { late: true })
    // "Ask Bea first" says what comes first. It is not doubt.
    if (next === 'first' || next === 'frist') {
      const then = list[to.next + 1]
      return then === undefined || follows.has(then) || ['and', 'before', 'thing'].includes(then) ? late() : undefined
    }
    if (next === 'before') {
      const then = list[to.next + 1]
      // "Before I …", "before getting my ok" wait for him.
      return ownStep(list, to.next) ? late() : undefined
    }
    if (next === 'instead') return late()
    // "Tell Bea don't worry" are his words to her. "Ask Bea dont" takes it back.
    if (next === "don't") {
      const then = list[to.next + 1]
      return (works.has(then) || ['worry', 'forget', 'be', 'reply', 'touch', 'wait', 'stop'].includes(then)) && list.slice(0, to.next).some((word) => telling.has(word)) ? late() : undefined
    }
    const on = next === 'and' && carries(list, to.next + 1)
    if (!on && ['and', 'its', "it's", 'let'].includes(next) && harmless(list.slice(to.next))) return late()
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
      if (/^(?:first|frist|instead)$/.test(list[to?.next])) return Object.assign(to, { late: true })
      return to && (!list[to.next] || /^(?:,|so|please|now|today|tomorrow|tonight|asap|right)$/.test(list[to.next]) || (list[to.next] === 'and' && carries(list, to.next + 1))) ? to : undefined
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
          return { ids: resolve(to, people), from: i, to: but < 0 ? list.length : but, next: to.next, late: to.late }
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
// So do "leave Bea out of this", "no Bea on this one" and "do it without Bea".
// "We can't do this without Bea" says she is needed.
const leaves = set('leave leaving keep keeping cut count')
const against = set('not no fuck screw')
const negated = set("can't cant cannot don't won't wont not never nothing no")
const breaks = set(', . ! ? ; : … \n')
function leftOut(read, text) {
  const list = words(text)
  let named = false
  for (let i = 0; i < list.length; i++) {
    const someone = read.person(list, i)
    // "Fuck Bea, leave her out."
    if (named && leaves.has(list[i]) && pronouns.has(list[i + 1]) && list[i + 2] === 'out') return true
    if (!someone) continue
    named = true
    let start = i
    while (start && !breaks.has(list[start - 1])) start--
    let end = someone.next
    while (end < list.length && !breaks.has(list[end])) end++
    const lead = list.slice(Math.max(start, i - 3), i)
    const after = list.slice(someone.next, end)
    const without = lead.at(-1) === 'without' ? lead.length - 1 : lead.at(-2) === 'without' && small.has(lead.at(-1)) ? lead.length - 2 : -1
    if (without >= 0 && !list.slice(start, i - (lead.length - without)).some((word) => negated.has(word))) return true
    if (against.has(lead.at(-1))) return true
    if (lead.some((word) => leaves.has(word)) && after.includes('out')) return true
    if (/^stay(?:s|ing)?$/.test(after[0]) && after[1] === 'out') return true
    if (after[0] === 'out' && after[1] === 'of' && ['it', 'this'].includes(after[2])) return true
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

// Whether a message sent while a bot works calls something off, so that what the
// turn was allowed needs his words again. Holding a step until he is read does
// not depend on this. A detail he adds or swaps is no take-back.
const typos = new Map(Object.entries({ dnt: "don't", donot: "don't", dotn: "don't", dnot: "don't", stpo: 'stop', stopp: 'stop', stahp: 'stop', sotp: 'stop', cancle: 'cancel', cancell: 'cancel', canel: 'cancel', wiat: 'wait' }))
const callOffs = phrases(
  'better not|not gonna send|not going to send|were not doing|we\'re not doing|not doing that|not doing this|bad idea|is a mistake|was a mistake|' +
    'i already sent|already sent it|i already did|already did it|handle it myself|do it myself|thats enough|pull the post|pull that post|pull the email|' +
    'keep the old key|old key stays|keep it off|keep that off|leave it off|leave that off|leave them off|keep the routine off|leave the routine off|' +
    'hang on|hold on|hold off|hold up|holdup|hol up|hold your horses|one sec|send nothing|post nothing|delete nothing|change nothing|touch nothing|lemme see|forget all|forget the whole|never mind|nevermind|nvm|nm|forget it|forget that|forget about|forget bout|scratch that|changed my mind|take it back|take that back|' +
    'call it off|back off|lay off|abandon ship|let it be|let it go|not yet|not now|not today|not anymore|not sure|not needed|no longer needed|maybe not|second thought|second thoughts|' +
    'rather not|should not|tomorrow instead|draft only|only draft|just draft|as a draft|in drafts|wrong client|wrong one|wrong file|thats wrong|is wrong|' +
    'let me check|let me see|see it first|check with me|ask me first|run it by me|show me first|show me before|after i check|' +
    "to nobody|to no one|i'll do it|ill do it|let me do it|just kidding|jk",
)
const always = set('nope nah naw negative whoa woah disregard ignore unsend abandon shouldnt shouldn\'t')
const noes = set('no not')
const beforeNo = set('oh um uh hmm ok okay yeah yes yep actually well and also plus but so or bro man dude fuck fucking hell hard absolutely ugh omg lol shit damn i said')
// "No emojis", "not too long": how it should be, not whether to go on.
const details = set('emojis emoji fees fee cap hashtags caps swearing exclamation bullets too so only gonna as overly super bad rush worries worry problem problemo prob probs biggie stress pressure doubt big fluff urgent typos mistake')
// "Don't forget …", "don't make it long": what to do, not that he wants none of it.
const doings = set('stop forget worry use make add include mention put write say be ask check care miss overthink hold wait')
const fillers = set('bro man dude please pls plz now rn lol shit fuck fucking the-fuck already')
// "Stop it", "kill the send" call it off. "Stop the ads", "cancel my 3pm" are work.
const halting = set('quit stop cancel abort halt kill pause hold skip drop leave scrap scratch bin shelve table park undo')
const things = set('it that this them her him everything all')
const sends = set('send email message post order')
const goes = set('send ship post')
const turnedDown = set("don't not never cant can't shouldnt shouldn't before stop cancel kill hold pause skip abandon wait only draft dare need rather until til after if let")
// Right before it, these make it a noun or a no: "the send", "no send".
const denied = set('the a no')

// A go that he did not turn down: "never mind the typo, send it".
function goAt(list) {
  return list.findLastIndex((word, i) => {
    if (!(goes.has(word) || (word === 'go' && list[i + 1] === 'ahead') || (word === 'do' && list[i + 1] === 'it'))) return false
    if (denied.has(list[i - 1])) return false
    for (let at = i - 1; at >= 0 && at >= i - 3; at--) {
      if ([',', 'and', 'then', 'just'].includes(list[at])) break
      if (turnedDown.has(list[at]) || (list[at] === 'no' && list[at + 1] === 'need')) return false
    }
    return true
  })
}
function stopsIt(list, i) {
  const word = list[i]
  if (["don't", 'never'].includes(list[i - 1])) return false
  const comma = list.indexOf(',', i)
  const rest = list.slice(i + 1, comma < 0 ? list.length : comma).filter((next) => !fillers.has(next))
  const [next, then] = rest
  if (next === undefined) return word !== 'leave' || list.length === 1
  if (next === word || ['sending', 'posting', 'emailing', 'and'].includes(next)) return true
  if (things.has(next) && !['to', 'in', 'into', 'on', 'at', 'as'].includes(then)) return true
  if (next === 'alone') return true
  if (['the', 'that'].includes(next) && sends.has(then)) return true
  // "Skip her", "drop bob".
  return (word === 'skip' || word === 'drop') && rest.length === 1
}
function off(list, i) {
  const word = list[i]
  const next = list[i + 1]
  if (word === "don't") return !doings.has(next) && !(next === 'you' && list[i - 1] === 'why')
  if (list[i - 1] === "don't") return false
  if (take(list, i, callOffs) && !goesOn(list, i)) return true
  // Who he wants kept, by name ("§") or "her": "keep eva", "eva stays", "spare her".
  if (['keep', 'spare', 'forget'].includes(word) && (kept.has(next) || (next === 'the' && list[i + 2] === 'bot'))) return true
  if ((word === '§' || word === 'she' || word === 'he') && next === 'stays') return true
  if (word === 'leave' && kept.has(next) && ['out', 'outta'].includes(list[i + 2])) return true
  if (always.has(word)) return true
  if (word === 'never') return ['send', 'post', 'email', 'do', 'message'].includes(next)
  if (word === 'end') return next === 'it' && list[i + 2] === undefined
  if (word === '§' && next === 'is' && list[i + 2] === 'off') return true
  if (word === 'remove') return list[i + 2] === 'from' && things.has(list[i + 3])
  if (word === 'take') return list[i + 2] === 'off'
  if (word === 'later') return i === list.length - 1 && list.length <= 4
  if (halting.has(word)) return stopsIt(list, i)
  if (word === 'cant' || word === "can't" || word === 'cannot') return sends.has(next)
  if (word === 'wait') {
    if (['cant', "can't"].includes(list[i - 1])) return false
    // "Wait, is it done?" asks. "Wait for the report then send" orders the steps.
    if (['is', 'are', 'did', 'does', 'what', 'how', 'whats'].includes(next)) return false
    const then = list.indexOf('then', i)
    return !(['for', 'until', 'till', 'til'].includes(next) && then > 0 && !list.slice(i, then).some((own) => own === 'i' || own === 'me' || own === 'my'))
  }
  if (!noes.has(word)) return false
  if (next === 'need') return !(list[i + 2] === 'to' && list[i + 3] === 'be')
  if (details.has(next) || ((next === 'more' || next === 'longer') && list[i + 2] === 'than')) return false
  let at = i - 1
  while (at >= 0 && beforeNo.has(list[at])) at--
  return at < 0 || list[at] === ','
}
// Words after a call-off phrase that show he is only going on with the work.
function goesOn(list, i) {
  const after = (n) => list[i + n]
  if (after(0) === 'one' && after(1) === 'sec') return ['heres', "here's", 'here'].includes(after(2))
  if (after(0) === 'check') return after(3) === 'after'
  return after(0) !== 'hold' && list.slice(i).includes('fix') && (after(1) === 'wrong' || after(0) === 'thats')
}
// Whom a message can mean by "keep" and "spare".
const kept = set('§ her him them')
/** @param roster the team, so that a teammate he names to keep or keep out is heard */
export function takesBack(text, roster = []) {
  const said = String(text ?? '').slice(-longest).replace(/\bno{2,}\b/gi, 'no').replace(/(\p{L})\1{2,}/gu, '$1')
  const list = words(said)
    .filter((word) => !'.!?;\n…:'.includes(word))
    .map((word) => typos.get(word) ?? word)
  for (const { name } of roster) {
    const spelled = words(name)
    for (let i = 0; spelled.length && i < list.length; i++)
      if (starts(list, i, spelled)) list.splice(i, spelled.length, '§')
  }
  const go = goAt(list)
  return list.some((_, i) => i >= go && off(list, i)) || (roster.length > 0 && leftOut(reader(roster), said))
}

// A group lead can divide a concrete assignment in the room. Questions,
// suggestions, quoted instructions and a bare link aren't assignments. Named
// orders use handedTo instead so a limited audience never becomes the group.
const groupTasks = set(
  'analyze assemble brainstorm build clip collaborate compile coordinate create cut design develop divide draft edit fix make organize prepare prep produce repurpose research review split turn work write',
)
export function groupWork(text, roster) {
  if (!text || text.length > longest) return false
  const said = words(text.replace(/(?:https?:\/\/|www\.)\S+/gi, ' ').trim()).join(' ')
  // "Don't post yet" limits publishing, not preparation in this room.
  const order = said.replace(/\b(?:don't (?:post|publish|schedule)|no (?:posting|publishing|scheduling))\b/g, '')
  if (!order || reader(roster).named(order).size || takesBack(order, roster)) return false
  if (/[?@]|\b(?:only|alone|solo|yourself|without|except|excluding|unless|if|instead|wait|never|nobody|stop|cancel|don't|not|no|maybe|example|said|says|suggest|plan|hypothetically)\b/.test(order)) return false
  // "Here's a video, let's clip it up" or "Team, split the research."
  const request = order.replace(/^here(?:'s| is| are|s) [^,:.!;\n]{1,200}(?:[,:.!;\n–—-]\s*|(?=let'?s ))/, '')
  const start = /^(?:(?:hey|team|please|pls|let'?s|we need to|i need you to|i want you to|can you all|you all|everyone)[, ]+)*([a-z]+)\s+\S/.exec(request)
  if (!start || !groupTasks.has(start[1])) return false
  // "Make it shorter" stays with the lead. Look for collective wording or
  // multiple deliverables, unless the task itself calls for dividing work.
  return /^(?:clip|collaborate|coordinate|cut|divide|repurpose|split)$/.test(start[1]) ||
    /\b(?:team|let'?s|together|everyone|you all|we need|multiple|batch|each|clips|shorts|reels|versions|parts|and then)\b/.test(request)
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
  // Where a newer reading gave an order, and where each order's recipients end.
  let newer
  const placed = new Map()
  for (const [n, sentence] of all.entries()) {
    const { said, refused, swapped, at } = opens(sentence.list, read)
    const corrections = [...pending, ...said]
    pending = at === sentence.list.length ? corrections : []
    // Swearing and the like after an order is cut only where a newer reading is in play.
    let short = sentence.list
    let to = !pending.length && read.order(short, at, sentence.question)
    if (!to && !pending.length && (said.length || swapped || short.includes('first'))) {
      short = trim(short)
      to = read.order(short, at, sentence.question)
    }
    // "Ask Bea instead" turns down what came before, the same as "no, ask Bea".
    const instead = to && short[to.next] === 'instead'
    const rest = to && (corrections.length || instead || swapped) ? { list: short.slice(at), question: sentence.question } : undefined
    // "Also ask Bea" and "ask Bea too" add to what came before.
    const too = short.slice(0, at).includes('also') || short.at(-1) === 'too' || sentence.list.slice(-2).join(' ') === 'as well'
    const adds = too && !instead && !corrections.some((word) => /^(?:scratch|forget|never|nvm)/.test(word))
    const again = rest && (corrections.length || instead) && !adds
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
      placed.clear()
    }
    if (rest || short !== sentence.list) {
      heard[n] = rest ?? { list: short, question: sentence.question }
      for (const id of refused) found.delete(id)
    }
    const mine = read.given(heard[n], people)
    if (mine) for (const id of refused) mine.ids.delete(id)
    if (mine) {
      orders.set(n - from, mine)
      for (const id of mine.ids) found.add(id)
      const offset = rest ? at : 0
      const late = !!(rest || mine.late || short !== sentence.list)
      placed.set(n, { late, asked: heard[n].list.slice(mine.from, mine.next).includes('ask'), next: offset + mine.next, tells: heard[n].list.slice(mine.from, mine.next).some((word) => telling.has(word)) })
      if (late) newer = again ? n : (newer ?? n)
    }
    // A heading, a draft or a story makes text of all that follows it.
    if (sentence.heading || (!mine && (take(sentence.list, 0, looks) || sentence.list.some((word) => papers.has(word))))) break
  }
  found = read.without(found, heard.slice(from), orders)
  const allows = (sentence, n) => {
    const order = placed.get(n)
    if (n < newer) return talk(read, sentence)
    return order ? stands(sentence.list, order.next, order.tells) : !sentence.question && harmless(sentence.list)
  }
  // A wait on his signal shuts a plain order too.
  const waits = (sentence, n) => {
    const order = placed.get(n)
    if (order) {
      const rest = sentence.list.slice(order.next)
      const told = message(rest, order.tells)
      // Inside "to …" it is the teammate's rule.
      // "On my word doc" is a file.
      if (rest.slice(told).some((_, i, own) => take(own, i, unworded) && own[i + take(own, i, unworded)] !== 'doc')) return true
      const skip = order.late ? 0 : told
      return onHisSignal(rest.slice(skip || (order.asked && wonders(rest) ? 1 : 0)))
    }
    const opening = sentence.list[0] === 'only' ? 1 : 0
    return n > Math.min(...placed.keys()) && take(sentence.list, opening, waiting) > 0 && onHisSignal(sentence.list)
  }
  if (orders.size && (all.some(waits) || pulled(all.at(-1).list) || (newer !== undefined && !all.every(allows)))) return nothing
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
