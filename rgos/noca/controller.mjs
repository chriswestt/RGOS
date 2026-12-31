// Talks to NVIDIA NOCA's computer controller on this Mac, over loopback only.
// https://github.com/NVIDIA/NOCA · Apache-2.0
import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { request } from 'node:https'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { crc32, deflateSync, inflateSync } from 'node:zlib'

const run = promisify(execFile)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// Bots receive a plain 8-bit PNG up to 1280 pixels wide. Drop color profiles,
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
    for (const edge of [1280, 1120, 960]) {
      const longest = Math.max(bytes.readUInt32BE(16), bytes.readUInt32BE(20))
      await run('/usr/bin/sips', ['-s', 'format', 'png', '-Z', String(Math.min(edge, longest)), source, '--out', target])
      const image = lighten(plainPng(await readFile(target)))
      if (image.length <= limit) return image
    }
    throw Error('The screenshot is too large.')
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
}

// Decode the plain PNGs made above, enough to tell whether two differ.
export function pixels(png) {
  const width = png.readUInt32BE(16),
    height = png.readUInt32BE(20),
    size = png[25] === 6 ? 4 : 3,
    stride = width * size
  const parts = []
  for (let at = 8; at + 12 <= png.length; at += 12 + png.readUInt32BE(at))
    if (png.toString('latin1', at + 4, at + 8) === 'IDAT')
      parts.push(png.subarray(at + 8, at + 8 + png.readUInt32BE(at)))
  const raw = inflateSync(Buffer.concat(parts))
  const data = Buffer.alloc(stride * height)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)],
      from = y * (stride + 1) + 1,
      to = y * stride
    for (let i = 0; i < stride; i++) {
      const left = i >= size ? data[to + i - size] : 0,
        up = y ? data[to + i - stride] : 0,
        corner = y && i >= size ? data[to + i - stride - size] : 0
      let guess = 0
      if (filter === 1) guess = left
      else if (filter === 2) guess = up
      else if (filter === 3) guess = (left + up) >> 1
      else if (filter === 4) {
        const p = left + up - corner,
          a = Math.abs(p - left),
          b = Math.abs(p - up),
          c = Math.abs(p - corner)
        guess = a <= b && a <= c ? left : b <= c ? up : corner
      }
      data[to + i] = raw[from + i] + guess
    }
  }
  return { width, height, size, data }
}
// Each move uploads one picture, so keep it small. Fewer shades compress far
// better, and text and buttons stay just as readable.
export function lighten(png) {
  const { width, height, size, data } = pixels(png)
  const stride = width * 3
  const raw = Buffer.alloc((stride + 1) * height)
  for (let y = 0, from = 0; y < height; y++) {
    let to = y * (stride + 1) + 1
    for (let x = 0; x < width; x++, from += size)
      for (let c = 0; c < 3; c++) raw[to++] = Math.round(data[from + c] / 17) * 17
  }
  const chunk = (type, body) => {
    const out = Buffer.alloc(12 + body.length)
    out.writeUInt32BE(body.length)
    out.write(type, 4, 'latin1')
    body.copy(out, 8)
    out.writeUInt32BE(crc32(out.subarray(4, 8 + body.length)), 8 + body.length)
    return out
  }
  const head = Buffer.alloc(13)
  head.writeUInt32BE(width)
  head.writeUInt32BE(height, 4)
  head.set([8, 2], 8)
  return Buffer.concat([
    png.subarray(0, 8),
    chunk('IHDR', head),
    chunk('IDAT', deflateSync(raw, { level: 7 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
}
// A pointer, a blinking caret or the clock is far below one percent. A new
// window, page or menu is above it.
export function sameScreen(first, second) {
  const a = pixels(first),
    b = pixels(second)
  if (a.width !== b.width || a.height !== b.height || a.size !== b.size) return false
  let changed = 0
  for (let i = 0; i < a.data.length; i += a.size)
    if (
      Math.abs(a.data[i] - b.data[i]) + Math.abs(a.data[i + 1] - b.data[i + 1]) + Math.abs(a.data[i + 2] - b.data[i + 2]) >
      48
    )
      changed++
  return changed / (a.width * a.height) < 0.01
}

const fault = (code, message = code) => Object.assign(Error(message), { code })

const openItem = ({ app, url }) => run('/usr/bin/open', app ? ['-a', app] : [url], { timeout: 15000 })

export function createController({ port, token, ca, resize = shrink, pause = sleep, open = openItem }) {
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

  const picture = async (state) =>
    resize(
      state.image.disposition === 'inline'
        ? Buffer.from(state.image.base64, 'base64')
        : await send('GET', '/artifacts/' + encodeURIComponent(state.image.artifact_id)),
    )

  async function capture({ display = 1 }) {
    const { displays } = await send('GET', '/screenshot/screen')
    screens = [...displays].sort((a, b) => Number(b.primary) - Number(a.primary))
    const index = Math.min(display, screens.length)
    const state = await observe(index, 'image/png')
    const image = await picture(state)
    shot = { image, index, width: image.readUInt32BE(16), height: image.readUInt32BE(20), cursor: cursor(state) }
    return { image: image.toString('base64'), width: shot.width, height: shot.height, displays: screens.length }
  }

  // Wait for a still pointer, so a bot never fights the owner for the mouse.
  async function settle({ tries = 12, still = 2 } = {}) {
    screens ??= (await send('GET', '/screenshot/screen')).displays
    let before,
      calm = 0
    for (let i = 0; i < tries; i++) {
      const now = cursor(await observe(shot?.index ?? 1))
      calm = before && !apart(before, now) ? calm + 1 : 0
      if (calm >= still) return { quiet: true }
      before = now
      await pause(150)
    }
    return { quiet: false }
  }

  async function act({ actions }) {
    if (!shot) throw fault('refused', 'Take a screenshot first.')
    const focused = { focused: true }
    // Every move returns the screen right after it. Build the next move on that
    // state, so only the first one needs an extra look.
    let state
    for (const action of actions) {
      if (action.do === 'wait') {
        await pause(action.seconds * 1000)
        state = undefined
        continue
      }
      // Observations expire after 30 seconds, less than a bot may think. Take
      // a fresh one, and use it to notice whether the owner moved the mouse.
      if (!state) {
        state = await observe(shot.index)
        if (shot.after ? apart(shot.after, cursor(state)) : apart(shot.cursor, cursor(state))) {
          if (shot.after) return { moved: true, partly: true }
          // The pointer drifted while the bot was thinking. That is fine once
          // it rests and the screen still looks the way the bot saw it.
          if (!(await settle({ tries: 8 })).quiet) return { moved: true }
          state = await observe(shot.index, 'image/png')
          if (!sameScreen(shot.image, await picture(state))) return { changed: true }
        }
      }
      if (action.do === 'open') {
        try {
          await open(action)
        } catch {
          return { error: 'macOS could not open ' + (action.app ?? action.url) }
        }
        await pause(1200)
        state = undefined
        continue
      }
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
      const next = report.final_successor
      state = next?.visual && {
        header: { state_id: next.state_id },
        geometry: next.visual.geometry,
        cursor: next.visual.cursor,
      }
      shot.after = cursor(state ?? (await observe(shot.index)))
    }
    await pause(400)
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
