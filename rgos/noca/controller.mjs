// Talks to NVIDIA NOCA's computer controller on this Mac, over loopback only.
// https://github.com/NVIDIA/NOCA · Apache-2.0
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Bots receive a plain 8-bit PNG up to 1440 pixels wide. Drop color profiles,
// timestamps and any other metadata chunks the screenshot tools add.
export function plainPng(bytes) {
  const parts = [bytes.subarray(0, 8)]
  for (let at = 8; at + 12 <= bytes.length; ) {
    const end = at + 12 + bytes.readUInt32BE(at)
    if (['IHDR', 'IDAT', 'IEND'].includes(bytes.toString('latin1', at + 4, at + 8)))
      parts.push(bytes.subarray(at, end))
    at = end
  }
  return Buffer.concat(parts)
}
export async function shrink(bytes, limit = 3.7 * 1024 * 1024) {
  const directory = await mkdtemp(join(tmpdir(), 'rgos-screen-'))
  try {
    const source = join(directory, 'in.png')
    const target = join(directory, 'out.png')
    await writeFile(source, bytes, { mode: 0o600 })
    for (const edge of [1440, 1200, 960]) {
      const longest = Math.max(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
      await run('/usr/bin/sips', ['-s', 'format', 'png', '-Z', String(Math.min(edge, longest)), source, '--out', target])
      const image = plainPng(await readFile(target))
      if (image.length <= limit) return image
    }
    throw Error('The screenshot is too large.')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

const fault = (code, message = code) => Object.assign(Error(message), { code })

export function createController({ port, token, ca, resize = shrink, pause = sleep }) {
  function send(method, path, body, timeout = 35000) {
    return new Promise((resolve, reject) => {
      const payload = body && JSON.stringify(body)
      const req = request(
        {
          host: '127.0.0.1',
          port,
          method,
          path,
          ca,
          agent: false,
          timeout,
          headers: {
            Authorization: 'Bearer ' + token,
            ...(payload && { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) }),
          },
        },
        async (res) => {
          try {
            const chunks = []
            for await (const chunk of res) chunks.push(chunk)
            const raw = Buffer.concat(chunks)
            if (res.headers['content-type']?.startsWith('image/')) return resolve(raw)
            const value = JSON.parse(raw)
            if (value.ok !== true) throw fault('refused', value.error?.message || value.error?.code || 'Refused')
            resolve(value.data)
          } catch (error) {
            reject(error)
          }
        },
      )
      req.on('timeout', () => req.destroy(fault('timeout', 'The controller did not answer.')))
      req.on('error', reject)
      req.end(payload)
    })
  }

  let screens, shot
  async function observe(index, media = 'image/jpeg') {
    const screen = screens[index - 1] ?? screens[0]
    const { state } = await send(
      'GET',
      '/screenshot/?media_type=' + media + '&display_id=' + encodeURIComponent(screen.display_id),
    )
    return state
  }
  const cursor = (state) => state.cursor?.cursor_position_desktop_px
  const apart = (a, b) => !!a && !!b && Math.hypot(a.x - b.x, a.y - b.y) > 6

  async function capture({ display = 1 }) {
    const { displays } = await send('GET', '/screenshot/screen')
    screens = [...displays].sort((a, b) => Number(b.primary) - Number(a.primary))
    const index = Math.min(display, screens.length)
    const state = await observe(index, 'image/png')
    const original =
      state.image.disposition === 'inline'
        ? Buffer.from(state.image.base64, 'base64')
        : await send('GET', '/artifacts/' + encodeURIComponent(state.image.artifact_id))
    const image = await resize(original)
    shot = { index, width: image.readUInt32BE(16), height: image.readUInt32BE(20), cursor: cursor(state) }
    return { image: image.toString('base64'), width: shot.width, height: shot.height, displays: screens.length }
  }

  // Wait for a still pointer, so a bot never fights the owner for the mouse.
  async function settle({ tries = 20, still = 4 } = {}) {
    screens ??= (await send('GET', '/screenshot/screen')).displays
    let before,
      calm = 0
    for (let i = 0; i < tries; i++) {
      const now = cursor(await observe(shot?.index ?? 1))
      calm = before && !apart(before, now) ? calm + 1 : 0
      if (calm >= still) return { quiet: true }
      before = now
      await pause(400)
    }
    return { quiet: false }
  }

  async function act({ actions }) {
    if (!shot) throw fault('refused', 'Take a screenshot first.')
    const focused = { focused: true }
    let first = true
    for (const action of actions) {
      if (action.do === 'wait') {
        await pause(action.seconds * 1000)
        continue
      }
      // Observations expire after 30 seconds, less than a bot may think. Take
      // a fresh one, and use it to notice whether the owner moved the mouse.
      const state = await observe(shot.index)
      if (first && apart(shot.cursor, cursor(state))) return { moved: true }
      if (!first && apart(shot.after, cursor(state))) return { moved: true, partly: true }
      first = false
      const scale = {
        x: state.geometry.image_width_px / shot.width,
        y: state.geometry.image_height_px / shot.height,
      }
      const at = (x, y) => ({ point: { space: 'capture_px', x: x * scale.x, y: y * scale.y } })
      const { do: kind, x, y } = action
      const step = {
        click: () => ({ action: 'click', target: at(x, y), button: action.button, count: action.count }),
        move: () => ({ action: 'move_pointer', target: at(x, y) }),
        drag: () => ({ action: 'drag', from: at(x, y), to: at(action.toX, action.toY) }),
        scroll: () => ({
          action: 'scroll',
          target: at(x, y),
          direction: action.direction,
          amount: action.amount,
        }),
        type: () => ({ action: 'type_text', target: focused, text: action.text }),
        key: () => ({ action: 'key_press', target: focused, key: action.key, presses: action.times }),
        hotkey: () => ({ action: 'hotkey', target: focused, keys: action.keys }),
      }[kind]
      if (!step) throw fault('refused', 'Unknown action.')
      const report = await send('POST', '/actions', { state_id: state.header.state_id, actions: [step()] })
      const outcome = report.results[0]
      // Never repeat an uncertain move. The bot looks at the screen instead.
      if (outcome.execution.status !== 'dispatched')
        return { error: kind + ' was ' + outcome.execution.status + '. ' + (outcome.error?.message ?? '') }
      shot.after = cursor(await observe(shot.index))
    }
    await pause(700)
    return {}
  }

  return {
    async health() {
      try {
        const data = await send('GET', '/health/ready', undefined, 8000)
        return data.ready ? { ready: true } : { ready: false, problem: 'permission' }
      } catch {
        return { ready: false, problem: 'starting' }
      }
    },
    capture,
    settle,
    act,
    reset() {
      shot = screens = undefined
    },
  }
}
