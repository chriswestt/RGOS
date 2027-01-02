import { Popover } from '@base-ui/react/popover'
import { Tabs } from '@base-ui/react/tabs'
import { Check, ChevronDown, Columns2, Cpu, Search, Star, Users, Zap } from 'lucide-react'
import { useRef, useState, type CSSProperties } from 'react'
import { names, type Model, type ModelOptions, type ModelVariant, type Snapshot } from './client'
import { ProviderLogo } from './marks'
import { setPreferences, usePreferences } from './preferences'
import { mod } from './shortcuts'
import './composer-model.css'

declare const __BRANDED__: boolean

type Providers = Snapshot['providers']
type Choice = ModelVariant & { provider: Model; key: string }
type Props = {
  allowed: Model[]
  providers: Providers
  model: Model | ''
  options?: ModelOptions
  comparing?: number
  groupAuto: boolean
  disabled: boolean
  color: string
  select: (provider: Model | '', options?: ModelOptions) => void
}

function choices(providers: Providers, provider: Model): Choice[] {
  const info = providers[provider]
  if (!info?.ready) return []
  // Older workers and providers with only a client default have no catalog.
  const list = info.models ?? [{ id: '', label: names[provider], default: true }]
  const initial = list.find((item) => item.default) ?? list[0]
  return list.map((item) => ({ ...item, default: initial === item, provider, key: provider + ':' + item.id }))
}

export function availableModel(providers: Providers, model: Model, options?: ModelOptions) {
  const list = choices(providers, model)
  if (!options) return list.length > 0
  const item = list.find((item) => item.id === options.variant)
  return !!item && (!options.fast || item.fast) && (!options.effort || item.efforts?.includes(options.effort))
}

function effortLabel(id: string) {
  return id === 'xhigh' ? 'Extra high' : id.charAt(0).toUpperCase() + id.slice(1)
}

export function ModelPicker({ allowed, providers, model, options, comparing, groupAuto, disabled, color, select }: Props) {
  const [open, setOpen] = useState(false)
  const [filter, setFilter] = useState<Model | 'favorites'>()
  const [query, setQuery] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const rows = useRef<HTMLDivElement>(null)
  const { favoriteModels } = usePreferences()
  const all = allowed.flatMap((id) => choices(providers, id))
  const connected = [...new Set(all.map((item) => item.provider))]
  const preferred = connected.find((id) => !providers[id].quotaHold) ?? connected[0]
  const active = comparing || (groupAuto && !model) ? undefined : model || preferred
  const current = all.find((item) => item.provider === active && (options ? item.id === options.variant : item.default))
  const tab = filter && (filter === 'favorites' || connected.includes(filter))
    ? filter
    : current?.provider ?? preferred ?? 'favorites'
  const term = query.trim().toLowerCase()
  const shown = all.filter((item) =>
    (tab === 'favorites' ? favoriteModels.includes(item.key) : item.provider === tab) &&
    (item.label + ' ' + item.id + ' ' + names[item.provider]).toLowerCase().includes(term),
  )
  const label = comparing ? comparing + ' models'
    : active && current ? (options ? current.label : names[active])
    : model ? 'Unavailable' : groupAuto ? 'Auto' : 'No models'
  const status = current && (providers[current.provider].quotaHold ? 'Usage limit · skipped' : current.label)
  const description = status && status !== label ? label + ' · ' + status : label
  const levels = current?.efforts ?? []
  const efforts = levels.length && !current?.defaultEffort ? ['auto', ...levels] : levels
  const effort = options?.effort ?? current?.defaultEffort
  const level = efforts.indexOf(effort ?? 'auto')
  const slider = level >= 0 && efforts.length > 1
  const canTune = current && (current.fast || slider) && shown.some((item) => item.key === current.key)

  function apply(item?: Choice, fast?: boolean, effort?: string) {
    if (disabled) return
    const customEffort = effort && effort !== 'auto' && effort !== item?.defaultEffort
    const custom = item && (!item.default || fast !== undefined || customEffort)
    select(item?.provider ?? '', custom
      ? { variant: item.id, ...(fast !== undefined && { fast }), ...(customEffort && { effort }) }
      : undefined)
  }
  function choose(item?: Choice) {
    apply(item)
    setOpen(false)
  }

  return (
    <Popover.Root
      open={open}
      onOpenChange={(next) => {
        if (next) {
          setFilter(undefined)
          setQuery('')
        }
        setOpen(next)
      }}
    >
      <Popover.Trigger
        type="button"
        aria-label="Model for this message"
        aria-description={description}
        title={'Model for this message · ' + description}
        className={'chip select-model' + (__BRANDED__ ? ' compact' : '') + (comparing || model ? ' override' : '')}
      >
        {comparing ? <Columns2 size={17} /> : current ? <ProviderLogo id={current.provider} size={17} /> : <Cpu size={16} />}
        <span className={groupAuto && !model ? 'auto-mark' : undefined}>{label}</span>
        <ChevronDown size={13} />
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="model-position" side="top" align="end" sideOffset={8} collisionPadding={10}>
          <Popover.Popup
            className="model-menu"
            aria-label="Model for this message"
            initialFocus={(type) => type === 'touch' ? true : search.current}
            style={{ '--model-color': color } as CSSProperties}
            onKeyDown={(event) => {
              if (event.nativeEvent.isComposing || event.altKey || event.shiftKey || disabled) return
              if (event.metaKey || event.ctrlKey) {
                const match = shown[Number(event.key) - 1]
                if (match) {
                  event.preventDefault()
                  event.stopPropagation()
                  choose(match)
                }
                return
              }
              const fromSearch = event.target === search.current
              if (fromSearch && event.key === 'Enter' && shown.length) {
                event.preventDefault()
                choose(shown[0])
              }
              if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return
              const buttons = Array.from(rows.current?.querySelectorAll<HTMLButtonElement>('.model-choice') ?? [])
              const at = buttons.indexOf(event.target as HTMLButtonElement)
              if (!buttons.length || (!fromSearch && at < 0)) return
              event.preventDefault()
              const next = event.key === 'ArrowDown' ? at + 1 : fromSearch ? buttons.length - 1 : at - 1
              ;(buttons[next] ?? search.current)?.focus()
            }}
          >
            <Tabs.Root value={tab} onValueChange={(value) => setFilter(value)} className="model-browser">
              <Tabs.List aria-label="Model providers" className="model-tabs" activateOnFocus>
                <Tabs.Tab value="favorites" aria-label="Favorites" title="Favorites"><Star size={17} /></Tabs.Tab>
                {connected.map((id) => (
                  <Tabs.Tab key={id} value={id} aria-label={names[id]} title={names[id]}>
                    <ProviderLogo id={id} size={18} />
                  </Tabs.Tab>
                ))}
              </Tabs.List>
              <label className="model-search">
                <Search size={15} />
                <input
                  ref={search}
                  type="search"
                  aria-label="Search models"
                  placeholder="Search models"
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  value={query}
                  onChange={(event) => setQuery(event.target.value)}
                />
              </label>
              <Tabs.Panel ref={rows} className="model-rows" value={tab} tabIndex={-1} key={tab}>
                {groupAuto && !term && (
                  <button className="model-choice" disabled={disabled} aria-label="Auto" aria-current={!model || undefined}
                    onClick={() => choose()}>
                    <Users size={15} /> Bot defaults {!model && <Check size={15} />}
                  </button>
                )}
                {shown.map((item, index) => {
                  const favorite = favoriteModels.includes(item.key)
                  const checked = current?.key === item.key
                  return (
                    <div key={item.key} className="model-row">
                      <button
                        type="button"
                        className="model-choice"
                        aria-label={item.label}
                        aria-description={providers[item.provider].quotaHold ? 'Usage limit · skipped' : names[item.provider]}
                        aria-current={checked || undefined}
                        aria-keyshortcuts={index < 9 ? 'Meta+' + (index + 1) + ' Control+' + (index + 1) : undefined}
                        disabled={disabled}
                        onClick={() => choose(item)}
                      >
                        {tab === 'favorites' && <ProviderLogo id={item.provider} size={15} />}
                        <span>{item.label}</span>
                        {index < 9 && <kbd aria-hidden="true">{mod}{index + 1}</kbd>}
                        <span className="model-check">{checked && <Check size={15} />}</span>
                      </button>
                      <button
                        type="button"
                        className="model-star"
                        aria-label={'Favorite ' + item.label}
                        aria-pressed={favorite}
                        onClick={() => setPreferences({ favoriteModels: favorite
                          ? favoriteModels.filter((key) => key !== item.key)
                          : [...favoriteModels, item.key] })}
                      >
                        <Star size={15} fill={favorite ? 'currentColor' : 'none'} />
                      </button>
                    </div>
                  )
                })}
                {!shown.length && (
                  <div className="model-empty" role="status">
                    {!allowed.length && groupAuto ? 'Choose a group member to select a model.'
                      : !all.length ? 'No connected models available.'
                      : term ? 'No matching models.'
                      : 'Star a model to see it here.'}
                  </div>
                )}
              </Tabs.Panel>
            </Tabs.Root>
            {canTune && (
              <div className="model-tuning">
                {current.fast && (
                  <button
                    type="button"
                    className="model-fast"
                    title="Fast uses more of your plan allowance."
                    aria-pressed={!!options?.fast}
                    disabled={disabled}
                    onClick={() => apply(current, !options?.fast, effort)}
                  >
                    <Zap size={14} fill="currentColor" /> Fast
                  </button>
                )}
                {slider && (
                  <>
                    <span className="model-effort">{effortLabel(efforts[level])}</span>
                    <span className="model-track" style={{ '--fraction': level / (efforts.length - 1) } as CSSProperties}>
                      {efforts.map((id) => <i key={id} />)}
                      <input
                        type="range"
                        aria-label="Reasoning effort"
                        aria-valuetext={effortLabel(efforts[level])}
                        min={0}
                        max={efforts.length - 1}
                        step={1}
                        disabled={disabled}
                        value={level}
                        onChange={(event) => apply(current, options?.fast, efforts[event.target.valueAsNumber])}
                      />
                    </span>
                  </>
                )}
                {options?.fast && <small role="status">Fast uses more of your plan allowance.</small>}
              </div>
            )}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  )
}
