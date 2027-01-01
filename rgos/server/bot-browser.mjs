// Worker-side client for the bots' browser. The only place a saved value is handed to a web page,
// so what a bot reads back is veiled here.
import { request as httpRequest } from 'node:http'

const MB = 1024 * 1024
const maxFile = 25 * MB
const maxReply = 36 * MB

const plain = (message, extra) => Object.assign(Error(message, extra), { expose: true })
// `untouched` is true only when it is certain that nothing on the page was pressed.
const untouched = (error) => Object.assign(error, { untouched: true })
const missing = (cause) => untouched(plain("The bots' browser is not set up on the server yet.", { cause }))

function post(socketPath, timeoutMs) {
  return (path, body, signal) =>
    new Promise((resolve, reject) => {
      const limit = AbortSignal.timeout(timeoutMs)
      const lost = (error) => {
        if (signal?.aborted) return reject(error)
        if (limit.aborted) return reject(plain('The browser took too long. Open the page again.'))
        // No socket, or nothing behind it: the service is not installed or not allowed to us.
        if (['ENOENT', 'ECONNREFUSED', 'EACCES', 'EPERM'].includes(error.code)) return reject(missing(error))
        reject(plain('The browser could not be reached. Try again in a moment.', { cause: error }))
      }
      const data = Buffer.from(JSON.stringify(body))
      const req = httpRequest(
        {
          socketPath,
          method: 'POST',
          path,
          agent: false,
          signal: signal ? AbortSignal.any([signal, limit]) : limit,
          headers: { 'Content-Type': 'application/json', 'Content-Length': data.length },
        },
        (res) => {
          const chunks = []
          let size = 0
          res.on('error', lost)
          res.on('data', (chunk) => {
            size += chunk.length
            if (size <= maxReply) return chunks.push(chunk)
            reject(plain('The browser’s reply was too large.'))
            res.destroy()
          })
          res.on('end', () => {
            let reply
            try {
              reply = JSON.parse(Buffer.concat(chunks).toString())
            } catch {}
            if (typeof reply?.error === 'string')
              reject(reply.untouched === true ? untouched(plain(reply.error)) : plain(reply.error))
            else if (res.statusCode !== 200 || !reply) reject(plain('The browser sent an unreadable reply. Try again.'))
            else resolve(reply)
          })
        },
      )
      req.on('error', lost)
      req.end(data)
    })
}

const idOf = (bot) => String((typeof bot === 'object' && bot ? bot.id : bot) ?? '')

export function createBotBrowser({
  socketPath = '/run/rgos-web/web.sock', secret, veil, computer, save, timeoutMs = 200_000,
} = {}) {
  if (typeof veil !== 'function') throw Error('The browser needs the veil.')
  const send = post(socketPath, timeoutMs)
  const ask = (path, bot, body, signal) => {
    signal?.throwIfAborted()
    return send(path, { ...body, bot: idOf(bot) }, signal)
  }

  // `value` is what was just typed: gone from the reply even if the page repeats it.
  function page(reply, value) {
    const show = (text) => veil(value?.length >= 4 ? String(text ?? '').replaceAll(value, '[the saved value]') : String(text ?? ''))
    return {
      url: show(reply.url),
      title: show(reply.title),
      text: show(reply.text),
      items: (reply.items ?? []).map(show),
      more: !!reply.more,
    }
  }

  const open = async (bot, url, signal) => page(await ask('/open', bot, { url }, signal))
  const look = async (bot, { more } = {}, signal) => page(await ask('/look', bot, { more: !!more }, signal))

  async function about(bot, { ref, key } = {}, signal) {
    const reply = await ask('/about', bot, { ref, key }, signal)
    // `text`, `formText`, `frame` and `type` are there only when they say something.
    const out = { role: reply.role, tag: reply.tag, ...(reply.type && { type: reply.type }) }
    for (const part of ['label', 'form', 'url']) out[part] = veil(reply[part])
    // No `total` at all means the page shows one that cannot be read: see `totalText`.
    if (typeof reply.total === 'string') out.total = veil(reply.total)
    for (const part of ['totalText', 'text', 'formText', 'frame']) if (reply[part]) out[part] = veil(reply[part])
    // Opaque: the press it was asked about may carry it.
    if (reply.token) out.token = reply.token
    return out
  }

  // For what fails before the move is sent to the page.
  async function before(step) {
    try {
      return await step()
    } catch (error) {
      throw untouched(error)
    }
  }

  async function typeSecret(bot, move, ctx, signal) {
    if (!secret) throw untouched(plain('Saved values are off, so none can be typed.'))
    const { url } = await before(() => ask('/where', bot, { ref: move.ref }, signal))
    // `url` is the field's own frame. The answer is the value, or { value, kind: 'login' | 'env' }.
    let value
    let kind
    try {
      const found = await secret(move.secret, url, ctx)
      ;({ value, kind = 'env' } = typeof found === 'string' ? { value: found } : (found ?? {}))
    } catch (error) {
      throw untouched(plain(String(error?.message)))
    }
    if (typeof value !== 'string' || !value) throw untouched(plain('There is no saved value by that name.'))
    try {
      const reply = await ask(
        '/act',
        bot,
        { move: { do: 'type', ref: move.ref, value, secret: true, kind, submit: !!move.submit, origin: new URL(url).origin } },
        signal,
      )
      return page(reply, value)
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      // A fresh error, so nothing attached to the original travels with it.
      const fresh = plain(String(error?.message).replaceAll(value, '[the saved value]'))
      throw error?.untouched === true ? untouched(fresh) : fresh
    }
  }

  // The computer's refusals are plain sentences; a missing computer gets one here.
  function workspace() {
    if (!computer) throw plain('The bots’ computer is off, so no file can be moved.')
    return computer
  }

  async function act(bot, move = {}, ctx, signal) {
    if (move.do === 'type' && move.secret !== undefined) return typeSecret(bot, move, ctx, signal)
    const { ref } = move
    if (move.do === 'upload') {
      const { data } = await before(() => workspace().take({ path: move.path, max: maxFile }, signal))
      const name = String(move.path).split('/').pop()
      return page(await ask('/act', bot, { move: { do: 'upload', ref, name, base64: data.toString('base64') } }, signal))
    }
    if (move.do === 'download') {
      const files = await before(async () => workspace())
      if (typeof move.path !== 'string' || !move.path)
        throw untouched(plain('Say where to save the file, such as /workspace/report.pdf.'))
      const reply = await ask('/act', bot, { move: { do: 'download', ref } }, signal)
      await files.put({ path: move.path, data: Buffer.from(reply.file.base64, 'base64') }, signal)
      return { ...page(reply), path: move.path }
    }
    const sent = {
      click: { do: 'click', ref },
      type: { do: 'type', ref, value: String(move.text ?? ''), submit: !!move.submit },
      press: { do: 'press', key: move.key, ...(move.token && { token: move.token }) },
      choose: { do: 'choose', ref, option: move.option },
    }[move.do]
    if (!sent) throw untouched(plain('There is no such move. Use click, type, press, choose, upload or download.'))
    return page(await ask('/act', bot, { move: sent }, signal))
  }

  async function shot(bot, path, signal) {
    const files = workspace()
    if (typeof path !== 'string' || !path) throw plain('Say where to save the picture, such as /workspace/page.png.')
    const { base64 } = await ask('/shot', bot, {}, signal)
    await files.put({ path, data: Buffer.from(base64, 'base64') }, signal)
    return { path }
  }

  async function saveKey(bot, { ref, name } = {}, signal) {
    if (!save) throw plain('Saving keys is off.')
    const { value } = await ask('/key', bot, { ref }, signal)
    try {
      await save(name, value)
    } catch (error) {
      throw plain(String(error?.message).replaceAll(value, '[the key]'))
    }
    return { name }
  }

  return { open, look, about, act, shot, saveKey }
}
