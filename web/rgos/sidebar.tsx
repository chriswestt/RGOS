import { useRef, useState } from 'react'
import { CloudDownload, Grid2x2Plus } from 'lucide-react'
import { usePreferences } from './preferences'
import './sidebar.css'

export function SidebarFooter({
  settings,
  connect,
  install,
}: {
  settings: () => void
  connect: () => void
  install: () => void
}) {
  const name = usePreferences().displayName.trim() || defaultName
  return (
    <div className="account-footer">
      <button
        className="account-person"
        aria-label="Settings"
        title={name + ' · Settings'}
        onClick={settings}
      >
        <span aria-hidden="true">{Array.from(name)[0].toUpperCase()}</span>
        <bdi>{name}</bdi>
      </button>
      <button className="account-tools" aria-label="Connect apps" title="Connect apps" onClick={connect}>
        <Grid2x2Plus size={18} />
      </button>
      <button
        className="account-download"
        aria-label="Install and update RGOS"
        title="Install and update RGOS"
        onClick={install}
      >
        <CloudDownload size={19} />
      </button>
    </div>
  )
}
export const defaultName: string = import.meta.env.VITE_RGOS_DISPLAY_NAME?.trim() || 'Account'

const minimum = 228
const maximum = 440
export function SidebarEdge({
  expanded,
  compact,
  width,
  resize,
  change,
}: {
  expanded: boolean
  compact: boolean
  width: number
  resize: (width: number) => void
  change: (expanded: boolean) => void
}) {
  const start = useRef<{ pointer: number; x: number; width: number } | null>(null)
  const [dragging, drag] = useState(false)
  const limit = () => Math.min(maximum, window.innerWidth - 400)
  function move(value: number) {
    if (value < minimum - 56) change(false)
    else {
      resize(Math.max(minimum, Math.min(value, limit())))
      change(true)
    }
  }
  return (
    <div
      className="sidebar-edge"
      role="separator"
      tabIndex={0}
      aria-label="Resize sidebar"
      aria-orientation="vertical"
      aria-valuemin={0}
      aria-valuemax={maximum}
      aria-valuenow={expanded ? (compact ? maximum : Math.round(Math.min(width, limit()))) : 0}
      aria-valuetext={expanded ? 'Expanded' : 'Collapsed'}
      data-dragging={dragging || undefined}
      onPointerDown={(e) => {
        if (!e.isPrimary || e.button !== 0) return
        e.preventDefault()
        const el = e.currentTarget
        start.current = { pointer: e.pointerId, x: e.clientX, width: el.parentElement!.offsetWidth }
        el.setPointerCapture(e.pointerId)
        drag(true)
      }}
      onPointerMove={(e) => {
        const begin = start.current
        if (begin?.pointer !== e.pointerId || compact) return
        move(begin.width + e.clientX - begin.x)
      }}
      onPointerUp={(e) => {
        const begin = start.current
        if (begin?.pointer !== e.pointerId) return
        const dx = e.clientX - begin.x
        start.current = null
        drag(false)
        if (compact) {
          if (Math.abs(dx) > 44) change(dx > 0)
        } else if (Math.abs(dx) > 3) move(begin.width + dx)
      }}
      onLostPointerCapture={() => {
        start.current = null
        drag(false)
      }}
      onDoubleClick={() => change(!expanded)}
      onKeyDown={(e) => {
        const open = e.key === 'ArrowRight' || e.key === 'End'
        if (!open && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'Enter') return
        e.preventDefault()
        if (e.key === 'Enter') change(!expanded)
        else if (compact || !expanded || e.key === 'Home') change(open)
        else if (e.key === 'End') move(limit())
        else {
          const width = e.currentTarget.parentElement!.offsetWidth
          if (!open && width <= minimum) change(false)
          else move(width + (open ? 24 : -24))
        }
      }}
    />
  )
}
