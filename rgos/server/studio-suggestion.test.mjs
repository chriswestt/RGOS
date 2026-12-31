import test from 'node:test'
import assert from 'node:assert/strict'
import { propose, compile, seekKept } from '../../web/rgos/studio-suggestion.ts'
import { timeline } from '../../web/rgos/studio-timing.ts'

const base = {
  start: 1,
  end: 16,
  cuts: [{ start: 8, end: 9 }],
  muted: false,
  originalLevel: 42,
  framing: { aspect: 'vertical', fit: 'fill', position: 65 },
  layers: [{ id: 'old', text: 'Prologue', start: 1, end: 3, x: 40, y: 50, size: 6, style: 'title' }],
  captions: [{ start: 2, end: 5, text: 'Open' }],
  placement: 'bottom',
}
const title = { text: '  Last stop  ', style: 'accent', start: 10, end: 12 }
const plan = {
  provider: 'chatgpt',
  start: 2,
  end: 14,
  muted: true,
  cuts: [{ start: 4, end: 5 }, ...base.cuts],
  captions: [title],
}
const proposeWith = (data) => propose(base, { ...plan, ...data }, 3)
const result = (omit = [], proposal = proposeWith({})) => compile(proposal, new Set(omit))
test('visual proposal preserves source coordinates and never overwrites prior edits', () => {
  const snapshot = structuredClone(base)
  const proposal = proposeWith({
    captions: [{ ...title, id: 'old', image: 'oops', png: 5 }],
    audio: {},
    layers: [],
    framing: {},
  })
  const { next, issue, focus, duration } = result([], proposal)
  assert.equal(issue, '')
  assert.equal(focus, 3.45)
  assert.equal(duration, 10)
  assert.equal(next.muted, true)
  assert.equal(next.layers[0], base.layers[0])
  assert.equal(next.captions, base.captions)
  assert.equal(next.originalLevel, 42)
  assert.equal(next.framing, base.framing)
  assert.equal(next.audio, undefined)
  const { id, ...layer } = next.layers[1]
  assert.notEqual(id, 'old')
  assert.deepEqual(layer, { ...title, text: 'Last stop', x: 50, y: 22, size: 7 })
  assert.deepEqual(next.cuts, plan.cuts)
  assert.deepEqual(base, snapshot)
})
test('every subset is reversible, including changes to old cut boundaries and audio', () => {
  const proposal = proposeWith({})
  assert.deepEqual(
    proposal.changes.map((x) => x.kind),
    ['trim', 'cut', 'audio', 'title'],
  )
  const initial = result([], proposal)
  for (let bits = 0; bits < 16; bits++) {
    const omit = [0, 1, 2, 3].filter((i) => bits & (1 << i))
    const { next, issue, duration } = result(omit, proposal)
    assert.equal(next.start, bits & 1 ? 1 : 2)
    assert.equal(next.end, bits & 1 ? 16 : 14)
    assert.deepEqual(next.cuts, bits & 2 ? base.cuts : plan.cuts)
    assert.equal(next.muted, !(bits & 4))
    assert.equal(next.layers.length, bits & 8 ? 1 : 2)
    assert.equal(duration, timeline(next.start, next.end, next.cuts).duration)
    assert.equal(Boolean(issue), bits === 15)
    if (bits === 15) assert.deepEqual(next, base)
  }
  assert.deepEqual(result([], proposal), initial)
})
test('rejects off-route or empty plans, cuts outside the trim and removal of existing cuts', () => {
  for (const data of [
    { provider: 'grok' },
    { muted: 0 },
    { start: 0 },
    { end: 17 },
    { start: NaN },
    { end: 6 },
    { cuts: [] },
    { cuts: undefined },
    { cuts: [{ start: 2, end: 10 }] },
    { cuts: [...base.cuts, { start: 8, end: 9 }] },
  ])
    assert.throws(() => proposeWith(data))
  assert.throws(() => proposeWith({ ...base, captions: [] }), /No changes/)
})
test('visual titles reject hostile, invisible and unusable values', () => {
  for (const data of [
    { text: '\u202Ereverse' },
    { text: 'a\nb' },
    { text: ' ' },
    { text: 'a'.repeat(121) },
    { style: 'style' },
    { x: -1 },
    { y: 100.01 },
    { size: 2.99 },
    { size: 21 },
    { x: '48' },
    { start: 1 },
    { end: Infinity },
    { end: 10.02 },
    { start: 8, end: 9 },
    { start: 4, end: 4.99 },
  ])
    assert.throws(() => proposeWith({ captions: [{ ...title, ...data }] }))
  assert.throws(() => proposeWith({ captions: Array(13).fill(title) }))
})
test('a valid title can touch an edit boundary and keeps exact position and size', () => {
  const { next } = result(
    [],
    proposeWith({ captions: [{ ...title, start: 5, end: 8, x: 0, y: 100, size: 20 }] }),
  )
  assert.deepEqual(
    { ...next.layers[1], id: null },
    { id: null, ...title, text: 'Last stop', start: 5, end: 8, x: 0, y: 100, size: 20 },
  )
})
test('too many existing layers block Apply until enough new titles are unchecked', () => {
  const project = {
    ...base,
    layers: Array.from({ length: 12 }, (_, n) => ({ ...base.layers[0], id: 'x' + n })),
  }
  const p = propose(project, plan, 1)
  assert.match(result([], p).issue, /12-layer/)
  assert.equal(result([3], p).issue, '')
  assert.equal(result([3], p).next.layers.length, 12)
})
test('existing audio survives reviews and a trim cannot silently drop it', () => {
  const audio = { start: 12, offset: 0, end: 4, level: 80 }
  const proposal = propose({ ...base, audio }, plan, 2)
  assert.match(result([], proposal).issue, /audio/)
  const { next, issue } = result([0], proposal)
  assert.equal(issue, '')
  assert.equal(next.audio, audio)
})
test('a proposal cannot silently cut an existing picture out of every output frame', () => {
  // A few milliseconds before a removed interval do not produce a frame.
  const logo = {
    ...base.layers[0],
    id: 'logo',
    start: 3.994,
    end: 4.8,
    png: new Uint8Array([1]),
    opacity: 65,
  }
  const project = { ...base, layers: [...base.layers, logo] }
  const proposal = propose(project, plan, 3)
  assert.match(result([], proposal).issue, /hide an existing visual/)
  const restored = result([1], proposal)
  assert.equal(restored.issue, '')
  assert.equal(restored.next.layers[1], logo)
  // A layer that still has kept frames may cross the splice.
  const across = propose({ ...base, layers: [{ ...logo, end: 5.5 }] }, plan, 3)
  assert.equal(result([], across).issue, '')
  // The cut end rounds down and the layer end rounds up. That fractional
  // difference must never reveal an otherwise fully removed graphic.
  const inside = propose(
    { ...base, layers: [{ ...logo, start: 4.2, end: 5.008 }] },
    { ...plan, cuts: [{ start: 4, end: 5.009 }, ...base.cuts] },
    3,
  )
  assert.match(result([], inside).issue, /hide an existing visual/)
})
test('comparison seeking skips removed footage and clamps to the chosen range', () => {
  const { next } = result()
  for (const [at, expected] of [
    [0, 2],
    [3.999, 3.999],
    [4, 5],
    [4.93, 5],
    [5, 5],
    [8, 9],
    [9.2, 9.2],
    [15, 14],
  ])
    assert.equal(seekKept(next, at), expected)
})
test('changing a trim cannot leave a selected title without any exported frames', () => {
  const cuts = [{ start: 4, end: 5 }]
  const proposal = propose(
    { ...base, start: 0, end: 10, cuts },
    { ...plan, start: 0.001, end: 10, cuts, captions: [{ ...title, start: 3.967, end: 4.15 }] },
    2,
  )
  assert.equal(result([], proposal).issue, '')
  assert.match(result([0], proposal).issue, /no visible frames/)
  assert.equal(result([0, 2], proposal).issue, '')
})
