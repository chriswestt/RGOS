import { useId, useLayoutEffect, useRef, useState, type ComponentProps, type RefObject } from 'react'
import { Check, Users } from 'lucide-react'
import { groupRoute } from '../../rgos/server/group-routing.mjs'
import type { Bot } from './client'
import { Avatar } from './marks'
import './mention-field.css'

type Query = { start: number; end: number; value: string; filter: string }
type Choice = { id: string; name: string; bot?: Bot }
type Props = Omit<ComponentProps<'textarea'>, 'value' | 'ref'> & {
  ref: RefObject<HTMLTextAreaElement | null>
  value: string
  bots: Bot[]
  members?: Bot[]
  recipient?: Bot
  write: (text: string) => void
}

// As in group routing, @ must begin a word. Only read up to the caret,
// including spaces inside names. Bot names have a 64-character limit.
function queryAt(field: HTMLTextAreaElement): Query | undefined {
  const { value, selectionStart: end, selectionEnd } = field
  if (!end || end !== selectionEnd) return
  const start = value.lastIndexOf('@', end - 1)
  if (start < 0 || (start && !/\s/.test(value[start - 1])) || end - start > 65) return
  const filter = value.slice(start + 1, end).normalize().toLowerCase()
  if (!/^\s|[\r\n]/.test(filter)) return { start, end, value, filter }
}

function matches(bots: Bot[], filter: string) {
  const rank = (name: string) => name === filter ? 0 : name.startsWith(filter) ? 1 : 2
  return bots
    .map((bot) => ({ id: bot.id, name: bot.name, bot, key: bot.name.normalize().toLowerCase() }))
    .filter((item) => item.key.includes(filter))
    .sort((a, b) => rank(a.key) - rank(b.key))
}

// Keep the textarea focused, including across taps. Only a user edit opens
// the list, so restored drafts, cursor placement and Escape never reopen it.
export function MentionField({ ref, value, bots, members, recipient, write, ...props }: Props) {
  const list = useId()
  const composing = useRef(false)
  const [query, show] = useState<Query>()
  const [highlight, select] = useState('')
  const open = query?.value === value && !props['aria-readonly']
  const found = open ? matches(members ?? bots, query.filter) : []
  // @everyone is reserved. A member with that literal name needs Reply to.
  const reserved = members && !recipient ? found.find((item) => item.key === 'everyone') : undefined
  const choices: Choice[] = found.filter((item) => item !== reserved)
  const outsiders = open && members ? bots.filter((bot) => !members.some((m) => m.id === bot.id)) : []
  const others = open ? matches(outsiders, query.filter) : []
  if (open && members && !recipient && 'everyone'.startsWith(query.filter))
    choices.push({ id: '@everyone', name: 'everyone' })
  const visible = open && !!(choices.length || reserved || others.length)
  const current = choices.find((item) => item.id === highlight) ?? choices[0]
  const active = current && list + '-' + current.id
  const earlier = visible ? value.slice(0, query.start) : ''
  const route = members && !recipient && earlier.includes('@')
    ? groupRoute(earlier, members, { outsiders })
    : undefined

  useLayoutEffect(() => {
    if (active) document.getElementById(active)?.scrollIntoView({ block: 'nearest' })
  }, [active, query])

  function update(field: HTMLTextAreaElement) {
    if (composing.current) return
    show(queryAt(field))
    select('')
  }
  function insert({ name }: Choice) {
    const field = ref.current
    if (!field || !query || !visible || field.value !== query.value || composing.current) return
    const { start, end } = query
    if (field.selectionStart !== end || field.selectionEnd !== end) return show(undefined)
    // Completing an existing name in the middle must not duplicate its tail.
    const after = start + 1 + name.length
    const to = value.slice(start + 1, after).toLowerCase() === name.toLowerCase() ? after : end
    const space = !/^[\s.,!?:;)\]}…]/.test(value.slice(to)) ? ' ' : ''
    field.setRangeText('@' + name + space, start, to, 'end')
    if (value[to] === ' ') field.setSelectionRange(after + 1, after + 1)
    write(field.value)
    show(undefined)
    field.focus({ preventScroll: true })
  }

  function option(item: Choice, disabled = false) {
    const { id, bot, name } = item
    const selected = !disabled && id === current?.id
    const tagged = route && route.mode !== 'lead' && route.ids.includes(id)
    return (
      <button
        key={id}
        type="button"
        role="option"
        id={list + '-' + id}
        tabIndex={-1}
        disabled={disabled}
        aria-disabled={disabled}
        aria-label={bot ? name : '@everyone'}
        aria-selected={selected}
        title={name}
        onPointerMove={(e) => {
          if (!disabled && e.pointerType === 'mouse' && !selected) select(id)
        }}
        onClick={() => insert(item)}
      >
        {bot ? <Avatar bot={bot} size={26} /> : <Users size={22} aria-hidden />}
        <span>
          <bdi>{bot ? name : '@everyone'}</bdi>
          {bot?.roleTitle && <small>{bot.roleTitle}</small>}
        </span>
        {!bot && <small>All members</small>}
        {item === reserved && <small>Use Reply to</small>}
        {tagged && <Check size={15} aria-label="Already mentioned" />}
      </button>
    )
  }

  return (
    <>
      <textarea
        {...props}
        ref={ref}
        value={value}
        aria-autocomplete="list"
        aria-controls={visible ? list : undefined}
        aria-activedescendant={active}
        onChange={(e) => {
          props.onChange?.(e)
          update(e.currentTarget)
        }}
        onSelect={(e) => {
          const field = e.currentTarget
          if (open && (query.end !== field.selectionStart || query.end !== field.selectionEnd))
            show(undefined)
        }}
        onBlur={() => {
          composing.current = false
          show(undefined)
        }}
        onCompositionStart={() => {
          composing.current = true
          show(undefined)
        }}
        onCompositionEnd={(e) => {
          composing.current = false
          update(e.currentTarget)
        }}
        onKeyDown={(e) => {
          if (composing.current || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return
          if (e.key === 'Enter' && e.repeat && !e.shiftKey) return e.preventDefault()
          if (visible && !e.shiftKey && !e.altKey) {
            if (e.key === 'Escape') show(undefined)
            else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && current) {
              const step = e.key === 'ArrowDown' ? 1 : -1
              select(choices[(choices.indexOf(current) + step + choices.length) % choices.length].id)
            } else if (e.key === 'Enter' || (e.key === 'Tab' && current)) {
              if (current) insert(current)
            } else return props.onKeyDown?.(e)
            e.preventDefault()
            e.stopPropagation()
            return
          }
          props.onKeyDown?.(e)
        }}
      />
      {visible && (
        <div className="mention-picker" onMouseDown={(e) => e.preventDefault()}>
          <div className="mention-heading" id={list + '-heading'}>
            {recipient
              ? <>Mention only · Sending to <bdi>{recipient.name}</bdi></>
              : <>Ask one or more bots</>}
          </div>
          <div role="listbox" id={list} aria-labelledby={list + '-heading'}>
            {choices.map((item) => option(item))}
            {reserved && option(reserved, true)}
            {!!others.length && (
              <div role="group" aria-label="Outside this group">
                <div className="mention-heading">Outside this group</div>
                {others.map((item) => option(item, true))}
              </div>
            )}
          </div>
        </div>
      )}
    </>
  )
}
