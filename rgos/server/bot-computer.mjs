// Worker-side client for the bots' computer. The only place a Vault secret is
// handed to a bot's command, so spending approval and scrubbing live here.
import { request as httpRequest } from 'node:http'

const keyName = /^[A-Za-z_][A-Za-z0-9_]{0,95}$/
const maxReply = 2 * 1024 * 1024
const chunkSize = 1024 * 1024
const maxFile = 100 * chunkSize

const plain = (message) => Object.assign(Error(message), { expose: true })
const megabytes = (bytes) => (bytes < chunkSize ? bytes + ' bytes' : +(bytes / chunkSize).toFixed(1) + ' MB')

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
            if (typeof reply?.error === 'string') reject(Object.assign(Error(reply.error), { status: res.statusCode }))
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

  // Every saved value of eight characters or more, in each spelling. Web addresses are settings, not secrets.
  function everything() {
    const env = {}
    for (const { variable, value } of vault?.values?.() ?? [])
      if (typeof value === 'string' && value.length >= 8 && !/^https:\/\//i.test(value)) env[variable] = value
    return spellings(env)
  }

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
    // The keys this command was given, then every other saved value.
    const others = everything()
    for (const stream of ['stdout', 'stderr'])
      result[stream] = scrub(scrub(result[stream], hidden, result.truncated), others, result.truncated)
    return result
  }

  // A value that an earlier command left in a file must not come back
  // through a later read, search or command either.
  const clean = async (reply) => {
    const hidden = everything()
    const walk = (value) =>
      typeof value === 'string'
        ? scrub(value, hidden)
        : Array.isArray(value)
          ? value.map(walk)
          : value && typeof value === 'object'
            ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, walk(inner)]))
            : value
    return hidden.length ? walk(await reply) : reply
  }
  // Refusals from the service are plain sentences the owner may see.
  async function move(path, body, signal) {
    signal?.throwIfAborted()
    try {
      return await send(path, body, signal)
    } catch (error) {
      if (signal?.aborted) throw error
      if (error?.status === 404) throw plain('The team computer needs its update before it can move files.')
      if (error?.status >= 400 && error.status < 500) error.expose = true
      throw error
    }
  }

  async function put({ path, data } = {}, signal) {
    if (!Buffer.isBuffer(data)) throw Error('data must be a Buffer.')
    // Refused before the first piece, so no half file is left behind.
    if (data.length > maxFile) throw plain('That file is too large to move. The limit is ' + megabytes(maxFile) + '.')
    let offset = 0
    do {
      const base64 = data.toString('base64', offset, offset + chunkSize)
      await move('/put', { path, base64, ...(offset && { append: true }) }, signal)
      offset += chunkSize
    } while (offset < data.length)
    return { bytes: data.length }
  }

  async function take({ path, max = 25 * chunkSize } = {}, signal) {
    const pieces = []
    let offset = 0
    let size
    for (;;) {
      const reply = await move('/take', { path, offset, length: chunkSize }, signal)
      size ??= reply.size
      if (size > max) throw plain('That file is too large to move. The limit is ' + megabytes(max) + '.')
      const piece = Buffer.from(reply.base64, 'base64')
      pieces.push(piece)
      offset += piece.length
      // A file being rewritten would otherwise come back stitched from two versions.
      if (reply.size !== size || offset > size || (!piece.length && !reply.done))
        throw plain('That file changed while it was being moved. Try again.')
      if (reply.done) break
    }
    const data = Buffer.concat(pieces)
    // Replacing bytes would corrupt the file, so one that holds a saved key stays where it is.
    if (everything().some(({ form }) => data.includes(form)))
      throw plain('That file holds a saved Vault key, so it cannot be moved.')
    return { data }
  }

  return {
    health: (signal) => send('/health', {}, signal),
    run,
    read: (input, signal) => clean(send('/read', input, signal)),
    write: (input, signal) => send('/write', input, signal),
    put,
    take,
    list: (input, signal) => clean(send('/list', input, signal)),
    search: (input, signal) => clean(send('/search', input, signal)),
    slug,
  }
}
