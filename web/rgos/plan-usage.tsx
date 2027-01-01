import { usePlanReading, type PlanWindow as Window } from './plan-reading'
import { ArrowUpRight, RefreshCw } from 'lucide-react'
import { type Model, type Snapshot, names } from './client'
import { ProviderLogo } from './marks'
import './plan-usage.css'

type Props = { state: Snapshot; connect: (id?: Model) => void }
const order: Model[] = ['claude', 'chatgpt', 'gemini', 'grok']
const links = {
  claude: 'https://claude.ai/settings/usage',
  chatgpt: 'https://chatgpt.com/codex/settings/usage',
  gemini: 'https://antigravity.google/docs/cli/commands/usage/',
  grok: 'https://grok.com/dashboard/usage',
}
const time = new Intl.DateTimeFormat(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' })
const precise = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' })
const percent = new Intl.NumberFormat(undefined, { maximumFractionDigits: 1 })
function title(id: Model, row: Window) {
  if (row.windowMinutes === 300) return id === 'claude' ? 'Current session · 5 hr' : '5-hour limit'
  if (row.label === 'Weekly') return id === 'claude' ? 'Weekly · All models' : 'Weekly limit'
  if (row.label === 'Monthly') return 'Monthly limit'
  return row.label
}
function reset(row: Window, now: number) {
  if (!row.resetsAt) return ''
  const min = Math.ceil((row.resetsAt - now) / 60000)
  if (min <= 0) return 'Checking reset…'
  if (row.windowMinutes === 300 || (min <= 300 && row.windowMinutes !== 10080)) {
    const hours = Math.floor(min / 60),
      minutes = min % 60
    return 'Resets in ' + [hours && hours + ' hr', minutes && minutes + ' min'].filter(Boolean).join(' ')
  }
  return 'Resets ' + (row.label === 'Monthly' || min > 10080 ? precise : time).format(row.resetsAt)
}
function Meter({ id, row, now }: { id: Model; row: Window; now: number }) {
  const label = title(id, row)
  const value = row.usedPercent
  const number =
    value > 0 && value < 0.1 ? '<0.1' : value < 100 && value > 99.9 ? '>99.9' : percent.format(value)
  return (
    <div className="pu-meter">
      <div className="pu-line">
        <span>{label}</span>
        <span className="pu-number">{number}% used</span>
      </div>
      <div
        className="pu-track"
        role="progressbar"
        aria-label={names[id] + ' ' + label}
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={value}
        aria-valuetext={number + '% used'}
      >
        <span style={{ width: value + '%' }} />
      </div>
      {row.resetsAt && (
        <time title={precise.format(row.resetsAt)} dateTime={new Date(row.resetsAt).toISOString()}>
          {reset(row, now)}
        </time>
      )}
    </div>
  )
}

function Plan({ id, state, connect }: Props & { id: Model }) {
  const { data, busy, now, refresh, offline, windows } = usePlanReading(state, id)
  const held = !!state.providers[id]?.quotaHold
  const name = names[id]
  const usageLink = id === 'gemini' ? 'Gemini usage help' : 'View ' + name + ' usage'
  return (
    <section className="pu-plan" aria-label={name + ' usage'}>
      <div className="pu-top">
        <ProviderLogo id={id} size={19} />
        <h3 tabIndex={-1}>{name} usage</h3>
        <a
          href={links[id]}
          target="_blank"
          rel="noopener noreferrer"
          aria-label={usageLink}
          title={usageLink}
        >
          <ArrowUpRight size={16} />
        </a>
        <button
          type="button"
          disabled={busy}
          aria-label={'Refresh ' + name + ' usage'}
          title={data?.checkedAt ? 'Checked ' + precise.format(data.checkedAt) : 'Refresh usage'}
          onClick={refresh}
        >
          <RefreshCw size={15} className={busy ? 'pu-spin' : ''} />
        </button>
      </div>
      <div aria-live="polite" aria-busy={busy}>
        {windows?.length ? (
          windows.map((row, i) => <Meter key={row.label + i} row={row} id={id} now={now} />)
        ) : (
          <div className="pu-empty">
            {busy
              ? 'Checking usage…'
              : offline
                ? 'Couldn’t check usage. Try again.'
                : name + ' didn’t report a usage limit.'}
          </div>
        )}
      </div>
      {held && (
        <button className="pu-hold" type="button" onClick={() => connect(id)}>
          Usage hold · Manage
        </button>
      )}
    </section>
  )
}
export function PlanUsage({ state, connect }: Props) {
  const active = order.filter((id) => state.providers[id]?.ready || state.providers[id]?.quotaHold)
  if (!active.length) return null
  return (
    <div className="rp-section pu-section">
      <div className="rp-card">
        {active.map((id) => (
          <Plan key={id} id={id} state={state} connect={connect} />
        ))}
      </div>
    </div>
  )
}
