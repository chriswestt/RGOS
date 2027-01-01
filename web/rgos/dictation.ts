// A dictation app types nothing while its owner speaks, and pastes the words when he
// stops. Whatever takes the cursor out of the box in between loses them.
//
// All the page sees of it is the key: held down for as long as he speaks, or pressed
// once to start and once more to stop. Neither comes with another key.
const keys = new Set(['Control', 'Alt', 'Meta', 'Fn'])
const tap = 600 // a press this short starts or stops hands-free speaking
const longest = 3 * 60_000 // how long that is taken to last when no second press is seen
const arriving = 10_000 // after he stops, the words are still on their way
const stuck = 10 * 60_000 // a key whose release never reported

const held = new Map<string, number>()
let since = 0 // when the first key of this press went down
let alone = false // nothing but these keys since then
let clicked = false // a click came with them, which is a shortcut of its own
let handsFree = 0 // speaking with no key held, until then
let grace = 0

function down(event: KeyboardEvent) {
  if (event.key === 'Shift') {
    // Part of a shortcut or a selection, and no sign either way of speaking.
    alone = false
    return
  }
  if (!keys.has(event.key)) {
    // Typing, or a shortcut: not speaking.
    alone = false
    handsFree = grace = 0
    return
  }
  if (event.repeat) return
  if (!held.size) {
    since = Date.now()
    alone = true
    clicked = false
  }
  held.set(event.key, Date.now())
}
function up(event: KeyboardEvent) {
  if (!held.delete(event.key) || held.size || !alone) return
  alone = false
  const now = Date.now()
  if (clicked || now - since >= tap) {
    // He had it down to talk and is done, or it went with a click.
    if (!clicked) handsFree = 0
    grace = now + arriving
  } else if (now < handsFree) {
    // The second short press: he has stopped.
    handsFree = 0
    grace = now + arriving
  } else handsFree = now + longest
}
// The words have arrived, or he is typing.
const over = () => {
  handsFree = grace = 0
}
// A key let go in another window never reports here.
const left = () => {
  held.clear()
  alone = false
  handsFree = grace = 0
}
if (typeof window !== 'undefined') {
  const quiet = { capture: true, passive: true }
  addEventListener('keydown', down, quiet)
  addEventListener('keyup', up, quiet)
  addEventListener('pointerdown', () => void (clicked = held.size > 0), quiet)
  for (const name of ['input', 'paste', 'compositionstart']) addEventListener(name, over, quiet)
  addEventListener('blur', left)
  document.addEventListener('visibilitychange', left)
}

/** He is probably speaking to a dictation app right now, or his words are on their way. */
export function dictating() {
  const now = Date.now()
  for (const at of held.values()) if (now - at < stuck) return true
  return now < handsFree || now < grace
}
