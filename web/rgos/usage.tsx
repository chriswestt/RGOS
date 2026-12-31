import { useMemo, useState } from 'react'
import { type Snapshot, names } from './client'
import { ProviderLogo } from './marks'
import { Plan } from './plan-usage'
import './usage.css'

type Provider = 'claude' | 'chatgpt'
const dimensions = ['By source', 'By bot', 'By routine'] as const
type Dimension = (typeof dimensions)[number]
const palette = ['#168aff', '#ff9e00', '#10b7a6', '#9261f6', '#e86797', '#68ae40', '#8895a9']
const days = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const percent = new Intl.NumberFormat(undefined, { style: 'percent', maximumFractionDigits: 1 })
const midnight = (date: Date, offset = 0) =>
  new Date(date.getFullYear(), date.getMonth(), date.getDate() + offset).getTime()

// The providers report aggregate limits only. Never apportion a quota reading
// between messages, which can have very different token costs.
function breakdown(state: Snapshot, id: Provider, by: Dimension, today: number) {
  const week = Array.from({ length: 7 }, (_, i) => midnight(new Date(today), i - 6))
  const bots = new Map(state.bots.map((b) => [b.id, b.name]))
  const groups = new Set(state.threads.filter((t) => t.group).map((t) => t.id))
  const runs = new Map(state.runs.map((r) => [r.id, r]))
  const routines = new Map(state.routines?.map((r) => [r.id, r.title]))
  const rows = new Map<string, { name: string; daily: number[]; total: number }>()
  let total = 0
  for (const m of state.messages) {
    if (m.provider !== id || !m.botId || m.status !== 'done' || m.createdAt < week[0] || m.handoffTo) continue
    const run = runs.get(m.runId)
    if (!run || run.importedNote) continue
    const day = week.indexOf(midnight(new Date(m.createdAt)))
    if (day < 0) continue
    const routine = run.routineId
    if (by === 'By routine' && !routine) continue
    const source = routine
      ? 'Routines'
      : m.handoffFrom
        ? 'Bot'
        : groups.has(m.threadId)
          ? 'Group chats'
          : 'You'
    const [key, name] =
      by === 'By bot'
        ? [m.botId, bots.get(m.botId) ?? 'Former bot']
        : by === 'By routine'
          ? [routine!, routines.get(routine!) ?? 'Former routine']
          : [source, source]
    const row = rows.get(key) ?? { name, daily: Array(7).fill(0), total: 0 }
    row.daily[day]++
    row.total++
    total++
    rows.set(key, row)
  }
  const series = [...rows.values()].sort((a, b) => b.total - a.total)
  if (series.length > 7) {
    const rest = series.splice(6)
    series.push({
      name: 'Other',
      total: rest.reduce((n, row) => n + row.total, 0),
      daily: week.map((_, i) => rest.reduce((n, row) => n + row.daily[i], 0)),
    })
  }
  const top = week.map(() => 0)
  const areas = series.map(({ name, total: count, daily }, index) => {
    const base = [...top]
    daily.forEach((n, i) => {
      top[i] += (100 * n) / total
    })
    const color = palette[index]
    return { name, color, count, daily, base, top: [...top] }
  })
  const max = Math.max(20, Math.ceil(Math.max(...top) / 20) * 20)
  return { week, total, areas, max }
}

function Chart({ state, id }: { state: Snapshot; id: Provider }) {
  const [by, select] = useState<Dimension>('By source')
  const today = midnight(new Date())
  const { week, total, areas, max } = useMemo(() => breakdown(state, id, by, today), [state, id, by, today])
  const points = (values: number[]) => values.map((y, i) => [i * 60, 120 - (y / max) * 120].join(','))
  const label = (by === 'By routine' ? 'routine ' : '') + (total === 1 ? 'reply' : 'replies')
  return (
    <div className="usage">
      <div role="group" aria-label={names[id] + ' breakdown'} className="usage-options">
        {dimensions.map((d) => (
          <button key={d} aria-pressed={d === by} onClick={() => select(d)}>
            {d}
          </button>
        ))}
      </div>
      <p aria-live="polite">
        {total
          ? 'Share of ' + total.toLocaleString() + ' RGOS ' + label
          : 'No RGOS ' + label}{' '}
        · Last 7 days
      </p>
      {total > 0 && (
        <>
          <div className="usage-bar" aria-hidden="true">
            {areas.map((r, i) => (
              <span key={i} style={{ flex: r.count, background: r.color }} />
            ))}
          </div>
          <div className="usage-legend">
            {areas.map((r, i) => (
              <div key={i} title={r.name + ' · ' + r.count}>
                <i style={{ background: r.color }} />
                <span>{r.name}</span>
                <b>{r.count / total < 0.001 ? '<0.1%' : percent.format(r.count / total)}</b>
              </div>
            ))}
          </div>
          <div
            className="usage-graph"
            role="img"
            aria-label={
              names[id] +
              ' daily share. ' +
              week
                .map(
                  (d, i) =>
                    days[new Date(d).getDay()] +
                    ' ' +
                    areas.map((a) => a.name + ' ' + percent.format(a.daily[i] / total)).join(', '),
                )
                .join('. ')
            }
          >
            <div className="usage-axis">
              {[max, max * 0.75, max * 0.5, max * 0.25, 0].map((n) => (
                <span key={n}>{n}%</span>
              ))}
            </div>
            <svg viewBox="0 0 360 120" preserveAspectRatio="none" aria-hidden="true">
              {[0, 30, 60, 90, 120].map((y) => (
                <line key={y} x2="360" y1={y} y2={y} stroke="var(--line)" vectorEffect="non-scaling-stroke" />
              ))}
              {areas.map((r, i) => (
                <g key={i}>
                  <polygon
                    points={[...points(r.top), ...points(r.base).reverse()].join(' ')}
                    fill={r.color}
                    opacity=".26"
                  />
                  <polyline
                    points={points(r.top).join(' ')}
                    stroke={r.color}
                    fill="none"
                    strokeWidth="1.5"
                    vectorEffect="non-scaling-stroke"
                  />
                </g>
              ))}
            </svg>
            <div className="usage-days">
              {week.map((d) => (
                <span key={d}>{days[new Date(d).getDay()]}</span>
              ))}
            </div>
          </div>
        </>
      )}
    </div>
  )
}

export function Usage({ state, connect }: { state: Snapshot; connect: (id: Provider) => void }) {
  return (
    <div className="pu-section usage-plans">
      {(['claude', 'chatgpt'] as const).map((id) => {
        const connected = state.providers[id]?.ready || state.providers[id]?.quotaHold
        return (
          <div key={id} className="rp-card">
            {state.planUsage && connected ? (
              <Plan state={state} id={id} connect={() => connect(id)} />
            ) : (
              <button className="rp-row" onClick={() => connect(id)}>
                <ProviderLogo id={id} size={19} />
                <span className="rp-grow">{names[id]} usage</span>
                {connected ? 'Manage' : 'Connect'}
              </button>
            )}
            <Chart state={state} id={id} />
          </div>
        )
      })}
    </div>
  )
}
