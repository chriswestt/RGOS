import { useState } from 'react'
import { ArrowBigUp, Delete } from 'lucide-react'
import './live-keys.css'

const letters = ['qwertyuiop', 'asdfghjkl@', 'zxcvbnm']
const digits = ['1234567890', '-/:;()$&@"', "_.,?!'="]
const symbols = ['[]{}#%^*+=', '\\|~<>`@&_;', ".,?!'/-"]

// Only layout and local modifiers live here. A tap forwards one keysym,
// without buffering an input value or synthesizing held remote modifiers.
export default function LiveKeys({ send }: { send: (keysym: number) => void }) {
  const [layout, choose] = useState<'abc' | '123' | 'symbols'>('abc')
  const [shift, setShift] = useState(false)
  const [caps, setCaps] = useState(false)
  const abc = layout === 'abc'
  const upper = shift !== caps
  const rows = abc ? letters : layout === '123' ? digits : symbols
  function printable(row: string) {
    return Array.from(abc && upper ? row.toUpperCase() : row, (key) => (
      <button
        type="button"
        key={key.toLowerCase()}
        aria-label={key}
        onClick={() => {
          send(key.charCodeAt(0))
          if (shift) setShift(false)
        }}
      >
        {key}
      </button>
    ))
  }
  return (
    <div className="ld-keys" role="group" aria-label="Remote keyboard" dir="ltr">
      <div>{printable(rows[0])}</div>
      <div>{printable(rows[1])}</div>
      <div>
        {abc ? (
          <button
            type="button"
            className="ld-mod"
            aria-label="Shift"
            aria-pressed={shift}
            onClick={() => setShift(!shift)}
          >
            <ArrowBigUp size={19} fill={upper ? 'currentColor' : 'none'} />
          </button>
        ) : (
          <button
            type="button"
            className="ld-mod"
            aria-label={layout === '123' ? 'More symbols' : '123'}
            onClick={() => choose(layout === '123' ? 'symbols' : '123')}
          >
            {layout === '123' ? '#+=' : '123'}
          </button>
        )}
        {printable(rows[2])}
        <button type="button" className="ld-mod" aria-label="Backspace" onClick={() => send(0xff08)}>
          <Delete size={18} />
        </button>
      </div>
      <div>
        <button
          type="button"
          onClick={() => {
            choose(abc ? '123' : 'abc')
            setShift(false)
          }}
        >
          {abc ? '123' : 'ABC'}
        </button>
        {abc && (
          <button
            type="button"
            aria-label="Caps Lock"
            aria-pressed={caps}
            onClick={() => {
              setCaps(!caps)
              setShift(false)
            }}
          >
            Caps
          </button>
        )}
        <button type="button" onClick={() => send(0xff09)}>
          Tab
        </button>
        <button type="button" className="ld-space" onClick={() => send(32)}>
          Space
        </button>
        <button type="button" className="ld-enter" onClick={() => send(0xff0d)}>
          Enter
        </button>
      </div>
    </div>
  )
}
