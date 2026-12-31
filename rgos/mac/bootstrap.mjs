// A private, one-shot pipe from RGOS.app. Keep secrets out of the process
// arguments, launch environment, logs and browser. No generic settings import.
import { fileURLToPath } from 'node:url'
import { fstatSync, readFileSync } from 'node:fs'

// Only the launcher supplies a channel on stdin and inherits an anonymous
// output pipe. Plain server starts, terminals and redirected files get no events.
function connect(channel) {
  if (typeof channel !== 'string' || !/^[0-9A-F-]{36}$/.test(channel) || !fstatSync(1).isFIFO()) return
  const stream = process.stdout
  const id = (s) => typeof s === 'string' && /^[a-f0-9-]{36}$/i.test(s)
  function notify({ type, status, threadId, runId, label, messageId, speaker }) {
    if (type !== 'run' || !['done', 'paused', 'error'].includes(status)) return
    if (!id(threadId) || !id(runId) || !stream.writable || stream.writableNeedDrain) return
    // No prompt, message, raw error, link, credential or account data.
    const clean = (label) =>
      typeof label === 'string'
        ? Array.from(
            label
              .slice(0, 512)
              .replace(/[\s\p{Cc}\p{Cf}\p{Cs}]+/gu, ' ')
              .trim(),
          )
            .slice(0, 80)
            .join('')
        : ''
    const notice = { status, threadId, runId, label: clean(label) }
    if (id(messageId)) notice.messageId = messageId
    if (speaker && notice.messageId) notice.speaker = clean(speaker)
    stream.write(channel + ' ' + JSON.stringify(notice) + '\n')
  }
  stream.on('error', () => process.off('rgos:task-alert', notify))
  // Only a fixed command, never app data or a key, crosses this pipe.
  process.on('rgos:open-composio', () => {
    if (stream.writable && !stream.writableNeedDrain) stream.write(channel + ' open-composio\n')
  })
  process.on('rgos:task-alert', notify)
}

function configure() {
  const input = readFileSync(0)
  if (!input.length) return
  try {
    const {
      channel,
      vaultKey,
      COMPOSIO_API_KEY: key,
      RGOS_COMPOSIO_USER_ID: user,
      ORGO_API_KEY: computerKey,
      RGOS_ORGO_COMPUTER_ID: computerId,
    } = JSON.parse(input)
    if (computerKey !== undefined || computerId !== undefined) {
      if (
        typeof computerKey !== 'string' ||
        !/^sk_[!-~]{1,2045}$/.test(computerKey) ||
        typeof computerId !== 'string' ||
        !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(computerId)
      )
        throw Error()
      // Only the worker starting in this process can consume this pair,
      // exactly once. Even a subprocess inheriting process.env never gets it.
      process.once('rgos:orgo', (receive) => receive({ key: computerKey, id: computerId }))
    }
    if (vaultKey) process.once('rgos:vault', receive => receive(vaultKey))
    connect(channel)
    if (key === undefined && user === undefined) return
    if (typeof key !== 'string' || typeof user !== 'string') throw Error()
    process.env.COMPOSIO_API_KEY = key
    process.env.RGOS_COMPOSIO_USER_ID = user
  } catch {
    throw Error('Invalid private RGOS settings.')
  } finally {
    input.fill(0)
  }
}
configure()
process.env.RGOS_IMAGES_APP = fileURLToPath(new URL('../Helpers/RGOS%20Images.app', import.meta.url))
process.env.RGOS_OCR_BIN = fileURLToPath(new URL('../MacOS/RGOSReadText', import.meta.url))
await import('./server/index.mjs')
