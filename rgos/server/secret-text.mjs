// Shared by the composer and worker. Only owner input goes through this
// detector. A provider reply can never write to the vault.
export function stripeKeyName(value) {
  if (/^sk_(?:live|test)_[\w-]+/i.test(value)) return 'STRIPE_SECRET_KEY'
  if (/^rk_(?:live|test)_[\w-]+/i.test(value)) return 'STRIPE_RESTRICTED_KEY'
}
const formats = [
  [/^ak_/i, 'COMPOSIO_API_KEY'],
  [/^(?:github_pat_|gh[pousr]_)/i, 'GITHUB_TOKEN'],
  [/^xox[baprs]-/i, 'SLACK_TOKEN'],
  [/^sk-ant-/i, 'ANTHROPIC_API_KEY'],
  [/^AIza/, 'GOOGLE_API_KEY'],
  [/^rgwh_/, 'WEBHOOK_SECRET'],
]
const tokens =
  /(?:^|[^\w-])((?:ak_|sk[-_]|rk_(?=(?:live|test)_)|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|rgwh_)[\w-]{10,}(?:[./+][\w/+\-]+)*={0,2})(?![\w-])/gi
const pairs =
  /(?:^|[\s;&|`'"(])(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_]{1,79})[ \t]*=[ \t]*(?:"([^"\r\n]+)"|'([^'\r\n]+)'|([^\s;&|"'`)]+))/g
const secretName = /(?:KEY|TOKEN|SECRET|PASSWORD|PASSCODE|PASSWD|CREDENTIAL|AUTH)/i
// Where a self-hosted service lives. Kept with its key, though not a secret.
const addressName = /^POSTIZ_API_URL$/i
const labeled =
  /\b(api[ _-]?key|access[ _-]?token|client[ _-]?secret|token|secret|password|passcode|passwd)\b[ \t]*(:|=|is\b)[ \t]*["'`]?([^\s"'`]+)/gi
const bearer = /\bBearer[ \t]+([^\s"'`]{12,})/gi
const opaque = /(?:^|[^\w/.=-])([A-Za-z0-9_-]{24,200}|eyJ[\w-]+\.[\w-]+\.[\w-]+)(?![\w-])/g
// A login token gives itself away by its shape, so it needs no cue word.
const jwt = /(?<![\w-])eyJ[\w-]{7,}\.eyJ[\w-]{7,}\.[\w-]{10,}(?![\w-])/g
const variableAsked = /^[A-Za-z_][A-Za-z0-9_]{1,79}$/
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const cue = /\b(?:key|token|secret|credential|password|api)s?\b/i
const example = /^(?:\$|<|\{|\[|your[_-]|my[_-]|x{3,}|\.{3}|\*+|placeholder|example$)/i
// A login's name may have spaces: [Amazon login saved in Vault].
const placeholder = /\[[^\[\]\r\n]{1,96} saved in Vault\]/g
const privateKey = /-----BEGIN [^-]*PRIVATE KEY-----/
// "The password is wrong" describes one. "My password is hello" gives it away.
const describes =
  /^(?:wrong|incorrect|right|correct|expired|weak|strong|missing|required|invalid|valid|needed|optional|different|same|old|new|changed|reset|unknown|empty|blank|hidden|safe|secure|compromised|working|broken|fine|okay|saved|stored|encrypted|gone|lost|set|there|here|this|that|what|long|short|good|bad|protected|private|public|secret|enough|next|important)$/i
const mixed = (s) => /\d/.test(s) && /[a-z]/i.test(s)

const filler = new Set(
  'a an the my our your this that these new old api key token secret password access client env environment its it here heres is for to with and same another following only service account app from of in on test live prod production'.split(
    ' ',
  ),
)
// "connect to Postiz. Here's my API key: …" and "… is my Stripe key"
function service(text, start, end) {
  const find = (part, patterns, last) => {
    const names = patterns
      .flatMap((pattern) => [...part.matchAll(pattern)])
      .filter((m) => !filler.has(m[1].toLowerCase().replace(/['’]s$/, '')))
      .sort((a, b) => a.index - b.index)
    return (last ? names.at(-1) : names[0])?.[1]
  }
  const owner = /\b([A-Za-z][A-Za-z0-9.]{1,30})(?:['’]s)?[ \t]+(?:api[ _-]?)?(?:key|token|secret|password|credentials?)\b/gi
  const target =
    /\b(?:connect(?:ing|ed)?(?: me| us)?(?: to| with)?|hook up|set up|add|use|for|into|to)[ \t]+(?:my |our |the )?([A-Za-z][A-Za-z0-9.]{1,30})/gi
  const name =
    find(text.slice(Math.max(0, start - 200), start), [owner, target], true) ??
    find(text.slice(end, end + 120), [owner, target], false)
  return name
    ?.replace(/\.(?:com|io|ai|dev|app|co|so)$/i, '')
    .replace(/[^A-Za-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .toUpperCase()
}

// A pasted key stands by itself on its line. A long id inside a sentence is not one.
const lone = (text, at, value) => {
  const stop = text.indexOf('\n', at)
  const line = text.slice(text.lastIndexOf('\n', at - 1) + 1, stop < 0 ? undefined : stop)
  return line.trim().replace(/^["'`]+|["'`.,]+$/g, '') === value
}
// MAX_OUTPUT_TOKENS= and AUTHOR= are settings. A key's name ends in what it is.
const keyName = /(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSCODE|PASSWD|CREDENTIALS?|PAT)$/
// What a bot asked the owner to send: "paste it here as TWENTY_API_KEY=the key".
export const askedIn = (text) =>
  typeof text === 'string'
    ? [...new Set([...text.matchAll(/(?<![\w-])([A-Z][A-Z0-9_]{2,79})=/g)].map((m) => m[1]))].filter((name) => keyName.test(name)).slice(-8)
    : []
// The variable names a bot just asked the owner for. Anything odd is ignored.
const askedNames = (asked) =>
  Array.isArray(asked) && asked.length <= 8 && asked.every((n) => typeof n === 'string' && variableAsked.test(n))
    ? [...new Set(asked.map((n) => n.toUpperCase()))]
    : []

// Every distinct secret in a message, with the best name RGOS can give it.
export function findSecrets(input, asked) {
  if (typeof input !== 'string' || !input) return []
  const names = askedNames(asked)
  // Saved references are not secrets. Keep offsets stable for naming.
  const text = input.replace(placeholder, (s) => ' '.repeat(s.length))
  const found = new Map()
  const add = (value, start, variable, kind = 'API_KEY') => {
    const known = found.get(value)
    if (known) {
      if (variable && !known.named) Object.assign(known, { variable, named: true })
      return
    }
    const guess = service(text, start, start + value.length)
    found.set(value, {
      value,
      variable: variable ?? (guess && /^[A-Z_]/.test(guess) ? guess + '_' + kind : undefined),
      named: !!variable,
      kind,
    })
  }
  for (const m of text.matchAll(pairs)) {
    const value = m[2] ?? m[3] ?? m[4]
    if (!value.trim()) continue
    const at = m.index + m[0].lastIndexOf(value)
    if (addressName.test(m[1])) {
      if (/^https:\/\//i.test(value)) add(value, at, m[1].toUpperCase())
    } else if (secretName.test(m[1]) && value.length >= 6 && !example.test(value)) add(value, at, m[1].toUpperCase())
  }
  for (const m of text.matchAll(tokens)) {
    const variable = stripeKeyName(m[1]) ?? formats.find(([pattern]) => pattern.test(m[1]))?.[1]
    add(m[1], m.index + m[0].indexOf(m[1]), variable)
  }
  for (const m of text.matchAll(bearer))
    if (!example.test(m[1])) add(m[1], m.index + m[0].lastIndexOf(m[1]), undefined, 'TOKEN')
  for (const m of text.matchAll(labeled)) {
    const password = /^pass/i.test(m[1])
    const value = m[3].replace(/[.,;:!?)\]]+$/, '')
    const alone = text.trim() === m[0].trim() && m[2] !== 'is' && value.length >= 4
    const rest = text.slice(m.index + m[0].length)
    const told = m[2].toLowerCase() === 'is' && value.length >= 4 && !describes.test(value) && /^["'`]?[ \t]*(?:[.!,;]?[ \t]*(?:\n|$))/.test(rest)
    const strong = password
      ? told || (value.length >= 6 && /[\d\W_]/.test(value))
      : value.length >= 12 && mixed(value)
    // "Bearer …" was handled above. A web address is not a secret.
    if ((alone || strong) && !example.test(value) && !/^(?:bearer|https?:)/i.test(value))
      add(value, m.index + m[0].lastIndexOf(value), undefined, password ? 'PASSWORD' : /token/i.test(m[1]) ? 'TOKEN' : 'API_KEY')
  }
  for (const m of text.matchAll(jwt)) add(m[0], m.index)
  for (const m of text.matchAll(opaque)) {
    const at = m.index + m[0].indexOf(m[1])
    const near = text.slice(Math.max(0, at - 90), at) + ' ' + text.slice(at + m[1].length, at + m[1].length + 60)
    // After a bot asks for a key a bare token is one, unless it is plainly an id, a file or part of a link.
    const expected = () =>
      names.length > 0 &&
      // Long and mixed like a key, not a commit hash, and sent with hardly a word around it.
      m[1].length >= 32 &&
      (!/^[0-9a-f]+$/i.test(m[1]) || [32, 64].includes(m[1].length)) &&
      text.length - m[1].length <= 80 &&
      !uuid.test(m[1]) &&
      !/^\.[A-Za-z0-9]/.test(text.slice(at + m[1].length)) &&
      !/:\/\/\S*$/.test(text.slice(0, at)) &&
      lone(text, at, m[1])
    if (mixed(m[1]) && (m[1].length === 64 || cue.test(near) || expected())) add(m[1], at)
  }
  // Keep the longest match where one value contains another.
  const all = [...found.values()]
  const secrets = all.filter((a) => !all.some((b) => b !== a && b.value.length > a.value.length && b.value.includes(a.value)))
  nameAsAsked(secrets, names)
  return secrets
}
// A lone unnamed secret is the one the bot asked for.
function nameAsAsked(secrets, names) {
  const unnamed = secrets.filter((s) => !s.named)
  if (unnamed.length !== 1) return
  const [secret] = unnamed
  let matches = names
  if (names.length > 1) {
    // The guessed service picks between several names.
    const guess = secret.variable?.slice(0, -secret.kind.length - 1)
    matches = guess ? names.filter((n) => n.startsWith(guess + '_')) : []
  }
  // A name already written out for another value would be overwritten.
  if (matches.length !== 1 || secrets.some((s) => s.named && s.variable === matches[0])) return
  Object.assign(secret, { variable: matches[0], named: true })
}
export const hasSecret = (text, asked) =>
  typeof text === 'string' && (privateKey.test(text) || findSecrets(text, asked).length > 0)
// A pasted list of NAME=value lines, such as an .env file: every secret in it is
// named, so all of them can be saved at once.
export function keyLines(text) {
  if (typeof text !== 'string' || privateKey.test(text)) return false
  const lines = [...text.matchAll(/^[ \t]*(?:export[ \t]+)?[A-Za-z_]\w*[ \t]*=[ \t]*(\S.*)/gm)]
  if (lines.length < 2) return false
  const found = findSecrets(text)
  // A value that would be cut short at a ; or & is not saved this way.
  const cut = lines.some(([, value]) =>
    found.some((s) => value.startsWith(s.value) && /^(?:[;&|"'`()]|[ \t]+\S)/.test(value.slice(s.value.length))),
  )
  return !cut && found.length >= 2 && found.every((s) => s.named)
}
export const hasPrivateKey = (text) => typeof text === 'string' && privateKey.test(text)
export const savedReference = (variable) => '[' + variable + ' saved in Vault]'
