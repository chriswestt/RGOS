// Orgo's unscaled Linux PNG uses the same pixel coordinates as pointer input.
// Read only 8-bit opaque RGB(A) screenshots. Re-encode the reviewed raster
// without metadata, animation or hidden alpha channels before any sharing.
import { crc32, deflateSync, inflateSync } from 'node:zlib'
import { validateVisionPng } from './vision.mjs'

const signature = Buffer.from('89504e470d0a1a0a', 'hex')
function chunk(name, data) {
  const block = Buffer.alloc(12 + data.length)
  block.writeUInt32BE(data.length)
  block.write(name, 4)
  data.copy(block, 8)
  block.writeUInt32BE(crc32(block.subarray(4, -4)), block.length - 4)
  return block
}

function paeth(a, b, c) {
  const da = Math.abs(b - c)
  const db = Math.abs(a - c)
  const dc = Math.abs(a + b - 2 * c)
  return da <= db && da <= dc ? a : db <= dc ? b : c
}

function raster(bytes) {
  if (!bytes.subarray(0, 8).equals(signature)) throw Error()
  let width, height, channels, ended
  const parts = []
  for (let at = 8, count = 0; at + 12 <= bytes.length && count < 4096; count++) {
    const length = bytes.readUInt32BE(at)
    const end = at + 8 + length
    if (end + 4 > bytes.length || bytes.readUInt32BE(end) !== crc32(bytes.subarray(at + 4, end)))
      throw Error()
    const type = bytes.toString('latin1', at + 4, at + 8)
    const data = bytes.subarray(at + 8, end)
    at = end + 4
    if (!count) {
      if (type !== 'IHDR' || length !== 13) throw Error()
      width = data.readUInt32BE()
      height = data.readUInt32BE(4)
      if (!width || !height || width > 4096 || height > 4096 || width * height > 9000000) throw Error()
      if (data[8] !== 8 || ![2, 6].includes(data[9]) || data[10] || data[11] || data[12]) throw Error()
      channels = data[9] === 2 ? 3 : 4
    } else if (type === 'IDAT') parts.push(data)
    else if (type === 'IEND') {
      if (length || at !== bytes.length) throw Error()
      ended = true
      break
    } else if (!/^[a-z]/.test(type) || ['acTL', 'fdAT', 'fcTL', 'tRNS'].includes(type)) throw Error()
  }
  if (!parts.length || !ended) throw Error()
  const row = width * channels + 1
  const packed = Buffer.concat(parts)
  const { buffer, engine } = inflateSync(packed, { maxOutputLength: row * height, info: true })
  if (buffer.length !== row * height || engine.bytesWritten !== packed.length) throw Error()
  for (let start = 0; start < buffer.length; start += row) {
    const filter = buffer[start]
    if (filter > 4) throw Error()
    for (let i = start + 1; i < start + row; i++) {
      const left = i > start + channels ? buffer[i - channels] : 0
      const up = start ? buffer[i - row] : 0
      const corner = start && i > start + channels ? buffer[i - row - channels] : 0
      if (filter === 1) buffer[i] += left
      if (filter === 2) buffer[i] += up
      if (filter === 3) buffer[i] += (left + up) >> 1
      if (filter === 4) buffer[i] += paeth(left, up, corner)
      if (channels === 4 && (i - start) % 4 === 0 && buffer[i] !== 255) throw Error()
    }
  }
  return { width, height, channels, row, buffer }
}

export function controlScreen(bytes) {
  const source = raster(bytes)
  const scale = Math.min(1, 1536 / Math.max(source.width, source.height))
  const width = Math.max(1, Math.round(source.width * scale))
  const height = Math.max(1, Math.round(source.height * scale))
  const column = (x) => Math.floor(((x + 0.5) * source.width) / width)
  const line = (y) => Math.floor(((y + 0.5) * source.height) / height)
  const data = Buffer.alloc((width * 3 + 1) * height)
  for (let y = 0, to = 0; y < height; y++) {
    to++
    const base = line(y) * source.row + 1
    for (let x = 0; x < width; x++) {
      const from = base + column(x) * source.channels
      data[to++] = source.buffer[from]
      data[to++] = source.buffer[from + 1]
      data[to++] = source.buffer[from + 2]
    }
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(width)
  header.writeUInt32BE(height, 4)
  header[8] = 8
  header[9] = 2
  const png = Buffer.concat([
    signature,
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(data, { level: 1 })),
    chunk('IEND', Buffer.alloc(0)),
  ])
  if (!validateVisionPng(png)) throw Error()
  return {
    width,
    height,
    png,
    // Always compare the original, full-resolution neighborhood again.
    // Avoid unrelated changes to the clock or a distant animation.
    target(x, y, fresh) {
      const next = raster(fresh)
      if (source.width !== next.width || source.height !== next.height || source.channels !== next.channels)
        return
      const px = column(x),
        py = line(y)
      for (let i = Math.max(0, py - 60); i <= Math.min(py + 60, source.height - 1); i++) {
        const start = i * source.row + 1 + Math.max(0, px - 90) * source.channels
        const end = i * source.row + 1 + Math.min(source.width, px + 91) * source.channels
        if (!source.buffer.subarray(start, end).equals(next.buffer.subarray(start, end))) return
      }
      return { x: px, y: py }
    },
    clear() {
      source.buffer.fill(0)
      png.fill(0)
    },
  }
}
