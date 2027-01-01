import { useEffect, useState } from 'react'
import { Menu } from '@base-ui/react/menu'
import { Popover } from '@base-ui/react/popover'
import { ChevronRight, RotateCcw } from 'lucide-react'
import { request, type Snapshot } from '../client'
import { ProviderLogo } from '../marks'
import { usePlanReading, type PlanWindow } from '../plan-reading'
import './sidebar-usage.css'

const providers = ['claude', 'chatgpt'] as const
type Provider = (typeof providers)[number]
type Location = 'sidebar' | 'menu' | 'settings'
type Props = { state: Snapshot; location: Location; rail?: boolean; openUsage: () => void }
type Identity = { email?: string; plan?: string }
const percent = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
const name = { claude: 'Claude Code', chatgpt: 'Codex' }

function label(row: PlanWindow) {
  return row.windowMinutes === 300 || row.label === '5 hours' ? 'Session (5h)' : row.label
}
function order(row: PlanWindow) {
  return ['Session (5h)', 'Weekly', 'Weekly · Fable'].indexOf(label(row))
}

function relativeReset(at: number, now: number) {
  const minutes = Math.max(1, Math.ceil((at - now) / 60000))
  const hours = Math.floor(minutes / 60)
  const days = Math.floor(hours / 24)
  if (days) return days + 'd' + (hours % 24 ? ' ' + hours % 24 + 'h' : '')
  if (hours) return hours + 'h' + (minutes % 60 ? ' ' + minutes % 60 + 'm' : '')
  return minutes + 'm'
}

function Ring({ id, windows }: { id: Provider; windows: PlanWindow[] }) {
  // Model-specific limits such as Fable belong in the popup only.
  const rings = [windows.find((w) => order(w) === 0), windows.find((w) => order(w) === 1)]
  if (!rings.some(Boolean)) rings.pop()
  return (
    <span className="usage-ring" aria-hidden="true">
      <svg viewBox="0 0 36 36" width="36" height="36" fill="none" strokeWidth="2.2">
        <g transform="rotate(-90 18 18)">
          {rings.map((row, i) => {
            if (!row && rings.length > 1) return null
            const r = i ? 14.6 : 10.5
            const ratio = (row?.usedPercent ?? 0) / 100
            const length = 2 * Math.PI * r
            return (
              <g key={row?.label ?? 'empty'}>
                <circle className="quota-track" cx={18} cy={18} r={r} />
                {ratio > 0 && <circle className="quota-fill" cx={18} cy={18} r={r} strokeLinecap="round"
                  strokeDasharray={ratio * length + ' ' + length} />}
              </g>
            )
          })}
        </g>
      </svg>
      <ProviderLogo id={id} size={14} />
    </span>
  )
}

// Read account details only for an open popup. Never persist them on the device.
function Account({ id, csrf }: { id: Provider; csrf: string }) {
  const [account, set] = useState<Identity>()
  useEffect(() => {
    const controller = new AbortController()
    void request<Identity>('/api/subscriptions/identity', { provider: id }, csrf, controller.signal)
      .then((value) => { if (!controller.signal.aborted) set(value) })
      .catch(() => {})
    return () => controller.abort()
  }, [id, csrf])
  if (!account?.email && !account?.plan) return null
  return (
    <div className="quota-account">
      {account.email && <bdi>{account.email}</bdi>}
      {account.plan && <span>{account.plan}</span>}
    </div>
  )
}

function Meter({ state, location, rail, openUsage, id }: Props & { id: Provider }) {
  const [open, setOpen] = useState(false)
  const { windows = [], busy, now } = usePlanReading(state, id)
  const rows = windows.slice().sort((a, b) => (order(a) < 0 ? 3 : order(a)) - (order(b) < 0 ? 3 : order(b)))
  const description = rows.map((w) => label(w) + ' ' + percent.format(w.usedPercent) + '% used').join(', ')
  const trigger = {
    'data-provider': id,
    'aria-label': name[id] + ' usage' + (description ? ', ' + description : ''),
    className: 'quota-trigger',
    children: <Ring id={id} windows={rows} />,
  }
  const details = (
    <>
      <div className="quota-heading"><ProviderLogo id={id} size={17} />{name[id]}</div>
      <div className="quota-body">
        {state.planIdentity && <Account key={state.profileRevisions?.[id]} id={id} csrf={state.csrf} />}
        {rows.length ? rows.map((row) => (
          <div key={row.label} className="quota-line">
            <span>{label(row)}</span>
            <span className="quota-bar" aria-hidden="true"><i style={{ width: row.usedPercent + '%' }} /></span>
            <strong>{percent.format(row.usedPercent)}%</strong>
            {row.resetsAt && (
              <time dateTime={new Date(row.resetsAt).toISOString()} aria-label={'Resets ' + new Date(row.resetsAt).toLocaleString()}>
                <RotateCcw size={10} aria-hidden="true" />{relativeReset(row.resetsAt, now)}
              </time>
            )}
          </div>
        )) : <span>{busy ? 'Checking usage…' : 'Usage unavailable'}</span>}
      </div>
    </>
  )
  const footer = <>View usage in Settings <ChevronRight size={13} /></>
  if (location === 'menu') return (
    <Menu.SubmenuRoot>
      <Menu.SubmenuTrigger {...trigger} />
      <Menu.Portal>
        <Menu.Positioner className="menu-pos quota-pos" side="top" align="start" sideOffset={6} collisionPadding={8}>
          <Menu.Popup className="usage-popover" aria-label={name[id] + ' usage'}>
            {details}
            <Menu.Item className="quota-link" onClick={openUsage}>{footer}</Menu.Item>
          </Menu.Popup>
        </Menu.Positioner>
      </Menu.Portal>
    </Menu.SubmenuRoot>
  )
  return (
    <Popover.Root open={open} onOpenChange={setOpen} modal={false}>
      <Popover.Trigger {...trigger} openOnHover delay={110} closeDelay={110} />
      <Popover.Portal>
        <Popover.Positioner
          className="quota-pos"
          side={rail ? 'right' : 'top'}
          align={rail ? 'end' : 'start'}
          sideOffset={rail ? 12 : 5}
          collisionPadding={8}
        >
          <Popover.Popup className="usage-popover" aria-label={name[id] + ' usage'}>
            {details}
            <button className="quota-link" type="button" onClick={() => { setOpen(false); openUsage() }}>{footer}</button>
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}

export function SidebarUsage(props: Props) {
  const { state, location } = props
  const ready = providers.filter((id) => state.providers[id]?.ready || state.providers[id]?.quotaHold)
  if (!state.planUsage || !ready.length) return null
  return (
    <div className={location === 'sidebar' ? 'sidebar-usage' : 'profile-usage'}>
      {ready.map((id) => <Meter key={id} {...props} id={id} />)}
    </div>
  )
}
