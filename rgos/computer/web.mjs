// The bots' browser: one Chromium that stays signed in, served on a unix socket by its own unix
// user. Bot commands run as another user, so they can neither read the profile nor connect here.
// Node built-ins and a pinned playwright-core.
import { randomUUID } from 'node:crypto'
import { chmodSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { lookup as dnsLookup } from 'node:dns/promises'
import { createServer } from 'node:http'
import { BlockList, connect, createServer as createNetServer, isIP } from 'node:net'
import { networkInterfaces, userInfo } from 'node:os'
import { join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const MB = 1024 * 1024
const MAX_FILE = 25 * MB
const TEXT_SLICE = 12_000
const TEXT_ALL = 120_000
const ITEM_SLICE = 150
const ITEM_ALL = 1500
const LABEL = 100

const STALE = 'The page changed. Look again.'
const NO_PAGE = 'No page is open. Open one first.'
const REFUSED = 'That address is not allowed: only public web pages can be opened.'
const CANCELLED = 'The request was cancelled.'
const NOT_ITS_PAGE = 'A saved value can only be typed into a secure (https) page or frame of its own site, and this is not one.'
const LOGIN_BOX = "A saved login's password can only go into a password box."
const ENV_BOX = 'A saved value can only go into a text box or a password box.'
const SENT = 'The press was sent, but the page has not answered yet. Look again before pressing anything.'
const SECRET_BOX = 'That box holds a saved value, so nothing can be added to it or changed.'
const NOT_A_KEY = 'That box holds a password or a saved value, not a new key. It cannot be saved.'

class Refuse extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

// ---- Addresses ----

const blocked = new BlockList()
for (const [address, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
])
  blocked.addSubnet(address, bits)
// IPv4 written inside IPv6 (::ffff:x) is judged by the IPv4 rules above.
for (const [address, bits] of [
  ['::', 96], ['64:ff9b::', 96], ['100::', 64], ['2001:db8::', 32], ['2002::', 16],
  ['fc00::', 7], ['fe80::', 10], ['fec0::', 10], ['ff00::', 8],
])
  blocked.addSubnet(address, bits, 'ipv6')

export function publicAddress(address) {
  const family = isIP(address)
  if (!family || blocked.check(address, family === 6 ? 'ipv6' : 'ipv4')) return false
  // This server's own addresses, public ones included.
  return !Object.values(networkInterfaces()).flat().some((item) => item?.address === address)
}

const resolveAll = async (host) => (await dnsLookup(host, { all: true })).map((entry) => entry.address)

// `exempt` holds host:port pairs that skip the rules, for the local test server only.
export function addressGate({ lookup = resolveAll, exempt = [] } = {}) {
  const cache = new Map()
  async function hostAllowed(host) {
    if (isIP(host)) return publicAddress(host)
    if (!host.includes('.') || /(^|\.)(localhost|local|internal|lan|home|home\.arpa)$/.test(host)) return false
    const found = await lookup(host)
    return found.length > 0 && found.every(publicAddress)
  }
  return async function allowed(raw) {
    let url
    try {
      url = new URL(raw)
    } catch {
      return false
    }
    if (!['http:', 'https:', 'ws:', 'wss:'].includes(url.protocol) || url.username || url.password) return false
    if (exempt.includes(url.host)) return true
    const host = url.hostname.replace(/^\[|\]$/g, '').replace(/\.$/, '').toLowerCase()
    const held = cache.get(host)
    if (held && held.until > Date.now()) return held.ok
    let ok
    try {
      ok = await hostAllowed(host)
    } catch {
      return false // A name that cannot be looked up is not kept: it may work next time.
    }
    if (cache.size > 2000) cache.clear()
    cache.set(host, { ok, until: Date.now() + 30_000 })
    return ok
  }
}

// ---- Keys on a page ----

const KNOWN_KEY = new RegExp(
  [
    '-----BEGIN [A-Z ]*PRIVATE KEY-----[\\s\\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)',
    '(?<![A-Za-z0-9])(?:' +
      [
        '(?:sk|pk|rk)[-_](?:(?:live|test|proj|ant|or)[-_])?[A-Za-z0-9_-]{16,}',
        'gh[pousr]_[A-Za-z0-9]{20,}',
        'github_pat_[A-Za-z0-9_]{20,}',
        'glpat-[A-Za-z0-9_-]{16,}',
        'xox[abposr]-[A-Za-z0-9-]{10,}',
        '(?:AKIA|ASIA)[0-9A-Z]{16}',
        'AIza[0-9A-Za-z_-]{30,}',
        'ya29\\.[0-9A-Za-z_-]{20,}',
        'eyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}',
        'SG\\.[A-Za-z0-9_-]{16,}\\.[A-Za-z0-9_-]{16,}',
        '(?:whsec|shpat|shpss|hf|npm|gsk|re|figd|sntrys)_[A-Za-z0-9_=-]{16,}',
        'xai-[A-Za-z0-9]{20,}',
      ].join('|') +
      ')',
  ].join('|'),
  'g',
)

// A long jumble of letters and digits that is not an id from an address or a readable slug.
function jumble(token) {
  if (!/[A-Za-z]/.test(token) || !/\d/.test(token)) return false
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(token)) return false
  const parts = token.split(/[-_]/)
  if (parts.length >= 3 && parts.every((part) => part.length <= 12 && /^([a-z]*|[A-Z][a-z]*|\d*)$/.test(part)))
    return false
  return token.length >= 32 || (/[a-z]/.test(token) && /[A-Z]/.test(token))
}

// Where the keys are in a piece of text: [start, end] pairs in order, never overlapping.
export function findKeys(text, { known = false } = {}) {
  const found = []
  const add = (match) => found.push([match.index, match.index + match[0].length])
  for (const match of text.matchAll(KNOWN_KEY)) add(match)
  if (!known) {
    for (const match of text.matchAll(/(?<![A-Za-z0-9_+=\/-])[A-Za-z0-9_+=-]{24,}/g)) if (jumble(match[0])) add(match)
    // The shape of a secret with slashes in it, such as an AWS one.
    for (const match of text.matchAll(/(?<![A-Za-z0-9\/+=.:_-])[A-Za-z0-9\/+]{40}(?![A-Za-z0-9\/+=_-])/g))
      if (match[0].includes('/') && /[a-z]/.test(match[0]) && /[A-Z]/.test(match[0]) && /\d/.test(match[0])) add(match)
  }
  found.sort((a, b) => a[0] - b[0] || b[1] - a[1])
  const merged = []
  for (const [start, end] of found) {
    const last = merged.at(-1)
    if (last && start < last[1]) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  return merged
}

function maskKeys(text, label, options) {
  let out = ''
  let at = 0
  for (const [start, end] of findKeys(text, options)) {
    out += text.slice(at, start) + label(text.slice(start, end))
    at = end
  }
  return out + text.slice(at)
}

// Cut only between words, so a saved value is never left half shown.
function clip(text, max = LABEL) {
  if (text.length <= max) return text
  const cut = text.slice(0, max + 1).search(/\s\S*$/)
  return cut > 0 ? text.slice(0, cut).trimEnd() + '…' : '…'
}

function slices(text, size) {
  const out = []
  let rest = text
  while (rest.length > size) {
    const cut = rest.slice(0, size + 1).search(/\s\S*$/)
    const at = cut > size / 2 ? cut : size
    out.push(rest.slice(0, at))
    rest = rest.slice(at).replace(/^\s+/, '')
  }
  out.push(rest)
  return out
}

// ---- Code that runs inside the page ----

// Sent to the page as source, so it uses nothing from this file.
function inPage(first, second) {
  const [target, options] = second === undefined ? [null, first] : [first, second]
  const SECRET = Symbol.for('rgos.secret')
  const clean = (value) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, 2000)
  const parentOf = (el) => el.parentElement ?? el.getRootNode()?.host ?? null
  const type = (el) => (el.getAttribute('type') || '').toLowerCase()
  const isButtonInput = (el) => el.tagName === 'INPUT' && ['submit', 'button', 'reset', 'image'].includes(type(el))

  // The words of an element, leaving out what sits inside form controls.
  const words = (node) => {
    let out = ''
    for (const child of node.childNodes) {
      if (child.nodeType === 3) out += child.data
      else if (child.nodeType === 1 && !['SELECT', 'TEXTAREA', 'INPUT', 'SCRIPT', 'STYLE'].includes(child.tagName))
        out += ' ' + (child.tagName === 'IMG' ? child.alt : words(child)) + ' '
      if (out.length > 4000) break
    }
    return out
  }

  const roleOf = (el) => {
    const tag = el.tagName
    if (tag === 'INPUT') {
      const kind = type(el)
      if (isButtonInput(el)) return 'button'
      return { checkbox: 'checkbox', radio: 'radio', range: 'slider', file: 'file', password: 'password' }[kind] ?? 'textbox'
    }
    if (tag === 'TEXTAREA') return 'textbox'
    if (tag === 'SELECT') return 'list'
    const given = el.getAttribute('role')
    if (given) return given.split(' ')[0]
    if (tag === 'A') return 'link'
    if (tag === 'BUTTON' || tag === 'SUMMARY') return 'button'
    if (tag === 'LABEL' && el.control) return roleOf(el.control)
    if (el.isContentEditable) return 'textbox'
    return 'clickable'
  }

  const nameOf = (el) => {
    const root = el.getRootNode()
    const by = (el.getAttribute('aria-labelledby') || '')
      .split(/\s+/)
      .map((id) => id && root.getElementById?.(id))
      .filter(Boolean)
      .map(words)
      .join(' ')
    let name = clean(by) || clean(el.getAttribute('aria-label'))
    if (name) return name
    const field = ['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName) || el.isContentEditable
    if (el.labels?.length) name = clean(Array.from(el.labels, words).join(' '))
    if (!name && isButtonInput(el)) name = clean(el.value || el.getAttribute('alt') || (type(el) === 'submit' ? 'Submit' : ''))
    if (!name && !field) name = clean(words(el))
    if (!name && el.tagName === 'LABEL' && el.control) name = clean(el.control.getAttribute('aria-label'))
    if (name) return name
    const hint = (attribute) => clean(el.getAttribute(attribute))
    if (field) return hint('placeholder') || hint('name') || hint('title')
    // A picture or an icon: whatever inside it says what it is.
    const inside = (selector, read) => clean(Array.from(el.querySelectorAll(selector), read).find((text) => clean(text)))
    return (
      hint('title') ||
      inside('img[alt]', (node) => node.alt) ||
      inside('svg title', (node) => node.textContent) ||
      inside('[aria-label]', (node) => node.getAttribute('aria-label')) ||
      inside('[title]', (node) => node.getAttribute('title')) ||
      hint('placeholder') ||
      hint('name') ||
      addressEnd(el)
    )
  }

  // The last part of where a link goes, such as /news.
  const addressEnd = (el) => {
    const href = el.tagName === 'A' ? el.getAttribute('href') : null
    if (!href || href === '#' || !/^https?:$/.test(el.protocol)) return ''
    const last = el.pathname.split('/').filter(Boolean).at(-1)
    if (last) return clean('/' + last)
    return el.host === location.host ? '/' : el.host
  }

  const secretField = (el) =>
    !!el[SECRET] ||
    type(el) === 'password' ||
    /password|cc-number|cc-csc|one-time-code/i.test(el.getAttribute('autocomplete') || '') ||
    /passw|secret|cvv|cvc/i.test((el.getAttribute('name') || '') + ' ' + (el.id || ''))

  const describe = (el) => {
    const item = { role: roleOf(el), name: nameOf(el) }
    const control = el.tagName === 'LABEL' ? el.control : el
    if (control && (control.type === 'checkbox' || control.type === 'radio')) item.checked = control.checked
    else if (control?.getAttribute('aria-checked') === 'true') item.checked = true
    if (control && (control.disabled || control.getAttribute('aria-disabled') === 'true')) item.disabled = true
    if (el.tagName === 'SELECT') {
      item.value = clean(el.selectedOptions[0]?.label)
      item.options = Array.from(el.options).slice(0, 20).map((option) => clean(option.label))
    } else if (item.role === 'textbox' && !secretField(el)) {
      item.value = clean(el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' ? el.value : el.innerText)
    }
    return item
  }

  const visible = (el) => {
    if (!el.checkVisibility({ visibilityProperty: true })) return false
    const box = el.getBoundingClientRect()
    return box.width > 1 && box.height > 1
  }

  const PRESSABLE =
    'a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=checkbox],' +
    '[role=radio],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=menuitemradio],[role=option],' +
    '[role=switch],[role=combobox],[role=textbox],[role=searchbox],[contenteditable=""],[contenteditable=true],[onclick]'

  const interactive = (el) => {
    // A file box is often hidden behind a styled button and can still be filled.
    if (el.tagName === 'INPUT' && type(el) === 'file') return true
    if (el.tagName === 'LABEL') return !!el.control && !visible(el.control) && el.control.type !== 'file' && visible(el)
    if (!visible(el)) return false
    if (el.matches(PRESSABLE)) return true
    if (getComputedStyle(el).cursor !== 'pointer') return false
    const parent = parentOf(el)
    if (parent && getComputedStyle(parent).cursor === 'pointer') return false
    return !el.closest(PRESSABLE + ',label') && !el.querySelector(PRESSABLE) && !!clean(words(el))
  }

  // The text of an element that may hold a key, for the service to judge.
  const holding = (el) => {
    const typed = options.typed ?? []
    const worth = (text) => /[A-Za-z0-9_+\/=.-]{20}|PRIVATE KEY/.test(text) || typed.some((value) => text.includes(value))
    let text = ''
    if (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && !isButtonInput(el))) {
      if (type(el) === 'password' || type(el) === 'file') return ''
      if (el[SECRET]) return ''
      text = String(el.value)
    } else if (['CODE', 'PRE', 'SAMP', 'KBD', 'TD'].includes(el.tagName)) text = el.textContent
    else
      text = Array.from(el.childNodes)
        .filter((child) => child.nodeType === 3)
        .map((child) => child.data)
        .join(' ')
    text = text.trim().slice(0, 8000)
    return worth(text) ? text : ''
  }

  const formOf = (node) => node?.form ?? node?.closest('form') ?? null
  const submitOf = (form) =>
    form &&
    Array.from(form.getRootNode().querySelectorAll('button,input[type=submit],input[type=image]')).find(
      (button) => formOf(button) === form && !button.disabled && (button.tagName === 'INPUT' || button.type === 'submit'),
    )
  // The lines that name a total, as written. The figure may sit on the line below.
  const totalWords = /\b(total|amount due|due today|due now|you pay|you'll pay|to pay)\b|^amount\b/i
  const figure = /\d|[$€£¥]/
  const totals = new Map() // each element is read once, however many items sit inside it
  const totalsIn = (node) => {
    if (totals.has(node)) return totals.get(node)
    const lines = String(node.innerText ?? '').split('\n').map(clean).filter(Boolean)
    const found = []
    // Every line that names a total is read. A block or a line too long for that says so.
    let cut = String(node.innerText ?? '').length > 500_000
    for (let at = 0; at < lines.length && !cut; at++) {
      if (!totalWords.test(lines[at])) continue
      const line = figure.test(lines[at]) ? lines[at] : figure.test(lines[at + 1] ?? '') ? lines[at] + ' ' + lines[at + 1] : ''
      if (!line) continue
      cut = line.length > 500
      found.push(line.slice(0, 500))
    }
    // The mark readTotal knows.
    if (cut) found.push('\u0000cut')
    totals.set(node, found)
    return found
  }
  // The nearest block with a total in it, going on up while it only has parts of one.
  const part = /^\W*(?:(?:total )?(?:estimated )?(?:tax(?:es)?|vat|gst|shipping|delivery|fees?|handling|savings?|discounts?|saved|coupons?|promo\w*|items?|qty|quantity|units?)|you save|sub[- ]?total|line total)\b/i
  // The sums in those lines, without any clock or countdown beside them.
  const priced = /(?:[$€£¥₹₩₽₺₫₴₱₪฿]|\b(?:usd|eur|gbp|cad|aud|chf|sek|nok|dkk|pln|czk|huf|jpy|cny|inr|brl|mxn|nzd|hkd|sgd|zar|kr|zł|fr|rs)\.?)\s?\d(?:[\d.,'’\s]*\d)?(?:[kmb]\b)?|\d(?:[\d.,'’\s]*\d)?(?:[kmb]\b)?\s?(?:[$€£¥₹₩₽₺₫₴₱₪฿円]|(?:usd|eur|gbp|cad|aud|chf|sek|nok|dkk|pln|czk|huf|jpy|cny|inr|brl|mxn|nzd|hkd|sgd|zar|kr|zł)(?![a-z]))/gi
  const clock = /\b\d{1,3}(?::\d\d)+\b|\b\d+ ?(?:s|sec|seconds?|m|min|minutes?|h|hours?|d|days?)\b/gi
  const amounts = (lines) =>
    lines
      .map((line) => line.match(priced)?.join(' ') ?? line.replace(clock, '').replace(/\D+/g, ' ').trim())
      .filter(Boolean)
  const totalNear = (node) => {
    let best = []
    for (let at = node; at; at = parentOf(at)) {
      const found = totalsIn(at)
      if (found.length) best = found
      if (found.some((line) => !part.test(line))) break
    }
    return best
  }

  // What is written on it, which a page may name differently.
  const written = (node) => {
    if (!node || ['TEXTAREA', 'SELECT'].includes(node.tagName)) return ''
    if (node.tagName === 'INPUT') return isButtonInput(node) ? clean(node.value) : ''
    return clean(node.innerText)
  }

  // Everything a press is judged by. Any of it changing makes the ref old.
  const signature = (el) => {
    const at = el.ownerDocument.location.href
    if (el === document.body || el === document.documentElement) return JSON.stringify([at, amounts(totalNear(el))])
    const { role, name } = describe(el)
    const pressed = el.closest('button,a[href],[role=button],summary,label,[onclick]') ?? el
    const submit = submitOf(formOf(pressed))
    return JSON.stringify([
      role, name, holding(el), written(pressed), submit ? nameOf(submit) : '', written(submit), at, amounts(totalNear(pressed)),
    ])
  }

  if (options.mode === 'collect') {
    const rows = []
    const found = []
    const walk = (node) => {
      for (const el of node.children) {
        if (rows.length >= options.max || ['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD'].includes(el.tagName)) continue
        if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
          if (visible(el)) rows.push({ frame: true, i: found.push(el) - 1 })
          continue
        }
        const item = interactive(el)
        const holds = el.tagName !== 'OPTION' && (item || visible(el)) ? holding(el) : ''
        if (item || holds)
          rows.push({ i: found.push(el) - 1, item, holds, signature: signature(el), ...describe(el) })
        if (el.shadowRoot) walk(el.shadowRoot)
        walk(el)
      }
    }
    if (document.documentElement) walk(document.documentElement)
    return { rows, found }
  }

  if (options.mode === 'signature') return target.isConnected ? signature(target) : null
  if (options.mode === 'amounts') return amounts(totalNear(document.body)).join('\n')

  if (options.mode === 'read') {
    const field = target.tagName === 'INPUT' || target.tagName === 'TEXTAREA'
    return { field, text: String(field ? target.value : target.innerText ?? target.textContent).trim().slice(0, 20_000) }
  }

  if (options.mode === 'focused') {
    let el = document.activeElement
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
    return el
  }

  if (options.mode === 'remember') return void (target[SECRET] = true)

  // Whether typing here would change, or add to, a saved value.
  if (options.mode === 'secretBox') {
    const box = target.tagName === 'LABEL' ? target.control : target
    if (!box || !(box.tagName === 'INPUT' || box.tagName === 'TEXTAREA' || box.isContentEditable)) return false
    const value = String(box.tagName === 'INPUT' || box.tagName === 'TEXTAREA' ? box.value : box.textContent)
    return (!!box[SECRET] && value !== '') || options.typed.some((secret) => secret.length >= 4 && value.includes(secret))
  }

  // Resolves once nothing in the document has changed for a moment.
  if (options.mode === 'quiet')
    return new Promise((done) => {
      let timer
      const finish = () => {
        observer.disconnect()
        clearTimeout(timer)
        clearTimeout(limit)
        done()
      }
      const restart = () => {
        clearTimeout(timer)
        timer = setTimeout(finish, options.still)
      }
      const observer = new MutationObserver(restart)
      const limit = setTimeout(finish, options.most)
      observer.observe(document, { subtree: true, childList: true, characterData: true, attributes: true })
      restart()
    })

  // Blurred, and marked so the screenshot also paints over it.
  const blur = (el) => {
    if (el.hasAttribute('data-rgos-hidden')) return 0
    el.setAttribute('data-rgos-hidden', el.getAttribute('style') ?? '\u0000')
    el.style?.setProperty('filter', 'blur(9px)', 'important')
    el.style?.setProperty('-webkit-text-security', 'disc', 'important')
    return 1
  }
  if (options.mode === 'hide') return void blur(target)

  // Every element of this document, open shadow roots included.
  const everything = (root, out = []) => {
    for (const el of root.querySelectorAll('*')) {
      out.push(el)
      if (el.shadowRoot) everything(el.shadowRoot, out)
    }
    return out
  }

  if (options.mode === 'unhide') {
    for (const el of everything(document)) {
      const before = el.getAttribute('data-rgos-hidden')
      if (before === null) continue
      if (before === '\u0000') el.removeAttribute('style')
      else el.setAttribute('style', before)
      el.removeAttribute('data-rgos-hidden')
    }
    return
  }

  // Blurs every place that shows a typed value or is a secret box. Says how many were not yet.
  if (options.mode === 'guard') {
    const typed = options.typed.filter((value) => value.length >= 4).map(clean)
    const has = (text) => {
      const folded = String(text ?? '').replace(/\s+/g, ' ')
      return typed.some((value) => folded.includes(value))
    }
    let fresh = 0
    for (const el of everything(document)) {
      if (['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) {
        if (secretField(el) || has(el.value)) fresh += blur(el)
      } else if (has(el.textContent) && !Array.from(el.children).some((child) => has(child.textContent))) fresh += blur(el)
      if (el.shadowRoot && Array.from(el.shadowRoot.childNodes).some((node) => node.nodeType === 3 && has(node.data)))
        fresh += blur(el)
    }
    return fresh
  }

  // Where this very box is, and whether it can take this kind of saved value.
  if (options.mode === 'box') {
    const kind = target.tagName === 'INPUT' ? target.type : ''
    return {
      url: target.ownerDocument.location.href,
      origin: target.ownerDocument.defaultView.origin,
      password: kind === 'password' && visible(target) && target.checkVisibility({ opacityProperty: true }),
      input: kind === 'text' || kind === 'password',
      typed: !!target[SECRET],
    }
  }

  // 'about': what a click on this element, or this key, would press.
  let el = target
  if (!el || el === document.body || el === document.documentElement) el = null
  let pressed = el?.closest('button,a[href],[role=button],input,select,textarea,summary,label,[onclick]') ?? el
  if (options.key === 'enter' && pressed?.tagName === 'INPUT' && !isButtonInput(pressed) && type(pressed) !== 'file')
    pressed = submitOf(formOf(pressed)) ?? pressed
  const form = formOf(pressed)
  const submit = submitOf(form)

  const total = totalNear(pressed ?? document.body)

  return {
    label: pressed ? nameOf(pressed) : '',
    text: written(pressed),
    role: pressed ? roleOf(pressed) : '',
    tag: pressed ? pressed.tagName.toLowerCase() : '',
    type: pressed && ['INPUT', 'BUTTON'].includes(pressed.tagName) ? pressed.type : '',
    form: submit ? nameOf(submit) : '',
    formText: written(submit),
    total,
  }
}

// ---- Reading money ----

// Copied from rgos/server/web-spend.mjs, as the service is installed as one file.
// web.test.mjs holds the two to the same answers.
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

// Lines that count things or say what was saved are not amounts to pay.
const notAnAmount = /^\W*(?:total )?(?:savings?|discounts?|you save|saved|coupons?|promo\w*|items?(?! total)|qty|quantity|units?)\b/i
// Ways of writing that the app's reading would take for less than is meant.
const unclear = [
  /\d\s*[x×*]\s*\D{0,4}\d/i, // 3 x $10.00
  /\d\s*[.,]\s+\d|\d\s+[.,]\s*\d/, // $1 . 299
  /\d\s*(?:[–—]| - | to )\s*\D{0,4}\d/i, // a range
  /\bincl(?:\.|udes?|uding)?\s+\D{0,4}\d[\d.,]*\s*\D{0,4}(?:tax|vat|gst|fees?)\b/i, // incl. $2.40 tax
]

// Marks a block too long to have been read whole.
const CUT = '\u0000cut'
const MOST_LINES = 12

// What the lines of a total block come to. `total` is the line with the largest amount,
// '' when none is shown, and absent when they cannot be read for certain. A line about
// a part of the bill is chosen only when there is no other. `totalText` holds the
// lines that matter most, as written.
export function readTotal(given) {
  const lines = given.filter((line) => line !== CUT)
  if (!lines.length) return given.length ? { totalText: '' } : { total: '' }
  const counting = lines.filter((line) => !notAnAmount.test(line))
  const main = counting.filter((line) => !aside.test(line))
  const kept = main.length ? main : counting
  const sums = new Map(
    kept.map((line) => [line, unclear.some((way) => way.test(line)) ? { unreadable: true } : readSum(line, true)]),
  )
  // Never by place: the chosen kind first, then what cannot be read, then the largest.
  const weight = (line) => (sums.has(line) ? (sums.get(line)?.unreadable ? Infinity : (sums.get(line)?.value ?? 0)) : -1)
  const shown = new Set([...lines.keys()].sort((a, b) => weight(lines[b]) - weight(lines[a]) || a - b).slice(0, MOST_LINES))
  const totalText = lines.filter((_, at) => shown.has(at)).join('\n')
  if (given.length !== lines.length) return { totalText }
  if (!kept.length) return { total: '', totalText }
  const read = [...sums].filter(([, sum]) => sum)
  if (read.some(([, sum]) => sum.unreadable || sum.unit !== read[0][1].unit)) return { totalText }
  const largest = read.sort((a, b) => b[1].value - a[1].value)[0]
  return { total: largest?.[0] ?? '', totalText }
}

// ---- Keys that may be pressed ----

// An allow list: a chord this does not know is refused, whatever it would have done.
const NAMED = Object.fromEntries(
  ['Enter', 'NumpadEnter', 'Tab', 'Escape', 'Backspace', 'Delete', 'Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft',
    'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown', 'F5'].map((name) => [name.toLowerCase(), name]),
)
Object.assign(NAMED, { '\n': 'Enter', '\r': 'Enter', ' ': 'Space' })
const MODIFIER = /^(shift|control|meta|alt|controlormeta)(left|right)?$/i
const NO_KEY = 'That key is not available. Use look and click instead.'

// { press, activates, edits } for an allowed key, or nothing.
export function parseKey(raw) {
  const text = String(raw ?? '')
  // The last part is the key, which may itself be "+".
  const cut = text.length < 2 ? -1 : text.endsWith('++') ? text.length - 2 : text.lastIndexOf('+')
  const key = text.slice(cut + 1)
  const held = cut < 0 ? [] : text.slice(0, cut).split('+')
  if (!held.every((name) => MODIFIER.exec(name)?.[1].toLowerCase() === 'shift') || held.length > 1) return
  const named = Object.hasOwn(NAMED, key.toLowerCase()) ? NAMED[key.toLowerCase()] : undefined
  if (named && held.length && named !== 'Tab') return
  if (!named && !/^[^\p{C}\p{Z}]$/u.test(key)) return
  const press = named ?? key
  return {
    press: held.length ? 'Shift+' + press : press,
    // These can press the control that has the focus, so it must be the one that was judged.
    activates: ['Enter', 'NumpadEnter', 'Space'].includes(press),
    edits: !named || ['Space', 'Backspace', 'Delete'].includes(press),
  }
}

// ---- Turns ----

// Work done one piece at a time. A piece has `turnMs` from the moment its turn starts, not
// from when it joined the line. One still waiting after `waitMs` is refused and never runs.
export function createTurns({ turnMs, waitMs }) {
  let line = Promise.resolve()
  return (work) =>
    new Promise((resolve, reject) => {
      let refused = false
      const waiting = setTimeout(() => {
        refused = true
        reject(new Refuse('The browser is busy. Try again in a moment.', 429))
      }, waitMs)
      line = line.then(() => {
        if (refused) return
        clearTimeout(waiting)
        const result = Promise.resolve().then(work)
        result.then(resolve, reject)
        // A page that hangs does not hold the others up for ever.
        let limit
        return Promise.race([result.catch(() => {}), new Promise((done) => (limit = setTimeout(done, turnMs)))])
          .finally(() => clearTimeout(limit))
      })
    })
}

// ---- The browser ----

const MIME = {
  csv: 'text/csv', txt: 'text/plain', pdf: 'application/pdf', png: 'image/png', jpg: 'image/jpeg',
  jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', json: 'application/json',
  zip: 'application/zip', mp4: 'video/mp4', mov: 'video/quicktime', mp3: 'audio/mpeg',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
}

export function createWeb({
  chromium, profile, downloads, launch = {}, gate = addressGate(),
  // `plainHttp` (host:port) may take a saved value without https, for the local test server only.
  plainHttp = [], maxDownload = MAX_FILE,
  // How long a press may wait for the tabs ahead of it.
  waitMs = 30_000,
  // How long a page may go on changing after a press before it is read as it is.
  settleMs = 5000,
  maxTabs = 4, idleMs = 30 * 60_000, actionMs = 10_000, loadMs = 30_000, callMs = 70_000, downloadMs = 120_000,
} = {}) {
  const tabs = new Map() // bot id → its tab, kept after the tab closes so refs are never numbered twice
  const typed = new Set() // secret values typed since start; never shown again
  let browser // a promise of the browser context while it runs
  let started // the last one started, to tell a crash from a close
  let live // the context itself, once it has started
  let closing = Promise.resolve()
  let used = 0
  let downloading = Promise.resolve() // one download at a time, so its size can be watched
  // One tab at a time is in front, taking input. A turn outlasts a trial click and the click.
  const takeTurn = createTurns({ turnMs: 2 * actionMs + 5000, waitMs })
  let holder // the page whose turn it is

  const isOpen = (tab) => tab.pages.length > 0 || tab.opening
  const current = (tab) => tab.pages.at(-1)
  const tabOf = (page) => [...tabs.values()].find((tab) => tab.pages.includes(page))

  // Every spelling of a typed secret, longest first.
  function hide(text) {
    if (typeof text !== 'string' || !text) return ''
    const forms = []
    for (const value of typed) {
      forms.push(value, value.replace(/\s+/g, ' ').trim(), JSON.stringify(value).slice(1, -1))
      try {
        forms.push(encodeURIComponent(value), new URLSearchParams({ v: value }).toString().slice(2))
      } catch {}
    }
    for (const form of forms.sort((a, b) => b.length - a.length))
      if (form.length >= 4) text = text.replaceAll(form, '[the saved value]')
    return text
  }
  // Chromium forgets sign-ins without an end date when it closes, so they are kept beside the profile.
  const sessionFile = join(profile, 'rgos-session.json')
  async function keepSignIns(context) {
    try {
      const cookies = (await context.cookies()).filter((cookie) => cookie.expires === -1)
      writeFileSync(sessionFile, JSON.stringify(cookies), { mode: 0o600 })
    } catch {} // The browser is going away. What was kept before stays.
  }
  const address = (url) => maskKeys(hide(url), () => '[a key]', { known: true })

  // Headless Chromium calls itself HeadlessChrome, which many sites refuse. The rest of what it
  // says about itself, and that it is automated, is left as it is.
  let userAgent
  async function plainUserAgent() {
    let probe
    try {
      probe = await chromium.launch({ headless: true, chromiumSandbox: true, timeout: 30_000, ...launch })
      const page = await probe.newPage()
      return (await page.evaluate(() => navigator.userAgent)).replace('HeadlessChrome', 'Chrome')
    } catch (error) {
      // The browser still works under its own name. Asked again at the next start.
      console.error('The browser could not be asked its name.', error.name)
    } finally {
      await probe?.close().catch(() => {})
    }
  }

  async function startBrowser() {
    await closing
    rmSync(downloads, { recursive: true, force: true })
    mkdirSync(downloads, { recursive: true, mode: 0o700 })
    mkdirSync(profile, { recursive: true, mode: 0o700 })
    userAgent ??= await plainUserAgent()
    const context = await chromium.launchPersistentContext(profile, {
      ...(userAgent && { userAgent }),
      headless: true,
      // Without this Playwright starts Chromium with --no-sandbox.
      chromiumSandbox: true,
      acceptDownloads: true,
      downloadsPath: downloads,
      viewport: { width: 1280, height: 900 },
      // A service worker would fetch addresses that are never checked.
      serviceWorkers: 'block',
      timeout: 30_000,
      ...launch,
    })
    context.setDefaultTimeout(actionMs)
    context.setDefaultNavigationTimeout(loadMs)
    try {
      await context.addCookies(JSON.parse(readFileSync(sessionFile, 'utf8')))
    } catch (error) {
      if (error.code !== 'ENOENT') console.error('Earlier sign-ins could not be restored.', error.name)
    }
    await context.route('**/*', async (route) => {
      const request = route.request()
      const url = request.url()
      try {
        if (/^(data|blob|about):/i.test(url) || (await gate(url))) return await route.continue()
        const page = request.frame()?.page()
        const tab = page && tabOf(page)
        // A refused picture or inner frame is just missing. A refused page is said out loud.
        if (tab && request.isNavigationRequest() && request.frame() === page.mainFrame()) tab.refused = true
        await route.abort('blockedbyclient')
      } catch {} // The page closed while its request was being judged.
    })
    // Redirects are not offered to the route above, so they are judged as they happen.
    context.on('request', (request) => {
      let page
      try {
        page = request.frame().page()
      } catch {
        return
      }
      const tab = tabOf(page)
      if (!tab) return
      if (request.isNavigationRequest()) tab.loading.add(request)
      else if (['fetch', 'xhr'].includes(request.resourceType())) tab.fetching.add(request)
      // A redirected page or inner frame could be read, so the whole page is dropped.
      if (!request.redirectedFrom() || !request.isNavigationRequest()) return
      const judged = gate(request.url()).then((ok) => {
        if (ok) return
        tab.refused = true
        return page.goto('about:blank').catch(() => {})
      })
      // Nothing of the page is read until this is settled.
      tab.judging.push(judged)
    })
    const settled = (request) => {
      for (const tab of tabs.values()) {
        tab.loading.delete(request)
        tab.fetching.delete(request)
      }
    }
    context.on('requestfinished', settled)
    context.on('requestfailed', settled)
    live = context
    context.once('close', () => {
      if (live === context) live = undefined
      // Only a browser that ended by itself: closeBrowser has already let go of it.
      if (browser !== started) return
      browser = undefined
      for (const tab of tabs.values()) forget(tab)
    })
    return context
  }

  function context() {
    if (browser) return browser
    started = startBrowser().catch((error) => {
      if (browser === started) browser = undefined
      console.error('Chromium could not start.', String(error?.message).split('\n').slice(0, 3).join(' '))
      throw new Refuse('The browser could not start on the server.', 503)
    })
    browser = started
    return browser
  }

  async function closeBrowser() {
    const running = browser
    if (!running) return
    browser = undefined
    live = undefined
    closing = running
      .then(async (context) => {
        await keepSignIns(context)
        await context.close()
      })
      .catch(() => {})
    await closing
  }

  function forget(tab) {
    clearTimeout(tab.idle)
    tab.pages = []
    tab.secretFields = []
    tab.judged = null
    tab.snapshot = null
    tab.refused = false
    tab.judging = []
    tab.loading.clear()
    tab.fetching.clear()
  }

  async function drop(tab) {
    const pages = tab.pages
    forget(tab)
    await Promise.all(pages.map((page) => page.close().catch(() => {})))
    if (![...tabs.values()].some(isOpen)) await closeBrowser()
  }

  function attach(tab, page) {
    tab.pages.push(page)
    tab.snapshot = null
    // A handful of popups at most.
    if (tab.pages.length > 4) tab.pages.splice(1, 1)[0].close().catch(() => {})
    page.on('popup', (popup) => {
      attach(tab, popup)
      // A new window comes to the front by itself. One that opens during another bot's turn
      // gives the front back; its own bot's next press brings it forward in its turn.
      if (holder && !tab.pages.includes(holder)) holder.bringToFront().catch(() => {})
    })
    page.on('close', () => {
      const at = tab.pages.indexOf(page)
      if (at < 0) return
      if (at === tab.pages.length - 1) tab.snapshot = null
      tab.pages.splice(at, 1)
    })
    page.on('framenavigated', (frame) => {
      if (frame === page.mainFrame() && page === current(tab) && tab.snapshot) tab.snapshot.stale = true
    })
    page.on('dialog', (dialog) => {
      const message = hide(dialog.message())
      // Yes to anything but a question about money: that press was not checked.
      const money = /[$€£]\s?\d|\b(buy|pay|purchase|order|subscri\w*|charge[ds]?|upgrade|billed?)\b/i.test(message)
      const yes = dialog.type() === 'beforeunload' || !money
      if (message) tab.notices.push(`The page asked: "${clip(message, 200)}" (answered ${yes ? 'OK' : 'Cancel'})`)
      ;(yes ? dialog.accept() : dialog.dismiss()).catch(() => {})
    })
    page.on('download', (download) => {
      if (tab.wantsDownload) return tab.wantsDownload(download)
      tab.notices.push('A file download was not kept. Use the download move to get a file.')
      download.cancel().catch(() => {})
    })
  }

  async function makeRoom(tab) {
    const others = [...tabs.values()].filter((other) => other !== tab && isOpen(other))
    if (others.length < maxTabs) return
    const idle = others.filter((other) => !other.busy && !other.opening).sort((a, b) => a.used - b.used)[0]
    if (!idle) throw new Refuse('The browser is busy with four other bots. Try again shortly.', 429)
    const pages = idle.pages
    forget(idle)
    await Promise.all(pages.map((page) => page.close().catch(() => {})))
  }

  async function ensurePage(tab) {
    if (current(tab)) return current(tab)
    const room = makeRoom(tab) // Chooses before this tab counts, and before anything can run between.
    tab.opening = true
    try {
      await room
      const running = await context()
      // A new tab comes to the front, so it waits its turn like a press.
      return await takeTurn(async () => {
        const page = await running.newPage()
        attach(tab, page)
        return page
      })
    } finally {
      tab.opening = false
    }
  }

  // Calls for one bot run one after another.
  function queued(bot, signal, ms, work) {
    if (typeof bot !== 'string' || !bot || bot.length > 200) throw new Refuse('Say which bot this is.')
    let tab = tabs.get(bot)
    if (!tab)
      tabs.set(bot, (tab = { pages: [], chain: Promise.resolve(), busy: 0, used: 0, counter: 0, notices: [], secretFields: [], judging: [], loading: new Set(), fetching: new Set() }))
    tab.busy++
    clearTimeout(tab.idle)
    const result = tab.chain.then(async () => {
      if (signal?.aborted) throw new Refuse(CANCELLED)
      clearTimeout(tab.idle)
      let timer
      const late = new Promise((_, reject) => {
        timer = setTimeout(() => {
          reject(new Refuse('The browser took too long, so the tab was closed. Open the page again.', 504))
          drop(tab).catch(() => {})
        }, ms)
      })
      try {
        return await Promise.race([work(tab), late])
      } finally {
        clearTimeout(timer)
        // After every call too, so a restart or a crash loses no sign-in.
        if (live) await keepSignIns(live)
      }
    })
    tab.chain = result
      .catch(() => {})
      .finally(() => {
        tab.busy--
        tab.used = ++used
        clearTimeout(tab.idle)
        if (!tab.busy && tab.pages.length) {
          tab.idle = setTimeout(() => drop(tab).catch(() => {}), idleMs)
          tab.idle.unref?.()
        } else if (![...tabs.values()].some((other) => isOpen(other) || other.busy)) closeBrowser().catch(() => {})
      })
    return result
  }

  function opened(tab) {
    const page = current(tab)
    if (!page) throw new Refuse(NO_PAGE)
    return page
  }

  // Chromium can drop clicks and keys on a tab that is not the one in front, and says nothing:
  // the press "works" and the page never hears of it. So each one brings its tab forward, and no
  // other tab may do so until it is done.
  function inFront(page, work) {
    return takeTurn(async () => {
      holder = page
      try {
        await page.bringToFront()
        return await work()
      } finally {
        if (holder === page) holder = undefined
      }
    })
  }

  // After a press: until what it started has arrived and the page has stopped changing.
  async function afterPress(tab) {
    const end = Date.now() + settleMs
    do {
      await settle(tab)
      const page = current(tab)
      if (!page) return
      try {
        await page.mainFrame().evaluate(inPage, { mode: 'quiet', still: 500, most: Math.max(500, end - Date.now()) })
      } catch {
        continue // The page moved to another while it was watched: watch that one.
      }
      if (!tab.fetching.size && !tab.loading.size) return
      await sleep(100)
    } while (Date.now() < end)
  }

  async function settle(tab) {
    await sleep(300)
    const end = Date.now() + loadMs
    while (tab.loading.size && Date.now() < end) await sleep(100)
    const page = current(tab)
    if (!page) return
    await page.waitForLoadState('domcontentloaded', { timeout: loadMs }).catch(() => {})
    await page.waitForLoadState('networkidle', { timeout: 2500 }).catch(() => {})
  }

  async function refusedCheck(tab) {
    while (tab.judging.length) await tab.judging.shift()
    if (!tab.refused) return
    tab.refused = false
    tab.snapshot = null
    await current(tab)?.goto('about:blank').catch(() => {})
    throw new Refuse(REFUSED, 403)
  }

  // Every element and text of one frame, with the frames inside it in their place.
  async function collect(frame, out, depth) {
    const handle = await frame.evaluateHandle(inPage, { mode: 'collect', max: ITEM_ALL * 2, typed: [...typed] })
    const rows = await handle.evaluate((result) => result.rows)
    const found = await handle.getProperty('found')
    const elements = await found.getProperties()
    const text = (await frame.evaluate(() => document.body?.innerText ?? '')).trim()
    if (text) out.texts.push(depth ? '[inside a frame]\n' + text : text)
    for (const row of rows) {
      const element = elements.get(String(row.i))?.asElement()
      if (!element) continue
      if (!row.frame) {
        out.rows.push({ ...row, element, frame })
        continue
      }
      const inner = await element.contentFrame()
      // A frame that goes away while it is read is left out.
      if (inner && depth < 3 && ++out.frames <= 20) await collect(inner, out, depth + 1).catch(() => {})
    }
    await found.dispose()
    await handle.dispose()
  }

  async function read(tab) {
    const page = opened(tab)
    for (let attempt = 0; ; attempt++) {
      try {
        const out = { rows: [], texts: [], frames: 0 }
        await collect(page.mainFrame(), out, 0)
        return { ...out, page, title: await page.title() }
      } catch (error) {
        // The page moved on while it was being read.
        if (attempt >= 3 || page.isClosed()) throw error
        await settle(tab)
      }
    }
  }

  async function snapshot(tab) {
    const { rows, texts, page, title } = await read(tab)
    const refs = new Map()
    const keyRefs = new Map()
    const items = []
    const placeholder = (ref) => `[a key on the page: use save_key with ${ref}]`
    // A link or button that nothing names is no use to a bot, so it takes no line.
    const named = (row) => row.item && (!!row.name || !['link', 'button'].includes(row.role))
    const listed = rows.filter((row) => named(row) || findKeys(hide(row.holds)).length).slice(0, ITEM_ALL)
    // A control in a frame is judged by the total on the page around it too.
    const outer = listed.some((row) => row.frame !== page.mainFrame()) ? await pageTotal(page) : ''
    for (const row of listed) {
      row.ref = 'e' + ++tab.counter
      refs.set(row.ref, { element: row.element, frame: row.frame, signature: row.signature, outer })
      const held = hide(row.holds)
      for (const [start, end] of findKeys(held)) {
        const key = held.slice(start, end)
        if (!keyRefs.has(key)) keyRefs.set(key, row.ref)
      }
    }
    const masked = (text) => {
      let out = hide(text)
      for (const [key, ref] of [...keyRefs].sort((a, b) => b[0].length - a[0].length))
        out = out.replaceAll(key, placeholder(ref))
      return maskKeys(out, () => '[a key on the page]')
    }
    const label = (text, ref) => {
      const out = masked(text)
      // A placeholder is never cut in half.
      return out.includes('[a key on the page') ? out.replaceAll('[a key on the page]', placeholder(ref)).slice(0, 300) : clip(out)
    }
    for (const row of listed) {
      if (!named(row)) {
        items.push(`[${row.ref}] text ${placeholder(row.ref)}`)
        continue
      }
      let line = `[${row.ref}] ${row.role} "${label(row.name, row.ref)}"`
      if (row.value) line += ` = "${label(row.value, row.ref)}"`
      if (row.options) line += ` (options: ${row.options.map((option) => clip(masked(option), 40)).join(' | ')})`
      if (row.checked) line += ' (checked)'
      if (row.disabled) line += ' (disabled)'
      items.push(line)
    }
    const notices = tab.notices.splice(0).map(masked)
    const text = masked([...notices, ...texts].join('\n\n'))
    const pieces = slices(slices(text, TEXT_ALL)[0], TEXT_SLICE)
    tab.snapshot = { refs, items, pieces, at: 0, url: address(page.url()), title: clip(masked(title), 200), stale: false }
    // Anything that moved while it was read makes these refs old.
    if (page !== current(tab)) tab.snapshot.stale = true
    return view(tab.snapshot)
  }

  function view(shot) {
    const from = shot.at * ITEM_SLICE
    return {
      url: shot.url,
      title: shot.title,
      text: shot.pieces[shot.at] ?? '',
      items: shot.items.slice(from, from + ITEM_SLICE),
      more: shot.at + 1 < shot.pieces.length || from + ITEM_SLICE < shot.items.length,
    }
  }

  async function element(tab, ref) {
    opened(tab)
    const name = String(ref ?? '').replace(/[[\]\s]/g, '')
    const entry = !tab.snapshot?.stale && tab.snapshot?.refs.get(name)
    if (!entry) throw new Refuse(STALE, 409)
    // Gone, or relabelled since it was listed: what would be pressed is no longer what was named.
    if ((await seal(entry.element)) !== entry.signature) throw new Refuse(STALE, 409)
    if (entry.frame !== current(tab).mainFrame() && (await pageTotal(current(tab))) !== entry.outer)
      throw new Refuse(STALE, 409)
    return entry
  }

  const seal = (element) => element.evaluate(inPage, { mode: 'signature', typed: [...typed] }).catch(() => null)
  const pageTotals = async (page) => (await page.mainFrame().evaluate(inPage, { mode: 'about' })).total
  const pageTotal = (page) => page.mainFrame().evaluate(inPage, { mode: 'amounts' })

  // The element with the focus, followed down through frames.
  async function focusOf(page) {
    let frame = page.mainFrame()
    for (let depth = 0; ; depth++) {
      const target = (await frame.evaluateHandle(inPage, { mode: 'focused' })).asElement()
      const inner = depth < 5 && (await target?.contentFrame())
      if (!inner) return { target, frame }
      frame = inner
    }
  }

  const same = async (one, other) =>
    !one || !other ? one === other : one.evaluate((a, b) => a === b, other).catch(() => false)

  const call = (bot, signal, work) => queued(bot, signal, callMs, work)

  function open(bot, url, signal) {
    return call(bot, signal, async (tab) => {
      let target = String(url ?? '').trim()
      if (!/^[a-z][a-z0-9+.-]*:/i.test(target) || /^[^/]+\.[^/]+:\d+/.test(target)) target = 'https://' + target
      if (!/^https?:\/\//i.test(target) || !(await gate(target))) throw new Refuse(REFUSED, 403)
      const page = await ensurePage(tab)
      tab.refused = false
      tab.snapshot = null
      if (signal?.aborted) throw new Refuse(CANCELLED)
      try {
        const response = await page.goto(target, { waitUntil: 'domcontentloaded' })
        for (let request = response?.request(); request; request = request.redirectedFrom())
          if (!(await gate(request.url()))) tab.refused = true
      } catch (error) {
        await refusedCheck(tab)
        const message = String(error?.message)
        if (/Download is starting/i.test(message))
          throw new Refuse('That address is a file. Open the page that links to it and use the download move.')
        if (error?.name !== 'TimeoutError') {
          const code = /net::(ERR_[A-Z0-9_]+)/.exec(message)?.[1]
          throw new Refuse('That page could not be opened' + (code ? ` (${code})` : '') + '. Check the address.')
        }
        tab.notices.push('The page is still loading. Look again in a moment.')
      }
      await settle(tab)
      await refusedCheck(tab)
      return snapshot(tab)
    })
  }

  function look(bot, { more } = {}, signal) {
    return call(bot, signal, async (tab) => {
      opened(tab)
      if (tab.loading.size) await settle(tab)
      await refusedCheck(tab)
      if (!more) return snapshot(tab)
      const shot = tab.snapshot
      if (!shot || shot.stale) throw new Refuse(STALE, 409)
      if (!view(shot).more) throw new Refuse('There is no more of this page.')
      shot.at++
      return view(shot)
    })
  }

  // Where a box is, refused unless a saved value may be typed there: its own document, over
  // https, with an address that is really its origin, and in no sandboxed frame.
  async function ownPage(field, frame) {
    for (let at = frame; at.parentFrame(); at = at.parentFrame())
      if (await (await at.frameElement()).evaluate((node) => node.hasAttribute('sandbox')))
        throw new Refuse(NOT_ITS_PAGE, 403)
    const box = await field.evaluate(inPage, { mode: 'box' })
    let url
    try {
      url = new URL(box.url)
    } catch {}
    const secure = url?.protocol === 'https:' || (url?.protocol === 'http:' && plainHttp.includes(url.host))
    if (!secure || url.origin !== box.origin) throw new Refuse(NOT_ITS_PAGE, 403)
    return { ...box, origin: url.origin }
  }

  function where(bot, { ref } = {}, signal) {
    return call(bot, signal, async (tab) => {
      const { element: field, frame } = await element(tab, ref)
      const box = await ownPage(field, frame)
      return { url: box.url, origin: box.origin }
    })
  }

  function about(bot, { ref, key } = {}, signal) {
    return call(bot, signal, async (tab) => {
      const page = opened(tab)
      const pressing = key === undefined ? undefined : /enter$|^[\r\n]$/i.test(String(key)) ? 'enter' : 'other'
      let target = null
      let frame = page.mainFrame()
      if (ref !== undefined) ({ element: target, frame } = await element(tab, ref))
      else if (pressing) ({ target, frame } = await focusOf(page))
      else throw new Refuse('Name a ref or a key.')
      // A key is later pressed only on this very element, looking as it does now.
      let token
      if (pressing) {
        token = randomUUID()
        tab.judged = {
          token,
          target,
          signature: target && (await seal(target)),
          outer: frame === page.mainFrame() ? '' : await pageTotal(page),
        }
      }
      const found = target
        ? await target.evaluate(inPage, { mode: 'about', key: pressing })
        : await frame.evaluate(inPage, { mode: 'about' })
      if (!found.total.length && frame !== page.mainFrame()) found.total = await pageTotals(page)
      const sum = readTotal(found.total.map((line) => maskKeys(hide(line), () => '[a key]')))
      const say = (text) => clip(maskKeys(hide(text), () => '[a key]'), 200)
      const label = say(found.label)
      const form = say(found.form)
      const text = say(found.text)
      const formText = say(found.formText)
      return {
        label,
        ...(text && text !== label && { text }),
        role: found.role,
        tag: found.tag,
        ...(found.type && { type: found.type }),
        form,
        ...(formText && formText !== form && { formText }),
        url: address(page.url()),
        ...(frame !== page.mainFrame() && { frame: address(frame.url()).slice(0, 500) }),
        ...sum,
        ...(token && { token }),
      }
    })
  }

  // `press.sent` is set just before anything that could press: after it, nothing is certain.
  async function perform(tab, move, signal, press) {
    const page = opened(tab)
    const stop = () => {
      if (signal?.aborted || press.late) throw new Refuse(CANCELLED)
    }
    const send = () => {
      stop()
      press.sent = true
    }
    // Everything a click needs is tried first without clicking.
    const click = (target) =>
      inFront(page, async () => {
        await target.click({ trial: true }).catch(unclickable)
        // Hovering over it may have changed what it says.
        await element(tab, move.ref)
        send()
        await target.click()
      })
    const kind = move?.do
    if (kind === 'press') {
      const key = parseKey(move.key)
      if (!key) throw new Refuse(NO_KEY)
      // Judged with the tab already in front, as coming forward can move the focus.
      return inFront(page, async () => {
        const judged = tab.judged
        tab.judged = null
        const { target, frame } = await focusOf(page)
        if (key.edits && (await holdsSecret(tab, target))) throw new Refuse(SECRET_BOX, 403)
        if (key.activates) {
          const unchanged =
            judged &&
            (!move.token || move.token === judged.token) &&
            (await same(target, judged.target)) &&
            (!target || (await seal(target)) === judged.signature) &&
            (frame === page.mainFrame() || (await pageTotal(page)) === judged.outer)
          if (!unchanged) throw new Refuse(STALE, 409)
        }
        send()
        try {
          await page.keyboard.press(key.press)
        } catch (error) {
          if (!/Unknown key/i.test(error.message)) throw error
          press.sent = false
          throw new Refuse(NO_KEY)
        }
      })
    }
    if (!['click', 'type', 'choose', 'upload', 'download'].includes(kind)) throw new Refuse('There is no such move.')
    const { element: target, frame } = await element(tab, move.ref)
    stop()
    if (kind === 'click') {
      await click(target)
    } else if (kind === 'type') {
      const value = String(move.value ?? '')
      if (!move.secret && ((await holdsSecret(tab, target)) || (await holdsSecret(tab, (await focusOf(page)).target))))
        throw new Refuse(SECRET_BOX, 403)
      if (move.secret) {
        if (!value) throw new Refuse('That saved value is empty.')
        // Looked at again now, on the very box about to be typed into.
        const box = await ownPage(target, frame)
        if (box.origin !== move.origin) throw new Refuse(NOT_ITS_PAGE, 403)
        if (move.kind === 'login' && !box.password) throw new Refuse(LOGIN_BOX, 403)
        if (move.kind !== 'login' && !box.input) throw new Refuse(ENV_BOX, 403)
        tab.secretFields.push(target)
        if (typed.size >= 200) typed.delete(typed.values().next().value)
        typed.add(value)
        await target.evaluate(inPage, { mode: 'remember' })
      }
      const cannot = 'That could not be typed into. Look again and pick a text box.'
      if (!(await target.isEditable().catch(() => false))) throw new Refuse(cannot)
      await inFront(page, async () => {
        // A box can send its form by itself once filled, so typing counts as sent too.
        send()
        try {
          await target.fill(value)
        } catch {
          // Never the error itself: it repeats what was being typed.
          throw new Refuse(cannot)
        }
        if (move.submit) {
          stop()
          await target.press('Enter')
        }
      })
    } else if (kind === 'choose') {
      if ((await target.evaluate((el) => el.tagName)) !== 'SELECT')
        throw new Refuse('That is not a drop-down list. Click it and pick from what appears.')
      const option = String(move.option ?? '')
      const value = await target.evaluate((el, wanted) => {
        const fold = (text) => text.replace(/\s+/g, ' ').trim().toLowerCase()
        const options = Array.from(el.options)
        return (options.find((o) => fold(o.label) === fold(wanted)) ?? options.find((o) => o.value === wanted))?.value ?? null
      }, option)
      if (value === null) throw new Refuse('That list has no such choice. Look again for the choices.')
      if (!(await target.isEnabled())) throw new Refuse('That list cannot be changed.')
      send()
      await target.selectOption({ value })
    } else if (kind === 'upload') {
      const name = String(move.name || 'file').split('/').pop()
      const file = {
        name,
        mimeType: MIME[name.split('.').pop().toLowerCase()] ?? 'application/octet-stream',
        buffer: Buffer.from(String(move.base64 ?? ''), 'base64'),
      }
      if (file.buffer.length > MAX_FILE) throw new Refuse('That file is over 25 MB.')
      if (await target.evaluate((el) => el.tagName === 'INPUT' && el.type === 'file')) {
        send()
        await target.setInputFiles(file)
      } else {
        const chooser = page.waitForEvent('filechooser', { timeout: actionMs }).catch(() => null)
        await click(target)
        const found = await chooser
        if (!found) throw new Refuse('Clicking that did not ask for a file. Look again.')
        await found.setFiles(file)
      }
    } else return download(tab, target, click)
  }

  // A box a saved value went into, or one that now shows such a value.
  async function holdsSecret(tab, element) {
    if (!element) return false
    if (await element.evaluate(inPage, { mode: 'secretBox', typed: [...typed] })) return true
    // The page can drop the mark, so the boxes are remembered here as well.
    for (const field of tab.secretFields)
      if (await same(element, field)) return element.evaluate((el) => !!el.value).catch(() => false)
    return false
  }

  function unclickable(error) {
    if (error?.name !== 'TimeoutError') throw error
    throw new Refuse('That could not be clicked. It may be disabled or covered by something. Look again.')
  }

  function download(tab, target, click) {
    const result = downloading.then(() => fetchFile(tab, target, click))
    downloading = result.catch(() => {})
    return result
  }

  // Playwright tells nothing of progress, so the folder it writes into is watched.
  function tooBig() {
    return readdirSync(downloads).some((name) => {
      try {
        return statSync(join(downloads, name)).size > maxDownload
      } catch {
        return false // Gone between the listing and the look.
      }
    })
  }

  async function fetchFile(tab, target, click) {
    const { promise, resolve } = Promise.withResolvers()
    tab.wantsDownload = resolve
    const limit = `That download is over ${Math.round(maxDownload / MB)} MB.`
    let timer
    let watch
    try {
      await click(target)
      const file = await Promise.race([
        promise,
        new Promise((done) => (timer = setTimeout(done, loadMs))),
      ])
      if (!file) throw new Refuse('Clicking that did not download a file. Look again.')
      let over = false
      watch = setInterval(() => {
        if (over || !tooBig()) return
        over = true
        file.cancel().catch(() => {})
      }, 50)
      try {
        const path = await file.path().catch(() => {
          throw new Refuse(over ? limit : 'The download failed. Try again.')
        })
        if (over || statSync(path).size > maxDownload) throw new Refuse(limit)
        return { name: file.suggestedFilename(), base64: readFileSync(path).toString('base64') }
      } finally {
        await file.delete().catch(() => {})
      }
    } finally {
      clearTimeout(timer)
      clearInterval(watch)
      tab.wantsDownload = undefined
    }
  }

  // Every failure says for certain either that nothing was pressed (`untouched`), or that
  // the press went out and may have done its work.
  async function act(bot, move, signal) {
    const press = { sent: false, late: false }
    try {
      return await queued(bot, signal, move?.do === 'download' ? downloadMs : callMs, async (tab) => {
        await refusedCheck(tab)
        const file = await perform(tab, move, signal, press)
        await afterPress(tab)
        await refusedCheck(tab)
        // A slow shop: the old page is all there is to show, and pressing again would pay twice.
        if (press.sent && tab.loading.size) tab.notices.push(SENT)
        const page = await snapshot(tab)
        return file ? { ...page, file } : page
      })
    } catch (error) {
      // A call given up on must not press afterwards.
      press.late = true
      if (!press.sent) throw Object.assign(error, { untouched: true })
      const own = error instanceof Refuse && error.status !== 504 ? ' ' + error.message : ''
      if (!own) console.error('A press was sent and then failed.', error?.name)
      throw new Refuse(SENT + own, error.status ?? 500)
    }
  }

  // Run in every frame. A frame that cannot be checked stops the picture.
  async function everyFrame(page, options) {
    let total = 0
    for (const frame of page.frames())
      try {
        total += (await frame.evaluate(inPage, options)) ?? 0
      } catch (error) {
        if (!frame.isDetached()) throw error
      }
    return total
  }

  // A picture is read by the model. Keys, secret boxes, every box a value was typed into and
  // every place that shows such a value are blurred and painted over while it is taken.
  function shot(bot, signal) {
    return call(bot, signal, async (tab) => {
      await refusedCheck(tab)
      const { rows, page } = await read(tab)
      const keys = rows.filter((row) => row.holds && findKeys(row.holds).length).map((row) => row.element)
      try {
        for (let attempt = 0; attempt < 3; attempt++) {
          const guard = { mode: 'guard', typed: [...typed] }
          await everyFrame(page, guard)
          // A box that is gone with its page has nothing left to hide.
          for (const field of [...tab.secretFields, ...keys]) await field.evaluate(inPage, { mode: 'hide' }).catch(() => {})
          const png = await inFront(page, () =>
            page.screenshot({
              type: 'png',
              mask: page.frames().map((frame) => frame.locator('[data-rgos-hidden]')),
              maskColor: '#000000',
            }),
          )
          // Something that appeared while it was taken means another one.
          if (!(await everyFrame(page, guard))) return { base64: png.toString('base64') }
        }
        throw new Refuse('The page keeps showing new things, so no picture was taken. Try again.')
      } finally {
        await everyFrame(page, { mode: 'unhide' }).catch(() => {})
      }
    })
  }

  // The one way a key leaves the page: to the app, which saves it. Never to a model.
  function key(bot, { ref } = {}, signal) {
    return call(bot, signal, async (tab) => {
      const entry = await element(tab, ref)
      // A password, or a box a saved value went into, must not become a key any command can read.
      const box = await entry.element.evaluate(inPage, { mode: 'box' })
      let used = box.typed || (await entry.element.evaluate((el) => el.tagName === 'INPUT' && el.type === 'password'))
      for (const field of tab.secretFields)
        used ||= await entry.element.evaluate((el, other) => el === other, field).catch(() => false)
      if (used) throw new Refuse(NOT_A_KEY, 403)
      const { field, text } = await entry.element.evaluate(inPage, { mode: 'read' })
      const keys = findKeys(text)
      const found = keys.length === 1 ? text.slice(...keys[0]) : !keys.length && (field || !/\s/.test(text)) ? text : ''
      if (!found) throw new Refuse('That has no single key on it. Look again and name the one that shows the key.')
      // Nor may a page that repeats one, whole or in part.
      for (const value of typed)
        if (text.includes(value) || (found.length >= 6 && value.includes(found))) throw new Refuse(NOT_A_KEY, 403)
      return { value: found }
    })
  }

  // With start, proves Chromium and its sandbox work.
  async function health({ start } = {}) {
    if (start) {
      const running = await context()
      await takeTurn(async () => (await running.newPage()).close())
      if (![...tabs.values()].some((tab) => isOpen(tab) || tab.busy)) await closeBrowser()
    }
    return { ok: true, tabs: [...tabs.values()].filter(isOpen).length }
  }

  async function close() {
    for (const tab of tabs.values()) forget(tab)
    await closeBrowser()
  }

  return { open, look, where, about, act, shot, key, health, close }
}

// ---- The socket ----

const routes = {
  '/open': (web, body, signal) => web.open(body.bot, body.url, signal),
  '/look': (web, body, signal) => web.look(body.bot, body, signal),
  '/where': (web, body, signal) => web.where(body.bot, body, signal),
  '/about': (web, body, signal) => web.about(body.bot, body, signal),
  '/act': (web, body, signal) => web.act(body.bot, body.move, signal),
  '/shot': (web, body, signal) => web.shot(body.bot, signal),
  '/key': (web, body, signal) => web.key(body.bot, body, signal),
  '/health': (web, body) => web.health(body),
}
// An upload of 25 MB in base64, and room for the rest.
const MAX_REQUEST = 36 * MB

async function parse(req) {
  const chunks = []
  let bytes = 0
  // Too much is still read to the end, so the caller gets the reply instead of a broken pipe.
  for await (const chunk of req) if ((bytes += chunk.length) <= MAX_REQUEST) chunks.push(chunk)
  if (bytes > MAX_REQUEST) throw new Refuse('The request is too large.')
  let body
  try {
    body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw new Refuse('The request is not valid JSON.')
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Refuse('The request must be a JSON object.')
  return body
}

export function createWebServer(web) {
  return createServer(async (req, res) => {
    const gone = new AbortController()
    res.once('close', () => {
      if (!res.writableFinished) gone.abort()
    })
    let status = 200
    let reply
    let body
    try {
      const route = Object.hasOwn(routes, req.url) ? routes[req.url] : undefined
      if (!route) throw new Refuse('There is no such action.', 404)
      if (req.method !== 'POST') throw new Refuse('Use POST.', 405)
      body = await parse(req)
      reply = await route(web, body, gone.signal)
    } catch (error) {
      if (error instanceof Refuse) {
        status = error.status
        reply = { error: error.message }
      } else {
        // The first line only, and nothing at all when a value was being typed.
        const detail = body?.move?.secret ? '' : String(error?.message).split('\n')[0].slice(0, 300)
        console.error('Browser request failed.', req.url, error?.name, detail)
        status = 500
        reply = { error: 'The browser could not do that. Look again.' }
      }
      if (error?.untouched === true) reply.untouched = true
    }
    if (res.destroyed) return
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply))
  })
}

// True when this process can connect to a listener on 127.0.0.1, which the unit forbids.
async function loopbackReachable() {
  const probe = createNetServer((socket) => socket.destroy())
  await new Promise((done, fail) => probe.once('error', fail).listen(0, '127.0.0.1', done))
  try {
    return await new Promise((done) => {
      const socket = connect({ host: '127.0.0.1', port: probe.address().port })
      const finish = (reached) => {
        socket.destroy()
        done(reached)
      }
      socket.setTimeout(1500, () => finish(false))
      socket.once('connect', () => finish(true)).once('error', () => finish(false))
    })
  } finally {
    probe.close()
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  const socket = process.env.RGOS_WEB_SOCKET_PATH || '/run/rgos-web/web.sock'
  const state = process.env.RGOS_WEB_STATE || '/var/lib/rgos-web'
  if (process.platform === 'linux' && userInfo().username === 'rgos-web' && (await loopbackReachable())) {
    console.error('Web pages could reach services on this server. The browser will not start.')
    process.exit(78)
  }
  const { chromium } = await import('playwright-core')
  const web = createWeb({
    chromium,
    profile: join(state, 'profile'),
    downloads: join(state, 'downloads'),
    // The full Chromium in headless mode, not the headless shell.
    launch: { channel: 'chromium' },
  })
  const server = createWebServer(web)
  if (process.env.LISTEN_FDS === '1' && process.env.LISTEN_PID === String(process.pid)) server.listen({ fd: 3 })
  else {
    rmSync(socket, { force: true })
    server.listen(socket, () => chmodSync(socket, 0o660))
  }
  for (const name of ['SIGTERM', 'SIGINT'])
    process.once(name, async () => {
      setTimeout(() => process.exit(0), 5000).unref()
      await web.close()
      process.exit(0)
    })
}
