import { Panel } from './panels'

const apple = /Mac|iPhone|iPad/.test(navigator.platform)
export const mod = apple ? '⌘' : 'Ctrl'
const alt = apple ? '⌥' : 'Alt'
const bindings = [
  [
    'Conversations',
    [
      ['Jump to', mod, 'K'],
      ['Find in chat', mod, 'F'],
      ['Search all chats', mod, 'Shift', 'F'],
      ['Previous or next chat', alt, '↑ / ↓'],
      ['Back or forward', mod, '[ / ]'],
      ['Visible chat', mod, '1–9'],
      ['Mark as unread', mod, 'Shift', 'U'],
    ],
  ],
  [
    'Workspace',
    [
      ['New bot', mod, 'N'],
      ['New group chat', mod, 'Shift', 'N'],
      ['Toggle sidebar', mod, 'B'],
      ['Toggle details', mod, alt, 'B'],
      ...(apple ? [['Toggle details', '⌘', 'Shift', 'I']] : []),
      ['Connect apps', mod, 'Shift', 'M'],
      ['Settings', mod, ','],
      ['Keyboard shortcuts', mod, '/'],
    ],
  ],
  [
    'Messages',
    [
      ['Focus message box', mod, 'L'],
      ['Send message', mod, 'Enter'],
      ['Skills', mod, 'Shift', 'K'],
      ['New line', 'Shift', 'Enter'],
    ],
  ],
] as const
export function Shortcuts({ close }: { close: () => void }) {
  return (
    <Panel title="Keyboard shortcuts" close={close}>
      <div className="rg-keys">
        {bindings.map(([section, rows]) => (
          <section key={section}>
            <h3>{section}</h3>
            {rows.map(([name, ...keys]) => (
              <div key={keys.join()}>
                <span>{name}</span>
                <span>
                  {keys.map((key) => (
                    <kbd key={key}>{key}</kbd>
                  ))}
                </span>
              </div>
            ))}
          </section>
        ))}
        <p>
          Some shortcuts are reserved by your browser or operating system. You can also use the menus in chat.
        </p>
      </div>
    </Panel>
  )
}

export function binding(e: KeyboardEvent) {
  if (e.defaultPrevented || e.isComposing || e.getModifierState('AltGraph')) return
  const key = e.key.toLowerCase()
  const command = e.metaKey || e.ctrlKey
  if (!command) {
    if (e.altKey && !e.shiftKey && (key === 'arrowup' || key === 'arrowdown'))
      return key === 'arrowup' ? 'previous' : 'next'
    return
  }
  if (e.altKey) {
    if (!e.shiftKey && (e.code === 'KeyB' || key === 'b')) return 'details'
    if (!e.shiftKey && e.ctrlKey && key === 'u') return 'unread'
    return
  }
  if (key === '/' || key === '?' || e.code === 'Slash') return 'shortcuts'
  if (e.shiftKey) {
    if (key === 'i' && e.metaKey) return 'details'
    return ({ f: 'search', m: 'apps', n: 'group', u: 'unread' } as const)[key as 'f' | 'm' | 'n' | 'u']
  }
  if (/^[1-9]$/.test(key)) return Number(key)
  const map = {
    k: 'search',
    n: 'create',
    ',': 'settings',
    f: 'find',
    b: 'sidebar',
    l: 'focus',
    '[': 'back',
    ']': 'forward',
  } as const
  if (Object.hasOwn(map, key)) return map[key as keyof typeof map]
}
