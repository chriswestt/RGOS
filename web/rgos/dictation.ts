// A dictation app types nothing while its owner speaks, and pastes the words when he
// stops. Whatever takes the cursor out of the box in between loses them.
//
// All the page sees of it is the key: held down for as long as he speaks, or pressed
// once to start and once more to stop. Neither comes with another key.
const keys = new Set(['Control', 'Alt', 'Meta', 'Fn'])
const tap = 600 // a press this short starts or stops hands-free speaking
const handsFree = 3 * 60_000 // how long that is taken to last when no second press is seen
const arriving = 10_000 // after he stops, the words are still on their way

const held = new Map<string, number>()
let alone = false // the keys now down went down with nothing else
let until = 0

function down(event: KeyboardEvent) {
  if (!keys.has(event.key)) {
    // Typing, or a shortcut: not speaking.
    alone = false
    until = 0
    return
  }
  if (event.repeat) return
  alone = held.size === 0 || alone
  held.set(event.key, Date.now())
}
function up(event: KeyboardEvent) {
  const since = held.get(event.key)
  held.delete(event.key)
  if (since === undefined || !alone || held.size) return
  alone = false
  const now = Date.now()
  // A short press while nothing is going on starts hands-free speaking. Any other
  // release ends it: the second press, or the key he held down to talk.
  until = now - since < tap && now >= until ? now + handsFree : now + arriving
}
const over = () => {
  until = 0
}
const left = () => {
  held.clear()
  alone = false
  until = 0
}
if (typeof window !== 'undefined') {
  const quiet = { capture: true, passive: true }
  addEventListener('keydown', down, quiet)
  addEventListener('keyup', up, quiet)
  // The words have arrived, or he took the mouse.
  for (const name of ['input', 'paste', 'pointerdown', 'compositionstart']) addEventListener(name, over, quiet)
  // A key let go in another window never reports here.
  addEventListener('blur', left)
  document.addEventListener('visibilitychange', left)
}

/** He is probably speaking to a dictation app right now. */
export const dictating = () => held.size > 0 || Date.now() < until
