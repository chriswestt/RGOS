import { useEffect, useMemo, useState, type ReactNode } from 'react'
import { Menu } from '@base-ui/react/menu'
import {
  Check,
  ChevronRight,
  CircleQuestionMark,
  Gauge,
  Info,
  ListFilter,
  Plus,
  Search,
} from 'lucide-react'
import { request, type Model, type Snapshot } from '../client'
import { AppTile } from '../app-icons'
import { ProviderLogo } from '../marks'
import type { RosterFilter, useRosterFilter } from '../roster'
import { mod } from '../shortcuts'
import { AppsIcon, DotsIcon, GearIcon, KeyboardIcon, LeaveIcon, PanelIcon, SparkIcon } from './menu-icons'
import { OwnerFace, shortName } from './owner-face'
import { UpdateIcon, UpdateItem } from './update-icon'

// The same button sits above the open sidebar and in the column of the narrow
// one. The keyboard follows it from one place to the other.
function ToggleSidebar({ rail, resize }: { rail: boolean; resize: () => void }) {
  return (
    <button
      className="sb-toggle"
      aria-label="Toggle compact sidebar"
      aria-pressed={rail}
      data-keys={mod + ' B'}
      onClick={() => {
        resize()
        requestAnimationFrame(() => document.querySelector<HTMLElement>('.sb-toggle')?.focus({ preventScroll: true }))
      }}
    >
      <PanelIcon />
    </button>
  )
}
function Sheet({
  side,
  align,
  className = '',
  offset = 8,
  shift = 0,
  edge = 8,
  children,
}: {
  side: 'top' | 'bottom' | 'right'
  align: 'start' | 'end'
  className?: string
  offset?: number
  shift?: number
  edge?: number
  children: ReactNode
}) {
  return (
    <Menu.Portal>
      <Menu.Positioner
        side={side}
        align={align}
        sideOffset={offset}
        alignOffset={shift}
        collisionPadding={edge}
        // A submenu slides along its row to fit, instead of jumping above it.
        collisionAvoidance={side === 'right' ? { side: 'flip', align: 'shift', fallbackAxisSide: 'none' } : undefined}
        className="menu-pos"
      >
        <Menu.Popup className={'menu sb-menu ' + className}>{children}</Menu.Popup>
      </Menu.Positioner>
    </Menu.Portal>
  )
}

const filters: [RosterFilter, string][] = [
  ['all', 'All bots'],
  ['unread', 'Unreads'],
  ['attention', 'Needs attention'],
]
export function SidebarTop({
  phone,
  rail,
  search,
  newBot,
  resize,
  filter,
}: {
  phone: boolean
  rail: boolean
  search: () => void
  newBot: () => void
  resize: () => void
  filter: ReturnType<typeof useRosterFilter>
}) {
  // The narrow sidebar keeps these at the bottom, above the owner.
  if (rail) return <div className="rail-top sb-top" />
  return (
    <div className="rail-top sb-top">
      {!phone && (
        <img className="sb-mark" src="/icon-192.png" alt="RGOS" />
      )}
      {!phone && <ToggleSidebar rail={rail} resize={resize} />}
      <button className="sb-round sb-search" aria-label="Search" onClick={search}>
        <Search />
      </button>
      {phone && <UpdateIcon />}
      {phone && (
        <Menu.Root modal={false}>
          <Menu.Trigger
            className="sb-round"
            aria-label="Filter bots"
            aria-description={filters.find(([id]) => id === filter.value)?.[1]}
            data-active={filter.value !== 'all' || undefined}
          >
            <ListFilter />
          </Menu.Trigger>
          <Sheet side="bottom" align="end" className="sb-filter" offset={-44} shift={-22}>
            <Menu.RadioGroup value={filter.value} onValueChange={(value: RosterFilter) => filter.choose(value)}>
              {filters.map(([id, label]) => (
                <Menu.RadioItem key={id} value={id} closeOnClick>
                  <span className="sb-check">
                    <Menu.RadioItemIndicator>
                      <Check />
                    </Menu.RadioItemIndicator>
                  </span>
                  <span>
                    {label}
                    {id !== 'all' && !filter.counts[id] && <small>No bots</small>}
                  </span>
                </Menu.RadioItem>
              ))}
            </Menu.RadioGroup>
          </Sheet>
        </Menu.Root>
      )}
      <button className="sb-round sb-new" aria-label="New bot" onClick={newBot}>
        <Plus />
      </button>
    </div>
  )
}

// Read the saved plan reading only once the menu is on screen.
function UsageItem({ state, open }: { state: Snapshot; open: () => void }) {
  const [peak, setPeak] = useState<number>()
  const { csrf, providers } = state
  const ready = state.planUsage
    ? (Object.keys(providers) as Model[]).filter((id) => providers[id]?.ready).join()
    : ''
  useEffect(() => {
    if (!ready) return
    let active = true
    void Promise.allSettled(
      ready
        .split(',')
        .map((provider) =>
          request<{ windows: { usedPercent: number }[] }>(
            '/api/subscriptions/usage',
            { provider, refresh: false },
            csrf,
          ),
        ),
    ).then((results) => {
      const used = results.flatMap((r) => (r.status === 'fulfilled' ? r.value.windows.map((w) => w.usedPercent) : []))
      if (active && used.length) setPeak(Math.max(...used))
    })
    return () => {
      active = false
    }
  }, [csrf, ready])
  return (
    <Menu.Item onClick={open}>
      <Gauge /> Usage
      {peak !== undefined && <span className="trailing">{Math.round(peak)}% used</span>}
    </Menu.Item>
  )
}

// The apps the owner connected, for the phone's pill. This device remembers the
// last answer, so the pill opens as it was, and a failed look changes nothing.
const remembered = 'rgos-app-tiles'
const rest = 5 * 60_000
const isSlug = (slug: unknown): slug is string => typeof slug === 'string' && /^[a-z0-9_-]{1,64}$/.test(slug)
function lastTiles(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(remembered) ?? '[]')
    return Array.isArray(saved) ? saved.filter(isSlug).slice(0, 3) : []
  } catch {
    return []
  }
}
function useAppTiles(on: boolean, csrf: string) {
  const [tiles, show] = useState(() => (on ? lastTiles() : []))
  const look = useMemo(() => {
    let due = 0
    async function check() {
      if (!on || document.hidden || Date.now() < due) return
      due = Date.now() + rest
      try {
        const path = '/api/integrations'
        const setup = await request<{ configured: boolean; csrf?: string }>(path)
        const list = setup.configured
          ? (await request<{ items: { slug: string; status: string }[] }>(path, { action: 'list', search: '', connected: true }, setup.csrf ?? csrf)).items
          : []
        const next = list.filter((app) => app.status === 'connected' && isSlug(app.slug)).slice(0, 3).map((app) => app.slug)
        show((now) => (now.join() === next.join() ? now : next))
        localStorage.setItem(remembered, JSON.stringify(next))
      } catch {
        // Offline, signed out or no room to remember: keep what is shown.
      }
    }
    return { check: () => void check(), stale: () => (due = 0) }
  }, [on, csrf])
  useEffect(() => {
    look.check()
    document.addEventListener('visibilitychange', look.check)
    return () => document.removeEventListener('visibilitychange', look.check)
  }, [look])
  return [tiles, look] as const
}

export function SidebarFoot({
  state,
  phone,
  rail,
  ready,
  connect,
  search,
  newBot,
  settings,
  usage,
  signOut,
  news,
  help,
  shortcuts,
  about,
  resize,
}: {
  state: Snapshot
  phone: boolean
  rail: boolean
  ready: Model[]
  connect: () => void
  search: () => void
  newBot: () => void
  settings: () => void
  usage: () => void
  signOut?: () => void
  news: () => void
  help: () => void
  shortcuts: () => void
  about: () => void
  resize: () => void
}) {
  const name = state.owner?.name.trim() || 'You'
  const [tiles, look] = useAppTiles(phone, state.csrf)
  const apps = (
    <button className="sb-round sb-apps-icon" aria-label="Connect apps" onClick={connect}>
      <AppsIcon />
    </button>
  )
  if (phone)
    return (
      <div className="sb-foot">
        <button className="sb-profile" aria-label={name + ', settings'} onClick={settings}>
          <OwnerFace owner={state.owner} size={32} />
          <span>{name}</span>
        </button>
        <button
          className="sb-apps"
          aria-label="Connect apps"
          onClick={() => {
            look.stale()
            connect()
          }}
          // The keyboard comes back here when Connect apps closes.
          onFocus={look.check}
        >
          {tiles.slice(0, 3).map((slug) => (
            <i key={slug}>
              <AppTile slug={slug} />
            </i>
          ))}
          {ready.slice(0, Math.max(0, 3 - tiles.length)).map((id) => (
            <i key={id} className="provider-tile">
              <ProviderLogo id={id} size={12} />
            </i>
          ))}
          <i>
            <Plus />
          </i>
        </button>
      </div>
    )
  return (
    <div className="sb-foot">
      {rail && (
        <>
          <UpdateIcon />
          <ToggleSidebar rail={rail} resize={resize} />
          <button className="sb-round sb-new" aria-label="New bot" onClick={newBot}>
            <Plus />
          </button>
          <button className="sb-round" aria-label="Search" onClick={search}>
            <Search />
          </button>
          {apps}
        </>
      )}
      <Menu.Root modal={false}>
        <Menu.Trigger
          className="sb-profile"
          aria-label={shortName(name) + ', profile menu'}
          data-tip={name}
          data-tip-detail={state.remote ? 'Signed in' : 'Local access'}
        >
          <OwnerFace owner={state.owner} size={36} />
          <span>{shortName(name)}</span>
        </Menu.Trigger>
        <Sheet side="top" align="start" className="sb-owner" offset={2} shift={-4}>
          <UpdateItem />
          <UsageItem state={state} open={usage} />
          <Menu.Separator />
          <Menu.Item onClick={settings}>
            <GearIcon /> Settings
          </Menu.Item>
          <Menu.SubmenuRoot>
            <Menu.SubmenuTrigger>
              <DotsIcon /> More
              <ChevronRight className="trailing" />
            </Menu.SubmenuTrigger>
            <Sheet side="right" align="start" className="sb-more" offset={8} shift={-6} edge={10}>
              <Menu.Item onClick={news}>
                <SparkIcon /> Changelog
              </Menu.Item>
              <Menu.Separator />
              <Menu.Item onClick={help}>
                <CircleQuestionMark /> Help center
              </Menu.Item>
              <Menu.Item onClick={shortcuts}>
                <KeyboardIcon /> Keyboard shortcuts
              </Menu.Item>
              <Menu.Item onClick={about}>
                <Info /> About
              </Menu.Item>
            </Sheet>
          </Menu.SubmenuRoot>
          {signOut && (
            <>
              <Menu.Separator />
              <Menu.Item onClick={signOut}>
                <LeaveIcon /> Sign out
              </Menu.Item>
            </>
          )}
        </Sheet>
      </Menu.Root>
      {!rail && (
        <>
          <UpdateIcon />
          {apps}
        </>
      )}
    </div>
  )
}
