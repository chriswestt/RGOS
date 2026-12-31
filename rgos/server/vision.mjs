import { lstatSync, readdirSync, rmdirSync, unlinkSync } from 'node:fs'
import { lstat, open, realpath, unlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join, sep } from 'node:path'
import { crc32, inflateSync } from 'node:zlib'

const signature = Buffer.from('89504e470d0a1a0a', 'hex')
const maxSize = 10 * 1024 * 1024
const chromaticity = [31270, 32900, 64000, 33000, 30000, 60000, 15000, 6000]

// Local ceilings on approved PNG bytes, before any client-side base64 encoding.
export const visionLimits = Object.freeze({
  chatgpt: Object.freeze({ count: 100, each: maxSize, total: 40 * 1024 * 1024 }),
  claude: Object.freeze({ count: 100, each: 3.75 * 1024 * 1024, total: 20 * 1024 * 1024 }),
})
export const supportsVision = (id) => typeof id === 'string' && Object.hasOwn(visionLimits, id)

// Check shape, route and aggregate limits before any copying, decoding or
// allowance filtering. The original one-frame Studio contract is Codex-only.
export function validVisionRequest(order, image, images) {
  if (image === undefined && images === undefined) return true
  if (!Array.isArray(order) || order.length !== 1 || !supportsVision(order[0])) return false
  if (image !== undefined && (images !== undefined || order[0] !== 'chatgpt')) return false
  const frames = image === undefined ? images : [image]
  const limit = visionLimits[order[0]]
  if (!Array.isArray(frames) || !frames.length || frames.length > limit.count) return false
  let total = 0
  for (const frame of frames) {
    if (!Buffer.isBuffer(frame) || !frame.length || frame.length > limit.each) return false
    total += frame.length
    if (total > limit.total) return false
  }
  return true
}

// The browser has already rendered an opaque, single-frame canvas. Accept
// only the raster subset we can verify. No EXIF, ICC payloads, text, APNG,
// unused palettes, extension chunks or bytes after the zlib stream or IEND.
export function validateVisionPng(bytes) {
  if (!Buffer.isBuffer(bytes) || bytes.length > maxSize || !bytes.subarray(0, 8).equals(signature))
    return false
  let stride, height
  const seen = new Set()
  const parts = []
  for (let at = 8, chunks = 0; at + 12 <= bytes.length && chunks < 4096; chunks++) {
    const length = bytes.readUInt32BE(at)
    const end = at + 8 + length
    if (end + 4 > bytes.length || bytes.readUInt32BE(end) !== crc32(bytes.subarray(at + 4, end))) return false
    const type = bytes.toString('latin1', at + 4, at + 8)
    const value = bytes.subarray(at + 8, end)
    at = end + 4
    if (!chunks) {
      if (type !== 'IHDR' || length !== 13) return false
      const width = value.readUInt32BE()
      height = value.readUInt32BE(4)
      if (!width || !height || width > 1536 || height > 1536) return false
      if (value[8] !== 8 || ![2, 6].includes(value[9]) || value[10] || value[11] || value[12]) return false
      stride = 1 + width * (value[9] === 2 ? 3 : 4)
    } else if (type === 'IDAT') {
      parts.push(value)
    } else if (type === 'IEND') {
      if (length || !parts.length || at !== bytes.length) return false
      const packed = Buffer.concat(parts)
      const size = stride * height
      try {
        const { buffer, engine } = inflateSync(packed, { maxOutputLength: size, info: true })
        if (buffer.length !== size || engine.bytesWritten !== packed.length) return false
        for (let row = 0; row < size; row += stride) if (buffer[row] > 4) return false
        return true
      } catch {
        return false
      }
    } else {
      if (parts.length || seen.has(type)) return false
      seen.add(type)
      if (type === 'sRGB') {
        if (length !== 1 || value[0] > 3) return false
      } else if (type === 'gAMA') {
        if (length !== 4 || value.readUInt32BE() !== 45455) return false
      } else if (type === 'cHRM') {
        if (length !== 32 || !chromaticity.every((v, i) => value.readUInt32BE(i * 4) === v)) return false
      } else return false
    }
  }
  return false
}

// Keep the CLI working directory outside the data and sign-in directories.
// An empty receipt in the locked instance identifies exactly one private
// file, even if the temporary folder is later replaced or a backup restored.
const receipt = /^\.vision-v1-(rgos-turn-[a-zA-Z0-9]{6})(?:-\d+){6}(?:-i([1-9]\d?))?$/
const identity = (s) => s.dev + '-' + s.ino
const owned = (s) => s.uid === BigInt(process.getuid()) && !(s.mode & 0o077n)
const privateFile = (s) => s.isFile() && s.nlink === 1n && owned(s)
const stats = { bigint: true }

function receiptName(root, dir, folder, file, index) {
  if (!root.isDirectory() || !owned(root) || !folder.isDirectory() || !owned(folder) || !privateFile(file))
    throw Error('Private image storage required')
  const suffix = index ? '-i' + index : ''
  const name = '.vision-v1-' + basename(dir) + '-' + [root, folder, file].map(identity).join('-') + suffix
  if (!receipt.test(name)) throw Error('Invalid image directory')
  return name
}

export function trackVision(directory) {
  const markers = []
  return {
    async register(dir, handle, index) {
      const name = receiptName(
        await lstat(directory, stats),
        dir,
        await lstat(dir, stats),
        await handle.stat(stats),
        index,
      )
      const path = join(directory, name)
      await writeFile(path, '', { flag: 'wx', mode: 0o600, flush: true })
      markers.push(path)
    },
    async clear() {
      await Promise.all(markers.map((marker) => unlink(marker)))
    },
  }
}

const frameName = (index) => (index ? 'frame-' + index + '.png' : 'frame.png')

// Only after openStorage acquires the worker lock. Never enumerate a shared
// temp root, follow a link, recurse into a directory or touch CLI side files.
export function sweepVision(directory) {
  const root = lstatSync(directory, stats)
  if (!root.isDirectory() || !owned(root)) return
  for (const name of readdirSync(directory)) {
    const match = receipt.exec(name)
    if (!match) continue
    const marker = join(directory, name)
    const dir = join(tmpdir(), match[1])
    const index = Number(match[2] || 0)
    const file = join(dir, frameName(index))
    try {
      const info = lstatSync(marker, stats)
      if (!privateFile(info) || info.size !== 0n) continue
      const folder = lstatSync(dir, stats)
      if (!folder.isDirectory() || !owned(folder)) continue
      const frame = lstatSync(file, stats)
      if (!privateFile(frame) || receiptName(root, dir, folder, frame, index) !== name) continue
      unlinkSync(file)
      unlinkSync(marker)
      rmdirSync(dir)
    } catch (error) {
      if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code))
        console.warn('Could not clear an interrupted image review. Check private storage permissions.')
    }
  }
}

// The launcher owns this new per-turn directory and removes it in finally,
// including probe failures, revoked permissions and canceled CLI requests.
// Never derive a path from a chat, original filename or user-controlled text.
export async function privateVisionDirectory(cwd, authRoot) {
  const [dir, root, info] = await Promise.all([realpath(cwd), realpath(authRoot), lstat(cwd)])
  if (
    !info.isDirectory() ||
    info.uid !== process.getuid() ||
    info.mode & 0o077 ||
    dir === root ||
    dir.startsWith(root + sep)
  )
    throw new Error('Private image directory required')
  return dir
}

export async function stageVision(cwd, authRoot, image, signal, tracking) {
  const dir = await privateVisionDirectory(cwd, authRoot)
  const frames = Array.isArray(image) ? image : [image]
  if (!validVisionRequest(['chatgpt'], undefined, frames)) throw Error('Invalid image request')
  const paths = []
  for (const [index, frame] of frames.entries()) {
    signal?.throwIfAborted()
    const file = frameName(index)
    const handle = await open(join(dir, file), 'wx', 0o600)
    try {
      await tracking?.register(dir, handle, index)
      await handle.writeFile(frame, { signal })
    } finally {
      await handle.close()
    }
    paths.push('--image', file)
  }
  // --image takes one or more paths. The next option ends that list before
  // the stdin prompt marker. Keep logs and SQLite in the disposable turn.
  return [
    ...paths,
    ...[
      'model_provider="openai"',
      'history.persistence="none"',
      'project_doc_max_bytes=0',
      'analytics.enabled=false',
      'feedback.enabled=false',
      'otel.exporter="none"',
      'otel.trace_exporter="none"',
      'otel.metrics_exporter="none"',
      'otel.log_user_prompt=false',
      'otel.log_agent_responses=false',
      'features.view_image=false',
      'features.memories=false',
      'features.tool_suggest=false',
      'mcp_servers={}',
      'log_dir=' + JSON.stringify(dir),
      'sqlite_home=' + JSON.stringify(dir),
    ].flatMap((value) => ['-c', value]),
  ]
}

// Inspect each event as it arrives. Only text and reasoning are expected.
// Stop on an unknown event, a tool request or output after a terminal event.
export function visionInspector() {
  let ended = false
  let failed = false
  return (event) => {
    if (ended) return false
    if (failed && !['error', 'turn.failed'].includes(event?.type)) return false
    if (['item.started', 'item.updated', 'item.completed'].includes(event?.type))
      return (
        ['agent_message', 'reasoning'].includes(event.item?.type) &&
        !/iVBORw0KGgo|data:image\//i.test(event.item.text || '')
      )
    if (
      event?.item ||
      !['thread.started', 'turn.started', 'turn.completed', 'turn.failed', 'error'].includes(event?.type)
    )
      return false
    if (event.type === 'error') failed = true
    ended = event.type === 'turn.completed' || event.type === 'turn.failed'
    return true
  }
}

// See https://code.claude.com/docs/en/claude-directory. Older releases
// cached images in the persistent client profile even in print mode.
export function claudePrivateImages(version) {
  const match = /^2\.(\d+)\.(\d+) \(Claude Code\)$/.exec(version)
  return !!match && (Number(match[1]) > 1 || (Number(match[1]) === 1 && Number(match[2]) >= 275))
}

// One message, one bounded line on stdin. Never create an image file, pass a
// local path in the prompt or ask for tools to read an attachment.
export function claudeVisionInput(frames, prompt) {
  const content = frames.map((frame) => ({
    type: 'image',
    source: { type: 'base64', media_type: 'image/png', data: frame.toString('base64') },
  }))
  content.push({ type: 'text', text: prompt })
  const user = { type: 'user', message: { role: 'user', content }, parent_tool_use_id: null }
  return Buffer.from(JSON.stringify(user) + '\n')
}

export function claudeVisionInspector() {
  let session,
    ended = false
  const empty = (list) => Array.isArray(list) && !list.length
  return (event, index) => {
    if (
      ended ||
      !event ||
      event.parent_tool_use_id != null ||
      /iVBORw0KGgo|data:image\//i.test(JSON.stringify(event))
    )
      return false
    if (index === 0) {
      session = event.session_id
      return (
        event.type === 'system' &&
        event.subtype === 'init' &&
        typeof session === 'string' &&
        !!session &&
        event.apiKeySource === 'none' &&
        empty(event.tools) &&
        empty(event.mcp_servers) &&
        empty(event.plugins ?? [])
      )
    }
    if (event.session_id !== session) return false
    if (event.type === 'rate_limit_event') return true
    // A bare count of thinking tokens, sent whenever Claude reasons first.
    if (event.type === 'system' && event.subtype === 'thinking_tokens') return true
    if (event.type === 'assistant') {
      const content = event.message?.content
      return (
        Array.isArray(content) &&
        content.every((part) => ['text', 'thinking', 'redacted_thinking'].includes(part?.type)) &&
        !['refusal', 'tool_use'].includes(event.message.stop_reason)
      )
    }
    if (event.type !== 'result') return false
    ended = true
    return empty(event.permission_denials) && !['refusal', 'tool_use'].includes(event.stop_reason)
  }
}
