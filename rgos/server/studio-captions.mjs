import { captionBox, maxCues, maxSequenceBytes, maxStripHeight } from '../../web/rgos/studio-cues.ts'
import { fps } from '../../web/rgos/studio-timing.ts'

const invalid = () => Object.assign(Error('Use a valid Studio caption track.'), { status: 400, expose: true })
export function readTrack(track, duration) {
  if (track === undefined) return
  const { id, frames, placement } = track ?? {}
  if (
    !track ||
    Object.keys(track).length !== 3 ||
    typeof id !== 'string' ||
    !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id) ||
    !['top', 'bottom'].includes(placement) ||
    !Array.isArray(frames) ||
    frames.length < 2 ||
    frames.length > maxCues * 2 + 1 ||
    frames[0] !== 0 ||
    !frames.every(
      (n, i) => Number.isSafeInteger(n) && (!i || n > frames[i - 1]) && n <= Math.ceil(duration * fps),
    )
  )
    throw invalid()
  return { id, frames, placement }
}

// The attachment gate verified a private staged PNG and opened its descriptor.
// Check every image in the sequence before passing that descriptor to FFmpeg.
export async function verifySequence(file, expected) {
  const { size } = await file.stat()
  if (size > maxSequenceBytes) throw invalid()
  const bytes = Buffer.alloc(size)
  let offset = 0
  while (offset < size) {
    const { bytesRead } = await file.read(bytes, offset, size - offset, offset)
    if (!bytesRead) throw invalid()
    offset += bytesRead
  }
  let i = 0,
    dimensions
  for (let n = 0; n < expected; n++) {
    if (
      i + 33 > size ||
      bytes.toString('hex', i, i + 8) !== '89504e470d0a1a0a' ||
      bytes.readUInt32BE(i + 8) !== 13 ||
      bytes.toString('latin1', i + 12, i + 16) !== 'IHDR'
    )
      throw invalid()
    const width = bytes.readUInt32BE(i + 16),
      height = bytes.readUInt32BE(i + 20)
    const layout = bytes.toString('hex', i + 16, i + 29)
    if (
      width < 2 ||
      height < 2 ||
      width > 1920 ||
      height > maxStripHeight ||
      bytes[i + 24] !== 8 ||
      ![2, 6].includes(bytes[i + 25]) ||
      (dimensions && layout !== dimensions)
    )
      throw invalid()
    dimensions = layout
    i += 33
    let data = false
    for (let count = 0; ; count++) {
      if (i + 12 > size || count > 1024) throw invalid()
      const length = bytes.readUInt32BE(i)
      const name = bytes.toString('latin1', i + 4, i + 8)
      if (length > size - i - 12 || ['IHDR', 'acTL', 'fcTL', 'fdAT'].includes(name)) throw invalid()
      i += 12 + length
      if (name === 'IDAT') data = true
      if (name === 'IEND') {
        if (!data || length) throw invalid()
        break
      }
    }
  }
  if (i !== size) throw invalid()
}

// A balanced tree keeps expression depth small even with 100 separate cues.
// Only validated integers appear in the expression. Changes are frame-exact.
export function captionFilter(track, layout, index) {
  const { frames, placement } = track
  const at = (start, end) => {
    if (end === start + 1) return String(frames[start])
    const mid = (start + end) >> 1
    return `if(lt(N,${mid}),${at(start, mid)},${at(mid, end)})`
  }
  const { width, height, top } = captionBox(layout.width, layout.height, placement)
  return [
    `[${index}:v:0]scale=${width}:${height},format=rgba,settb=1/${fps},setpts='${at(0, frames.length)}'[captions]`,
    `[v${index - 1}][captions]overlay=x=0:y=${top}[v${index}]`,
  ]
}
