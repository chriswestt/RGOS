// Which clicks in the bots' browser cost money that is not ad spend. Those wait
// for the owner's tap; everything else runs at once. Decided from what is on the
// real page, so a model cannot talk its way past it.
//
// The line is where money moves, not where a checkout begins: words that pay or
// order, or a plain confirm beside a total or on a payment page. "Checkout" and
// "Continue" through a cart or checkout that shows no total run at once.
//
// What a label cannot tell, so this lets it through and the bots' own
// instruction has to cover it:
// - a shop whose plain "Continue" on a checkout page charges without showing a total;
// - a button that is only an icon or a picture, outside a form that says "pay";
// - other languages ("Pagar ahora", "Jetzt kaufen");
// - one-click offers and saved cards that charge on a plain "Continue", "Yes" or
//   "Add" on a page whose address says nothing of money and shows no total;
// - words of its own a site made up ("Let's go", "Make it mine", "Unlock");
// - a switch or tick box that turns a charge on by itself (auto top-up);
// - a button drawn by script that says one thing and does another;
// - a form that sends itself when a box is filled, or on blur with Tab: filling
//   a box is never checked.
import { ads } from './app-spend.mjs'

// ---- The keys a bot may press ----

// The same spellings the browser service takes (computer/web.mjs, parseKey): a
// test holds the two to one table.
const named = Object.fromEntries(
  'Enter NumpadEnter Tab Escape Backspace Delete Space ArrowUp ArrowDown ArrowLeft ArrowRight Home End PageUp PageDown F5'
    .split(' ')
    .map((name) => [name.toLowerCase(), name]),
)
Object.assign(named, { '\n': 'Enter', '\r': 'Enter', ' ': 'Space' })
const modifier = /^(shift|control|meta|alt|controlormeta)(left|right)?$/i
export const keyRefused = 'That key is not available. Use look and click instead.'
// One reading of a key, used both to judge it and to send it. Nothing when the
// key is not available.
export function parseKey(input) {
  const text = String(input ?? '')
  // The last part is the key, which may itself be "+".
  const cut = text.length < 2 ? -1 : text.endsWith('++') ? text.length - 2 : text.lastIndexOf('+')
  const last = text.slice(cut + 1)
  const held = cut < 0 ? [] : text.slice(0, cut).split('+')
  if (held.length > 1 || !held.every((name) => modifier.exec(name)?.[1].toLowerCase() === 'shift')) return
  const known = Object.hasOwn(named, last.toLowerCase()) ? named[last.toLowerCase()] : undefined
  if (known && held.length && known !== 'Tab') return
  if (!known && !/^[^\p{C}\p{Z}]$/u.test(last)) return
  const press = known ?? last
  const name = press === 'NumpadEnter' ? 'Enter' : press
  return {
    // As it is sent to the page.
    key: held.length ? 'Shift+' + press : press,
    name,
    // False for the keys that only move about or take away.
    presses: !known || ['Enter', 'Space', 'F5'].includes(name),
  }
}

// ---- Ads never wait ----

// Social sites where "Boost" or "Promote" buys an ad.
const social = /(?:^|\.)(?:facebook|instagram|tiktok|x|twitter|linkedin|youtube|pinterest|reddit|snapchat)\.com$/
const boost = /^(?:boost|promote)(?: (?:this |your )?(?:post|reel|video|tweet|pin|story|page))?(?: again| now)?$/

// An ad manager, told by the host and the path only, never by what follows "?".
function adPlace(host, path) {
  // ads.google.com, ads.tiktok.com, ads.x.com, ui.ads.microsoft.com, advertising.amazon.co.uk
  const own = /^(?:ui\.)?(?:ads|adsmanager|advertising)\.([a-z]+)\.(?:com|co\.[a-z]{2}|de|fr|ca|es|it)$/.exec(host)
  if (own && ads.test(own[1] + '_ads')) return true
  const parts = path.split('/')
  const has = (...names) => names.some((name) => parts.includes(name))
  if (/(?:^|\.)(?:facebook|instagram)\.com$/.test(host)) return has('adsmanager', 'ads', 'ad_center', 'billing_hub')
  if (/(?:^|\.)linkedin\.com$/.test(host)) return has('campaignmanager')
  if (host === 'studio.youtube.com') return has('promotions')
  if (/(?:^|\.)whop\.com$/.test(host)) return has('ads')
  return false
}

// ---- Reading the words ----

// Lower case, one space, no emoji, arrows or dots around the words.
function plain(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\u00ad\u200b-\u200f\u2060\ufeff]/g, '')
    .replace(/&|\+(?=\s)/g, ' and ')
    .replace(/(\p{L})-(?=\p{L})/gu, '$1 ')
    .replace(/[^\p{L}\p{N}$€£¥₹.,']+/gu, ' ')
    .replace(/(?<!\d)[.,]|[.,](?!\d)/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

// ---- Reading money ----

const codes = 'usd eur gbp cad aud chf sek nok dkk pln czk huf jpy cny inr brl mxn nzd hkd sgd zar kr zł fr rs'.split(' ')
const sign = String.raw`(?:(?:us|ca|au|nz|hk|r|a|c|s)?\$|[€£¥₹₩₽₺₫₴₱₪฿円]|(?<![a-z])(?:${codes.join('|')})\.?(?![a-z]))`
const gap = String.raw`[ \u00a0\u2009\u202f]`
// 1,299.00, 1.299,00, 1 299 and 1'299 are all one number.
const digits = String.raw`\d+(?:(?:${gap}|['’])\d{3}(?!\d))*(?:[.,]\d+)*`
const many = String.raw`(?:(?:k|m|bn)(?![a-z])| ?(?:thousand|million|billion)(?![a-z]))?`
const money = new RegExp(
  String.raw`(?:(?<pre>${sign})${gap}?)?(?<![\d.,])(?<num>${digits})(?<times>${many})(?:${gap}?(?<post>${sign})(?!${gap}?\d))?`,
  'giu',
)
const scale = { k: 1e3, thousand: 1e3, m: 1e6, million: 1e6, bn: 1e9, billion: 1e9 }
const alike = { '€': 'eur', '£': 'gbp', 'us$': 'usd', '円': '¥' }
// Comma or dot, by where it stands. NaN when it cannot be told.
function number(raw) {
  const text = raw.replace(/[ \u00a0\u2009\u202f'’]/g, '')
  const marks = text.match(/[.,]/g)
  if (!marks) return Number(text)
  const last = marks.at(-1)
  const at = text.lastIndexOf(last)
  const head = text.slice(0, at)
  const tail = text.slice(at + 1)
  const other = last === '.' ? ',' : '.'
  const grouped = (part, mark) => new RegExp(`^\\d{1,3}(?:\\${mark}\\d{3})*$`).test(part)
  if (marks.includes(other))
    return tail.length <= 2 && grouped(head, other) ? Number(head.split(other).join('') + '.' + tail) : NaN
  // 1,23,456, as rupees are written.
  if (last === ',' && /^\d{1,2}(?:,\d{2})+,\d{3}$/.test(text)) return Number(text.split(',').join(''))
  if (tail.length === 3 && head !== '0') return grouped(text, last) ? Number(text.split(last).join('')) : NaN
  return marks.length === 1 && (tail.length <= 2 || head === '0') ? Number(head + '.' + tail) : NaN
}
// What was there before, or is taken off, is not what is paid.
const notPaid = /(?:sub[- ]?total|you save|saved?|savings?|discount|was)\W*$/i
// Figures that cannot be read for sure: "3 x $10" and "$1 . 299".
const unsure = /\d\s*[x×*]\s*(?=\D{0,4}\d)|\d[ \t]+[.,][ \t]*\d|\d[.,][ \t]+\d{3}(?!\d)/i
// A minus on the amount itself, not the dash of a range: it is taken off.
const taken = /(?<![\d\p{L}$€£][ \t]?)[-−]$/u
const totalLine = /\b(?:total|due|amount)\b/i
const counted = /\b(?:items?|qty|quantity)\b/i
// A part of the bill or something taken off: never chosen over a line that is the total.
const aside = /^\W*(?:(?:total )?(?:estimated )?(?:savings?|discounts?|saved|coupons?|promo\w*|tax(?:es)?|vat|gst|shipping|delivery|fees?|handling)\b|(?:you save|sub[- ]?total|items? total|line total)\b)|\bper (?:item|unit)\b/i
// The sum a line or a total's block shows: { money, value, unit } for the largest
// amount, { unreadable: true } when that cannot be told for sure, or nothing.
// A total with a figure and no currency is unreadable too. The browser service
// reads amounts by this same rule.
export function readSum(line, isTotal = false) {
  const text = String(line ?? '')
  // The lines that are the total, and those that are only about a part of it.
  const main = { found: [], rows: [], bare: false }
  const side = { found: [], rows: [], bare: false }
  for (const row of text.split('\n')) {
    const into = aside.test(row) ? side : main
    into.rows.push(row)
    let seen = false
    for (const match of row.matchAll(money)) {
      const { pre, num, times, post } = match.groups
      const before = row.slice(0, match.index)
      if ((!pre && !post) || notPaid.test(before) || taken.test(before)) continue
      seen = true
      const value = number(num) * (scale[times.trim().toLowerCase()] ?? 1)
      const raw = (post && (!pre || pre === '$') ? post : pre).toLowerCase().replace(/\.$/, '')
      into.found.push({ money: match[0].trim(), value, unit: alike[raw] ?? raw })
    }
    into.bare ||= !seen && totalLine.test(row) && !counted.test(row) && /[1-9]/.test(row)
  }
  // With only parts to go by, the largest of them still stands.
  const { found, rows, bare } = main.found.length || main.bare ? main : side
  if (!found.length) return isTotal && /[1-9]/.test(text) ? { unreadable: true } : undefined
  if (bare || unsure.test(rows.join('\n')) || found.some((sum) => !Number.isFinite(sum.value) || sum.unit !== found[0].unit))
    return { unreadable: true }
  const [most] = found.sort((a, b) => b.value - a.value)
  return most.value > 0 ? most : undefined
}

// The sum a control shows: the largest of the page's total and any price in its
// words. `total` is the amount the browser read, `totalText` the lines it read it
// from: lines with no amount beside them could not be read.
export function shownSum({ total, totalText, label, text, form, formText } = {}) {
  const lines = readSum(totalText, true)
  const all = [
    total ? readSum(total, true) : lines && { unreadable: true },
    total && lines,
    ...[label, text, form, formText].map((words) => readSum(words)),
  ].filter(Boolean)
  if (all.some((sum) => sum.unreadable || sum.unit !== all[0].unit)) return { unreadable: true }
  return all.sort((a, b) => b.value - a.value)[0]
}

// Looking, leaving, signing in, and stopping a charge.
const harmless = [
  /^(?:view|see|show|track|download|print|export|search|find|filter|sort|browse|compare|learn|read|manage|edit|change|back|go back|return to|close|hide|how|where|why|what)\b/,
  /^(?:cancel|remove|delete|unsubscribe|decline|reject|no thanks|not now|maybe later|skip|stop|end (?:my |your )?(?:trial|subscription|plan)|downgrade|turn off|disable|pause)\b/,
  /^(?:log ?in|sign ?in|log ?out|sign ?out|continue (?:with (?:google|apple|email|github|microsoft|facebook|sso)|shopping|browsing|editing|reading|as guest)|keep shopping)\b/,
  /^(?:add(?: item)? to (?:my |your )?(?:cart|bag|basket|wish ?list|list)|save for later|apply(?: (?:coupon|code|promo|filters?|discount))?$)/,
  /^(?:request|ask for|start) (?:a |an |my )?(?:refund|return|receipt|invoice|quote|demo)\b/,
  /^(?:accept|allow|agree to|reject)(?: all)?(?: the)? cookies?\b|^accept all$/,
  /^(?:order|purchase|billing|payment|transaction|donation|transfer|withdrawal) (?:history|details|status|summary|settings|info|information|methods?|preferences)\b/,
  /^(?:your |my |all )?(?:orders|purchases|payments|payouts|billing|invoices|receipts|pricing|plans|cart|bag|basket|upgrade options)(?: and \p{L}+)?(?: \d+)?$/u,
  /^(?:pay (?:stubs?|history|settings|slips?)|check out (?:our|the|this|these|what|how|more|my|new)\b|check out date)/,
]
// "Review and pay" pays, however it starts.
const andPays = /\b(?:and|then|to) (?:pay|buy|purchase|subscribe|place (?:the |your |my )?order)\b/

// What the words would do, when they say it outright.
const says = [
  ['order', /\b(?:place|complete|submit|send|finalize|finalise|confirm|finish)(?: (?:the|your|my|this))? order\b|^order(?: now| today| online)?$|^order (?:now |for )?[$€£]|^(?:order|buy) again\b|^(?:1|one) click (?:order|buy)\b/],
  ['pay', /\bpay\b(?! (?:stubs?|history|settings|slips?|attention))|\b(?:confirm|complete|submit|make|authorize|authorise|approve|send)(?: (?:the|your|my|this|a))? payment\b/],
  ['buy', /(?<!\bbest )\bbuy\b|\bpurchase\b(?! (?:history|orders?\b|details|order history))|\b(?:complete|confirm)(?: (?:the|your|my|this))? (?:booking|reservation)\b|^(?:place(?: (?:a|your|my))? )?bid(?: now| [$€£].*)?$|^rent(?: now| hd| uhd| 4k| movie| (?:a )?number)?(?: [$€£].*)?$|\bbook (?:(?:this|my|the|a) )?(?:flight|hotel|room|trip|tickets?)s?\b|\b(?:create|claim|provision) (?:a )?(?:new )?phone number\b|\bregister (?:(?:this|my|your|the) )?domain\b/],
  ['plan', /\bsubscribe\b(?! (?:to (?:our |the |my )?(?:news\p{L}*|updates|emails?|mailing list|blog|channel|calendar|thread|notifications|feed|podcast)|via (?:rss|email)))|\b(?:start|begin|claim|redeem|activate|get|try)\b.*\btrial\b|\b(?:start|activate|confirm|choose|select)(?: (?:my|your|the|this|a|paid|monthly|annual|yearly|pro|plus|premium|team|business))* (?:plan|subscription|membership)\b|\btry\b.*\bfree for \d+|\bbecome a (?:member|patron)\b|\b(?:reactivate|resume|restart) (?:(?:my|your|the) )?(?:plan|subscription|membership)\b/u],
  ['upgrade', /\bupgrade\b(?! (?:your |my |the )?(?:browser|app\b))|^(?:go|get) (?:pro|plus|premium)$/],
  ['funds', /\b(?:add|load|reload|deposit)(?: (?:more|my|your))? (?:funds|money|cash)\b|\badd (?:to )?(?:(?:your|my) )?(?:api )?(?:credits?\b(?! cards?)|balance)|\b(?:top ?up|reload balance)\b|^deposit(?: now| [$€£].*)?$|^fund\b|\bauto ?(?:reload|recharge) now\b/],
  ['move', /\bsend (?:money|funds|[$€£] ?\d)|^transfer(?: (?:now|money|funds|domains?|[$€£].*))?$|\b(?:confirm|submit|complete|make)(?: (?:the|your|this|a))? (?:transfer|withdrawal)\b|\btransfer (?:money|funds)\b|\b(?:run|approve|submit) payroll\b|\b(?:send|create|approve|confirm) payout\b|^withdraw(?:al)?(?: (?:now|funds|money|cash|balance|[$€£].*))?$/],
  ['refund', /^(?:(?:issue|create|confirm|process|send) (?:a )?)?refund\b(?! (?:policy|history|status|details|requests?))/],
  ['give', /\bdonate\b|\bmake (?:a )?donation\b|^(?:send |leave |add )?(?:a )?tip(?: now| [$€£]? ?\d.*)?$|\b(?:send|leave) (?:a )?(?:tip|gift)\b|\bsuper (?:chat|thanks)\b/],
  ['renew', /(?<!auto )\brenew\b(?! (?:session|token|certificate|password|key))/],
]
// A price on the button next to a verb: "Get Pro for $20/month".
const priced = /^(?:get|unlock|join|start|claim|go|activate|enroll|enrol|book|reserve|continue|confirm|send|add|register|choose|select|enable|hire|boost)\b/

// Buttons that only say "yes, carry on". What they carry on is on the page.
const confirming =
  /^(?:(?:yes|ok|okay)\b|(?:i )?(?:agree|accept)\b|(?:confirm|continue|submit|next|done|proceed|complete|finish|approve|authorize|authorise|book|reserve|request|join|start|activate|reorder|try)\b|(?:save|agree|review) and (?:continue|confirm|submit)\b)/
// "Confirm subscription" is about money wherever it is pressed.
const moneyNoun = /\b(?:payment|order|purchase|subscription|billing|transfer|withdrawal)\b/
const emailOnly = /\b(?:email|newsletter|sort)\b/
// On the way to paying: it pays only beside a total or on a payment page.
const checkout = /\bcheck ?out\b(?! (?:settings|date|time|our|the|this|what|how|more|my|new))/
const onward = /^(?:(?:secure |express )?check ?out\b|(?:continue|proceed|go|next|move|on)(?: on)? to\b)/
// A box for a card: Enter there pays.
const cardBox = /\b(?:card ?number|cvc|cvv|card (?:expiry|expiration))\b/

// A page about paying, told by its host and path.
const paidHost = /^(?:pay|payment|payments|billing|buy)\./
const paidPart = /^(?:payment|payments|pay|billing|subscribe|subscription|subscriptions|upgrade|plan|plans|purchase|buy|buyflow|donate)$/
// A cart, checkout or order page, where a final-sounding word pays even with no total.
const buyingHost = /^(?:checkout|cart|secure checkout)\./
const buyingPart = /^(?:checkout|checkouts|cart|basket|bag|order|orders)$/
const final = /^(?:(?:yes|ok|okay) )?(?:complete|confirm|finish|submit|done|book|reserve)\b|\band (?:complete|confirm|finish|submit)\b/
// Lists of what was already bought, where "Next" only turns the page.
const pastPages = /(?:order|billing|payment|purchase|transaction)s?[-_/]?history|\/invoices?(?:\/|$)/
function paidPage(host, path) {
  if (pastPages.test(path)) return false
  return paidHost.test(host) || path.split(/[^a-z]+/).some((part) => paidPart.test(part))
}

// Signing in under a paying address is not paying.
const signingIn = /(?:^|[\/_.#-])(?:log[_-]?in|sign[_-]?in|auth|sso|password|verify|2fa)(?=$|[\/_.#-])/
// Whether the address is one where money is handed over.
export function paymentPage(url, frame) {
  return [url, frame].some((at) => {
    if (!at) return false
    const { host, path } = place(at)
    return !signingIn.test(path) && paidPage(host, path)
  })
}
// Words that may only lead on to the step that pays.
const leading = /^(?:buy(?: it)? now\b|(?:buy|pay|check ?out) with\b|(?:secure |express )?check ?out\b)/
export const leadsOn = (...words) => words.some((each) => leading.test(plain(each)))

function buyingPage(host, path) {
  if (pastPages.test(path) || signingIn.test(path)) return false
  return buyingHost.test(host) || path.split(/[^a-z]+/).some((part) => buyingPart.test(part))
}

// Sites where an everyday word moves money.
const moneySite = /(?:^|\.)(?:paypal|venmo|wise|revolut|mercury)\.com$|(?:^|\.)cash\.app$/
const rides = /(?:^|\.)(?:uber|lyft)\.com$/
// Where a new server or database starts a bill.
const clouds = /(?:^|\.)(?:console\.hetzner\.(?:com|cloud)|digitalocean\.com|console\.aws\.amazon\.com|console\.cloud\.google\.com|portal\.azure\.com|render\.com|supabase\.com|linode\.com|vultr\.com|fly\.io|heroku\.com|railway\.(?:app|com))$/

// What the label says it will do, or ''.
function kind(text, host) {
  if (!text) return ''
  if (!andPays.test(text) && harmless.some((pattern) => pattern.test(text))) return ''
  // On YouTube and for a newsletter, subscribing is free.
  if (/(?:^|\.)youtube\.com$/.test(host) && /^subscribe(?:d)?(?: [\d.,]+ ?[kmb]?)?$/.test(text)) return ''
  if (moneySite.test(host) && /^(?:send(?: now| money| payment)?|transfer|convert and send)$/.test(text)) return 'move'
  if (rides.test(host) && /^(?:request|confirm|choose)\b(?! (?:a )?(?:receipt|help|data|pickup|pick up|destination|location))/.test(text)) return 'ride'
  if (clouds.test(host) && /^(?:create|launch|deploy|provision)(?: (?:a|new|web))* (?:server|droplet|cluster|database|instance|project|service|vm|virtual machine)s?\b/.test(text)) return 'server'
  const found = says.find(([, pattern]) => pattern.test(text))
  if (found) return found[0]
  return priced.test(text) && readSum(text) ? 'buy' : ''
}

const doing = {
  order: 'place an order',
  pay: 'make a payment',
  buy: 'buy something',
  plan: 'start a paid plan or trial',
  upgrade: 'pay for an upgrade',
  funds: 'add money to an account',
  move: 'move money',
  give: 'give money away',
  refund: 'send a refund',
  server: 'start a server that is billed',
  renew: 'pay for a renewal',
  ride: 'order a ride',
  confirm: 'confirm a payment or order',
}

// Typing places: their own name is not something that gets pressed. Enter there presses the form's button.
const fields = /^(?:textbox|searchbox|combobox|spinbutton|input|textarea|textfield|text|email|password|tel|number|search)$/
// Picking one of these buys nothing until a button is pressed.
const choices = /^(?:checkbox|radio|switch|tab|option|menuitemcheckbox|menuitemradio)$/

function place(url) {
  let host = ''
  let path = ''
  try {
    const page = new URL(String(url))
    host = page.hostname.toLowerCase().replace(/\.$/, '')
    path = (page.pathname + page.hash.split('?')[0]).toLowerCase()
  } catch {}
  return { host, path, site: host.replace(/^www\./, '') }
}

// label, role, tag, type: the control. text: its words on screen, when they differ
// from its label. form: the submit label of its form. url: the page. frame: the
// control's own frame, when it is in one. total: an order total shown near it.
// key: the key pressed, when it is not a click.
export function holds(control = {}) {
  const { label, text, form, formText, url, frame } = control
  const { site, path } = place(url)
  const no = { hold: false, why: '', site }
  if (adPlace(site, path)) return no
  // Either address may be the paying one, and either wording may say so: the control's
  // own, or its form's button, by its label or by the words on screen.
  for (const at of frame ? [url, frame] : [url])
    for (const words of text && text !== label ? [text, label] : [label])
      for (const submit of formText && formText !== form ? [form, formText] : [form]) {
        const found = judge({ ...control, label: words, form: submit, url: at }, site, [text, label])
        if (found.hold) return found
      }
  return no
}

// A choice on a list may send its form by itself. These only say who or where.
const detail = /\b(?:country|state|province|region|county|city|month|year|day|expir\w*|language|prefix|salutation|time ?zone)\b/i
export function holdsChoice({ label, form, formText, url, frame } = {}) {
  const no = { hold: false, why: '', site: place(url).site }
  if (detail.test(String(label ?? ''))) return no
  // No total here: picking is not paying, so only a paying form or payment page counts.
  for (const words of [form, formText, 'Continue']) {
    if (!words) continue
    const found = holds({ label: words, role: 'button', url, frame })
    if (found.hold) return found
  }
  return no
}

function judge({ label, role, tag, type, form, url, total, totalText, key }, named, worded) {
  const { host, path, site } = place(url)
  const no = { hold: false, why: '', site: named }
  const text = plain(label)
  const submit = plain(form)
  if (adPlace(site, path) || (social.test(host) && (boost.test(text) || boost.test(submit)))) return no

  const what = String(role ?? '').toLowerCase()
  const element = String(tag ?? '').toLowerCase()
  const input = String(type ?? '').toLowerCase()
  // A page can call anything a tab or a text box, so the real element decides.
  const typing =
    fields.test(what) && (!element || /^(?:input|textarea|select)$/.test(element)) && !/^(?:submit|button|image|reset)$/.test(input)
  const really = element === 'option' || (/^(?:input|label)$/.test(element) && /^(?:checkbox|radio)$/.test(input))
  const enter = /^(?:enter|return|numpadenter)$/i.test(String(key ?? ''))
  if (really && !enter) return no
  // In a box any other key only types.
  if (typing && key && !enter) return no
  // The control's own words count only when it is something you press.
  const own = typing || really ? '' : text
  // "Cancel" or "Edit" inside a payment form does not send it.
  if (own && !andPays.test(own) && harmless.some((pattern) => pattern.test(own))) return no

  const sum = shownSum({ total, totalText, text: worded[0], label: worded[1] })
  const yes = (found) => {
    const shown = (sum ?? shownSum({ form }))?.money
    return { hold: true, why: `This would ${doing[found]}${named ? ` on ${named}` : ''}${shown ? ` for ${shown}` : ''}.`, site: named }
  }
  const direct = kind(own, host)
  if (direct) return yes(direct)

  // Whether pressing this sends the form, as far as the words can tell.
  const vague = confirming.test(own)
  const sends = typing || enter || !own || vague || /^send(?: now)?$/.test(own)
  const behind = sends ? kind(submit, host) : ''
  if (behind) return yes(behind)

  // A field or an unnamed button is judged by the button its form would press.
  const pressed = own || (sends ? submit : '')
  if (typing && cardBox.test(text) && confirming.test(pressed)) return yes('confirm')
  if (!confirming.test(pressed) && !checkout.test(pressed) && !onward.test(pressed)) return no
  const aboutMoney = (words) => moneyNoun.test(words) && !onward.test(words) && !emailOnly.test(words)
  if (aboutMoney(pressed) || aboutMoney(submit) || paymentPage(url)) return yes('confirm')
  if (final.test(pressed) && buyingPage(host, path) && !emailOnly.test(pressed)) return yes('confirm')
  // A total beside a field says nothing about what Enter does there.
  return sum && own ? yes('confirm') : no
}
