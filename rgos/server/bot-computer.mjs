// Worker-side client for the bots' computer. The only place a Vault secret is
// handed to a bot's command, so spending approval and scrubbing live here.
import { request as httpRequest } from 'node:http'

const keyName = /^[A-Za-z_][A-Za-z0-9_]{0,95}$/
const maxReply = 2 * 1024 * 1024

function post(socketPath) {
  return (path, body, signal) =>
    new Promise((resolve, reject) => {
      const lost = (error) => reject(signal?.aborted ? error : Error('The computer could not be reached.'))
      const data = Buffer.from(JSON.stringify(body ?? {}))
      const req = httpRequest(
        {
          socketPath,
          method: 'POST',
          path,
          signal,
          headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
        },
        (res) => {
          const chunks = []
          let size = 0
          res.on('error', lost)
          res.on('data', (chunk) => {
            size += chunk.length
            if (size <= maxReply) return chunks.push(chunk)
            reject(Error('The computer’s reply was too large.'))
            res.destroy()
          })
          res.on('end', () => {
            let reply
            try {
              reply = JSON.parse(Buffer.concat(chunks).toString())
            } catch {}
            const ok = res.statusCode >= 200 && res.statusCode < 300
            if (typeof reply?.error === 'string') reject(Error(reply.error))
            else if (!ok) reject(Error('The computer returned an error (' + res.statusCode + ').'))
            else if (!reply || typeof reply !== 'object') reject(Error('The computer sent an unreadable reply.'))
            else resolve(reply)
          })
        },
      )
      req.on('error', lost)
      req.end(data)
    })
}

// Every spelling of each value that must not come back, longest first so one
// value inside another is never left behind.
function spellings(env) {
  const found = []
  for (const [name, value] of Object.entries(env)) {
    const forms = new Set([value])
    if (value.length >= 8) {
      // The second input is what `echo "$KEY" | base64` encodes.
      for (const input of [value, value + '\n']) {
        const encoded = Buffer.from(input).toString('base64')
        forms.add(encoded).add(encoded.replace(/=+$/, ''))
      }
      try {
        forms.add(encodeURIComponent(value))
      } catch {} // A lone surrogate has no URL form.
    }
    for (const form of forms) if (form) found.push({ form, label: '[' + name + ']' })
  }
  return found.sort((a, b) => b.form.length - a.form.length)
}

function scrub(text, secrets, truncated) {
  if (typeof text !== 'string') return text
  for (const { form, label } of secrets) text = text.replaceAll(form, () => label)
  if (!truncated) return text
  // Cut output can leave part of a value on either side of the marker line.
  for (const { form, label } of secrets)
    for (let n = form.length - 1; n >= 8; n--)
      text = text
        .replaceAll(form.slice(0, n) + '\n', () => label + '\n')
        .replaceAll('\n' + form.slice(-n), () => '\n' + label)
  return text
}

const slug = (name) =>
  String(name ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '') || 'bot'

export function createBotComputer({ socketPath, vault, request }) {
  if (!socketPath) return
  const send = request ?? post(socketPath)

  function secrets(keys, approved) {
    if (!Array.isArray(keys) || keys.length > 20 || !keys.every((k) => typeof k === 'string' && keyName.test(k)))
      throw Error('Keys must be a list of at most 20 Vault key names.')
    const names = [...new Set(keys)]
    if (names.length && !vault) throw Error('The Vault is off, so no keys can be used.')
    const env = {}
    for (const name of names) {
      const entry = vault.secret(name)
      if (!entry?.value) throw Error('No Vault key named ' + name + '.')
      env[name] = entry.value
    }
    const gated = names.filter((name) => vault.gated(name))
    const needsApproval = gated.filter((name) => !approved?.has(name))
    if (needsApproval.length)
      throw Object.assign(Error('These keys need the owner’s approval first: ' + needsApproval.join(', ') + '.'), {
        needsApproval,
      })
    return { env, exclusive: gated.length > 0 }
  }

  async function run({ command, cwd, timeoutMs, keys = [], stdin } = {}, { signal, approved } = {}) {
    const { env, exclusive } = secrets(keys, approved)
    const hidden = spellings(env)
    let reply
    try {
      reply = await send(
        '/run',
        { command, cwd, timeoutMs, stdin, ...(Object.keys(env).length && { env }), ...(exclusive && { exclusive }) },
        signal,
      )
    } catch (error) {
      if (signal?.aborted) throw error
      // A fresh error, so nothing attached to the original travels with it.
      throw Error(scrub(String(error?.message), hidden))
    }
    const { env: _, ...result } = reply
    for (const stream of ['stdout', 'stderr'])
      result[stream] = scrub(result[stream], hidden, result.truncated)
    return result
  }

  return {
    health: (signal) => send('/health', {}, signal),
    run,
    read: (input, signal) => send('/read', input, signal),
    write: (input, signal) => send('/write', input, signal),
    list: (input, signal) => send('/list', input, signal),
    search: (input, signal) => send('/search', input, signal),
    slug,
  }
}
