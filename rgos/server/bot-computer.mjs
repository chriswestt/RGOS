// Worker-side client for the bots' computer. The only place a Vault secret is
// handed to a bot's command, so spending approval and scrubbing live here.
import { createHash } from 'node:crypto'
import { once } from 'node:events'
import { request as httpRequest } from 'node:http'
import { posix } from 'node:path'
import { FILE_MAX } from './attachment-size.mjs'

const keyName = /^[A-Za-z_][A-Za-z0-9_]{0,95}$/
const maxReply = 2 * 1024 * 1024
const chunkSize = 1024 * 1024
// What the calls from before streaming can move.
const maxFile = 100 * chunkSize
const needsUpdate = 'The bots\' computer needs its update before it can take a file this big.'
const keyed = 'That file holds a saved Vault key, so it cannot be moved.'
const moved = 'That file changed while it was being moved. Try again.'
const damaged = 'That file arrived damaged. Try again.'

const plain = (message) => Object.assign(Error(message), { expose: true })
const megabytes = (bytes) => (bytes < chunkSize ? bytes + ' bytes' : +(bytes / chunkSize).toFixed(1) + ' MB')

const unreachable = (error, signal) => (signal?.aborted ? error : Error('The computer could not be reached.'))

// One JSON reply from the computer, as its value or the reason it refused.
function answer(res, signal) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    res.on('error', (error) => reject(unreachable(error, signal)))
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
  })
}

function post(socketPath) {
  return (path, body, signal) =>
    new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify(body ?? {}))
      const req = httpRequest(
        {
          socketPath,
          method: 'POST',
          path,
          signal,
          headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
        },
        (res) => answer(res, signal).then(resolve, reject),
      )
      req.on('error', (error) => reject(unreachable(error, signal)))
      req.end(data)
    })
}

// Whole files as raw bytes, never more than a chunk of one held here.
function socketStreams(socketPath) {
  function put(path, size, source, signal) {
    return new Promise((resolve, reject) => {
      const closed = new AbortController()
      let replied = false
      const req = httpRequest({
        socketPath,
        method: 'POST',
        path: '/put-stream?path=' + encodeURIComponent(path) + '&size=' + size,
        signal,
        agent: false,
        headers: {
          'Content-Type': 'application/octet-stream',
          'Transfer-Encoding': 'chunked',
          Trailer: 'x-rgos-sha256',
          Expect: '100-continue',
        },
      })
      const fail = (error) => {
        reject(error)
        req.destroy()
      }
      const hash = createHash('sha256')
      let sent = 0
      let digest
      req.on('error', (error) => {
        if (!replied) fail(unreachable(error, signal))
      })
      req.on('close', () => closed.abort())
      req.on('response', (res) => {
        replied = true
        answer(res, signal).then((reply) => {
          if (reply.sha256 !== digest) return fail(plain(damaged))
          resolve(reply)
          req.destroy()
        }, fail)
      })
      req.on('continue', async () => {
        try {
          for await (const chunk of typeof source === 'function' ? source() : source) {
            if (replied || req.destroyed) return
            hash.update(chunk)
            sent += chunk.length
            if (!req.write(chunk)) await once(req, 'drain', { signal: closed.signal })
          }
          if (sent !== size) return fail(plain(moved))
          digest = hash.digest('hex')
          req.addTrailers({ 'x-rgos-sha256': digest })
          req.end()
        } catch (error) {
          // A refusal or a broken connection is told by its own handler. Anything else is the file's.
          if (!replied && !closed.signal.aborted) fail(error)
        }
      })
    })
  }

  function take(path, signal) {
    return new Promise((resolve, reject) => {
      const data = Buffer.from(JSON.stringify({ path }))
      const req = httpRequest({
        socketPath,
        method: 'POST',
        path: '/take-stream',
        signal,
        agent: false,
        headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
      })
      req.on('error', (error) => reject(unreachable(error, signal)))
      req.on('response', (res) => {
        if (res.statusCode !== 200) return answer(res, signal).then(() => reject(Error(damaged)), reject)
        // Broken before it is read: the read below says so.
        res.on('error', () => {})
        const size = Number(res.headers['x-rgos-size'])
        async function* stream() {
          const hash = createHash('sha256')
          let got = 0
          try {
            for await (const chunk of res) {
              hash.update(chunk)
              got += chunk.length
              yield chunk
            }
          } catch (error) {
            if (signal?.aborted || error?.expose) throw error
            throw plain(moved)
          }
          if (!res.complete || got !== size) throw plain(moved)
          if (res.trailers['x-rgos-sha256'] !== hash.digest('hex')) throw plain(damaged)
        }
        resolve({ size, stream: stream(), close: () => req.destroy() })
      })
      req.end(data)
    })
  }

  return { put, take }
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

export function createBotComputer({ socketPath, vault, request, streams }) {
  if (!socketPath) return
  const send = request ?? post(socketPath)
  // A stand-in for the requests has no socket to stream over.
  const pipes = streams ?? (request ? undefined : socketStreams(socketPath))
  let able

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
      if ((error?.status >= 400 && error.status < 500) || error?.status === 507) error.expose = true
      throw error
    }
  }

  // Whether the computer can stream. Asked once; a computer without it is asked
  // again only when a file needs it, in case it has been updated since.
  async function streaming(needed, signal) {
    if (!pipes) return false
    if (able || (able === false && !needed)) return able
    try {
      able = (await send('/streams', {}, signal)).streams === true
    } catch (error) {
      if (error?.status !== 404) throw error
      able = false
    }
    return able
  }

  const refused = (error, signal) => {
    if (!signal?.aborted && ((error?.status >= 400 && error.status < 500) || error?.status === 507)) error.expose = true
    return error
  }

  // `data` is a Buffer in hand. A big file is `source`, its bytes in order (or a
  // function that opens them, so nothing is read for a refused one), and `size`.
  async function put({ path, data, source, size } = {}, signal) {
    if (data !== undefined || source === undefined) {
      if (!Buffer.isBuffer(data)) throw Error('data must be a Buffer.')
      size = data.length
      source = function* () {
        for (let at = 0; at < data.length; at += chunkSize) yield data.subarray(at, at + chunkSize)
      }
    }
    if (!Number.isSafeInteger(size) || size < 0) throw Error('size must be the length of the file.')
    if (size > FILE_MAX) throw plain('That file is too large to move. The limit is 4 GB.')
    signal?.throwIfAborted()
    if (await streaming(size > maxFile, signal)) {
      try {
        await pipes.put(path, size, source, signal)
      } catch (error) {
        throw refused(error, signal)
      }
      return { bytes: size }
    }
    // Refused before the first piece, so no half file is left behind.
    if (size > maxFile) throw plain(needsUpdate)
    let held = []
    let waiting = 0
    let offset = 0
    const sendPiece = async (piece) => {
      await move('/put', { path, base64: piece.toString('base64'), ...(offset && { append: true }) }, signal)
      offset += piece.length
    }
    for await (const chunk of typeof source === 'function' ? source() : source) {
      held.push(chunk)
      waiting += chunk.length
      if (waiting < chunkSize) continue
      let all = Buffer.concat(held)
      for (; all.length >= chunkSize; all = all.subarray(chunkSize)) await sendPiece(all.subarray(0, chunkSize))
      held = [all]
      waiting = all.length
    }
    if (waiting || !offset) await sendPiece(Buffer.concat(held))
    if (offset !== size) throw plain(moved)
    return { bytes: size }
  }

  // The pieces of a file from a computer without streams.
  async function pieces(path, signal) {
    let offset = 0
    let reply = await move('/take', { path, offset, length: chunkSize }, signal)
    const { size } = reply
    async function* stream() {
      for (;;) {
        const piece = Buffer.from(reply.base64, 'base64')
        offset += piece.length
        // A file being rewritten would otherwise come back stitched from two versions.
        if (reply.size !== size || offset > size || (!piece.length && !reply.done)) throw plain(moved)
        yield piece
        if (reply.done) break
        reply = await move('/take', { path, offset, length: chunkSize }, signal)
      }
    }
    return { size, stream: stream(), close() {} }
  }

  // Replacing bytes would corrupt the file, so one that holds a saved key stays
  // where it is. Each chunk is read together with the end of the one before.
  async function* keyless(chunks) {
    const forms = everything().map(({ form }) => Buffer.from(form))
    const overlap = Math.max(0, ...forms.map((form) => form.length - 1))
    let tail = Buffer.alloc(0)
    for await (const chunk of chunks) {
      if (forms.length) {
        const window = tail.length ? Buffer.concat([tail, chunk]) : chunk
        if (forms.some((form) => window.includes(form))) throw Object.assign(plain(keyed), { holdsKey: true })
        tail = Buffer.from(window.subarray(Math.max(0, window.length - overlap)))
      }
      yield chunk
    }
  }

  // A file as it comes: its size first, then its bytes. Call close() when done with it.
  async function open({ path, max = FILE_MAX } = {}, signal) {
    signal?.throwIfAborted()
    const whole = async () => {
      try {
        return await pipes.take(path, signal)
      } catch (error) {
        throw refused(error, signal)
      }
    }
    let file
    if (await streaming(false, signal)) file = await whole()
    else {
      file = await pieces(path, signal)
      // Only a file too big for the old calls is worth asking about again.
      if (file.size > maxFile && (await streaming(true, signal))) file = await whole()
    }
    if (file.size > max) {
      file.close()
      throw Object.assign(plain('That file is too large to move. The limit is ' + megabytes(max) + '.'), { tooBig: true })
    }
    if (!able && file.size > maxFile) {
      file.close()
      throw plain(needsUpdate)
    }
    return { size: file.size, stream: keyless(file.stream), close: file.close }
  }

  async function take({ path, max = 25 * chunkSize } = {}, signal) {
    const file = await open({ path, max }, signal)
    const got = []
    try {
      for await (const chunk of file.stream) got.push(chunk)
    } finally {
      file.close()
    }
    return { data: Buffer.concat(got) }
  }

  // Removes a copy put in the inbox. With a size, only if the file still has it.
  // A computer from before this cannot, and says so with a 404.
  const clear = (path, { size } = {}, signal) => send('/clear', { path, ...(size !== undefined && { size }) }, signal)

  // Whether a file put there earlier is still there.
  async function has(path, signal) {
    let reply
    try {
      reply = await send('/list', { path: posix.dirname(path), depth: 1 }, signal)
    } catch (error) {
      if (error?.status >= 400 && error.status < 500) return false
      throw error
    }
    const name = posix.basename(path)
    return reply.entries.some((entry) => entry.type === 'file' && posix.basename(entry.path) === name)
  }

  return {
    health: (signal) => send('/health', {}, signal),
    run,
    read: (input, signal) => clean(send('/read', input, signal)),
    write: (input, signal) => send('/write', input, signal),
    put,
    take,
    open,
    has,
    clear,
    list: (input, signal) => clean(send('/list', input, signal)),
    search: (input, signal) => clean(send('/search', input, signal)),
    slug,
  }
}
