// Shared by the composer and worker. Only owner input goes through this
// detector. A provider reply can never write to the vault.
const formats = [
  [/^ak_/i, 'COMPOSIO_API_KEY'],
  [/^(?:github_pat_|gh[pousr]_)/i, 'GITHUB_TOKEN'],
  [/^xox[baprs]-/i, 'SLACK_TOKEN'],
  [/^sk-ant-/i, 'ANTHROPIC_API_KEY'],
  [/^AIza/, 'GOOGLE_API_KEY'],
  [/^rgwh_/, 'WEBHOOK_SECRET'],
]
const tokens =
  /(?:^|[^\w-])((?:ak_|sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|rgwh_)[\w-]{10,}(?:[./+][\w/+\-]+)*={0,2})(?![\w-])/gi
const assignment = /^(?:export[ \t]+)?([A-Z_][A-Z0-9_]{1,79})[ \t]*=[ \t]*(.+)$/m
const embedded = /\b[A-Z0-9_]*(?:API_KEY|PASSWORD|PASSCODE|TOKEN|SECRET)[ \t]*=[ \t]*\S+/i
const opaque = /(?:^|[^\w-])([a-zA-Z0-9_-]{64})(?![\w-])/
const named =
  /\b(password|passcode|passwd|authorization|token|secret|api[ _-]?key|access[ _-]?token|client[ _-]?secret)[ \t]*(?::|=|\bis\b)[ \t]*(?:Bearer[ \t]+)?([^\r\n]+)/i

export function chatSecret(text) {
  if (typeof text !== 'string') return
  const raw = text.trim()
  const matches = Array.from(raw.matchAll(tokens), (m) => m[1])
  const pair = assignment.exec(raw)
  const name = named.exec(raw)
  const long = opaque.exec(raw)?.[1]
  if (matches.length > 1 || /-----BEGIN [^-]*PRIVATE KEY-----/.test(raw))
    return { value: raw, multiple: true }
  const token = matches[0] ?? long
  if (pair && (token || /(?:KEY|TOKEN|SECRET|PASSWORD|PASSCODE|CREDENTIAL|AUTH)/.test(pair[1]))) {
    if (raw !== pair[0]) return { value: raw, multiple: true }
    return { variable: pair[1], value: pair[2].replace(/^(['"])(.*)\1$/, '$2') }
  }
  if (token) {
    const variable = formats.find(([pattern]) => pattern.test(token))?.[1]
    const remainder = raw.replace(token, '').trim()
    if (
      opaque.test(remainder) ||
      named.test(remainder) ||
      embedded.test(remainder) ||
      /\bBearer\s+\S+/i.test(remainder)
    )
      return { value: raw, multiple: true }
    return { variable, value: token, remainder, automatic: !!variable }
  }
  if (embedded.test(raw) && !name) return { value: raw, multiple: true }
  if (name) return { value: name[2].trim(), login: /^pass/i.test(name[1]), multiple: /[\r\n]/.test(raw) }
  const bearer = /\bBearer[ \t]+(\S{10,})/i.exec(raw)
  if (bearer) return { value: bearer[1] }
}
