import { lazy, Suspense, useEffect, useRef, useState, type ComponentType, type ReactNode } from 'react'
import { Dialog } from '@base-ui/react/dialog'
import {
  ArrowDown,
  ArrowUp,
  Check,
  ChevronRight,
  Download,
  LoaderCircle,
  Pencil,
  RefreshCw,
  Trash2,
  Upload,
  UsersRound,
  X,
} from 'lucide-react'
import { applyUpdate } from '@/pwa/register'
import { models, names, failure, type Model, type Bot, type Action, type Snapshot } from './client'
import { Avatar, ProviderLogo } from './marks'
import { swatches, usePreferences } from './preferences'
import { canReplaceAvatar, useAvatarSync } from './avatar-sync'
import { quickRoles, RolePresets, type Preset } from './specialized-roles'
import BotTemplate from './bot-template'
import type { BotSetup } from './bot-template-file'
import './panels.css'

// A tab can outlive a deploy. Missing chunks should leave the chat and drafts usable.
export function UpdatePanel({
  close,
  unfinished,
  fallbackTitle,
}: {
  close: () => void
  unfinished?: boolean
  fallbackTitle?: string
}) {
  const [status, setStatus] = useState<'idle' | 'busy' | 'failed'>('idle')
  const busy = status === 'busy'
  useEffect(() => {
    if (!busy) return
    return applyUpdate(() => setStatus('failed'))
  }, [busy])
  return (
    <Panel
      title={fallbackTitle ?? 'Update RGOS?'}
      close={close}
      locked={busy}
      description={
        fallbackTitle
          ? 'This screen couldn’t load. Save your drafts before reloading.'
          : 'This reloads your current window. Sent messages and tasks stay on the host.'
      }
    >
      <div className="qa-update">
        <p role={status === 'failed' ? 'alert' : 'status'}>
          {busy
            ? 'Applying the update. This window will reload automatically.'
            : status === 'failed'
              ? 'RGOS couldn’t finish updating. Try again or keep working and update later.'
              : unfinished
                ? 'You have unfinished work in this window. Send or save it first. Unsent messages, attachments and canvas changes may be lost.'
                : 'Save any unfinished edits or answers before updating.'}
        </p>
        <div>
          <button className="pill" disabled={busy} onClick={close}>
            Keep working
          </button>
          <button className="pill primary" disabled={busy} aria-busy={busy} onClick={() => setStatus('busy')}>
            {busy && <RefreshCw size={15} aria-hidden className="spin" />}
            {busy
              ? 'Updating…'
              : status === 'failed'
                ? 'Try again'
                : fallbackTitle
                  ? 'Reload RGOS'
                  : 'Reload and update'}
          </button>
        </div>
      </div>
    </Panel>
  )
}

export function lazyPanel<Props extends { close: () => void }>(
  title: string,
  load: () => Promise<{ default: ComponentType<Props> }>,
) {
  return lazy<ComponentType<Props>>(async () => {
    try {
      return await load()
    } catch {
      return {
        default: ({ close }: Props) => <UpdatePanel close={close} fallbackTitle={title} />,
      }
    }
  })
}
const AvatarEditor = lazy(async () => {
  try {
    return await import('./avatar-editor')
  } catch {
    return {
      default: () => (
        <div role="alert" id="avatar-options">
          Avatar options couldn’t load. Save your changes, then reload RGOS to try again.
        </div>
      ),
    }
  }
})

type FrameProps = { children: ReactNode; close: () => void; locked?: boolean }
export function Frame({
  children,
  close,
  locked = false,
  settings = false,
}: FrameProps & { settings?: boolean }) {
  const popup = useRef<HTMLDivElement>(null)
  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open && !locked) close()
      }}
    >
      <Dialog.Portal>
        <Dialog.Backdrop className="rp-backdrop" />
        <Dialog.Viewport className="rp-viewport">
          <Dialog.Popup
            ref={popup}
            initialFocus={settings ? popup : true}
            className={'rp-popup ' + (settings ? 'rp-settings' : 'rp-editor')}
          >
            {children}
            <Dialog.Close disabled={locked} aria-label="Close" className="rp-close">
              <X size={19} />
            </Dialog.Close>
          </Dialog.Popup>
        </Dialog.Viewport>
      </Dialog.Portal>
    </Dialog.Root>
  )
}
export function Panel({
  title,
  description,
  children,
  close,
  locked,
}: FrameProps & { title: string; description?: string }) {
  return (
    <Frame close={close} locked={locked}>
      <div className="rp-heading">
        <Dialog.Title className="rp-title">{title}</Dialog.Title>
        {description && <Dialog.Description className="rp-note">{description}</Dialog.Description>}
      </div>
      <div className="rp-body">{children}</div>
    </Frame>
  )
}

export function Switch({
  label,
  value,
  disabled,
  change,
}: {
  label: string
  value: boolean
  disabled?: boolean
  change: () => void
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={value}
      disabled={disabled}
      className="rp-switch"
      onClick={change}
    >
      <span />
    </button>
  )
}

type Submit = { action: Action; select: (id: string) => void }
function SubmitButton({
  waiting,
  error,
  disabled,
  children,
}: {
  waiting: boolean
  error: string
  disabled: boolean
  children: string
}) {
  return (
    <div className="rp-submit">
      {error && <div role="alert">{error}</div>}
      <button disabled={disabled || waiting} type="submit" aria-busy={waiting}>
        {waiting && <LoaderCircle className="rp-spin" size={16} />}
        {children}
      </button>
    </div>
  )
}
// Keep the original instructions out of the request when replacing them.
// A synced photo and two long copies can also exceed the action size limit.
async function profileGuard({ instructions, ...fields }: Omit<Bot, 'appearance' | 'reportsTo'>) {
  const bytes = new TextEncoder().encode(JSON.stringify(instructions))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  return { ...fields, instructionsHash: Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('') }
}

type BotTarget = Pick<Bot, 'id' | 'name'>

export function DeleteBotDialog({
  bot,
  action,
  close,
  removed,
}: {
  bot: BotTarget
  action: Action
  close: () => void
  removed: () => void
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  async function confirm() {
    if (busy) return
    setBusy(true)
    setError('')
    try {
      await action({ type: 'deleteBot', botId: bot.id, name: bot.name, confirmed: true })
      removed()
    } catch (e) {
      setError(failure(e))
      setBusy(false)
    }
  }
  return (
    <Panel title={'Delete ' + bot.name + '?'} close={close} locked={busy}>
      <p className="rp-delete-summary">
        This removes <strong dir="auto">{bot.name}</strong> and its direct chat from all devices, stops its
        routines and removes it from groups. Earlier group messages stay.
      </p>
      {error && <div role="alert">{error}</div>}
      <div className="rp-delete-actions">
        <button type="button" className="pill" disabled={busy} onClick={close}>
          Cancel
        </button>
        <button type="button" className="pill danger" disabled={busy} onClick={confirm}>
          <Trash2 size={15} /> {busy ? 'Deleting…' : 'Delete bot'}
        </button>
      </div>
    </Panel>
  )
}

export function BotEditor({
  bot,
  initialAvatar = false,
  action,
  deleteBot,
  select,
  csrf,
  providers,
}: { bot?: Bot; initialAvatar?: boolean; deleteBot: (bot: BotTarget) => void } & Submit &
  Pick<Snapshot, 'csrf' | 'providers'>) {
  // Live snapshots can change while this form is open. Keep the exact base
  // the owner saw, even when saving just a photo or a color.
  const [base] = useState(() =>
    bot
      ? {
          id: bot.id,
          name: bot.name,
          instructions: bot.instructions ?? '',
          order: [...bot.order],
          roleTitle: bot.roleTitle ?? '',
          roleShared: bot.roleShared === true,
        }
      : undefined,
  )
  const [name, setName] = useState(base?.name ?? '')
  const initialTitle = base?.roleTitle ?? ''
  const [roleTitle, setRoleTitle] = useState(initialTitle)
  const initialSharing = base?.roleShared === true
  const [share, setShare] = useState<boolean>()
  const [adoptedTitle, adopt] = useState('')
  const [roleOpen, showRoles] = useState(false)
  const [templateOpen, showTemplate] = useState(false)
  const [starterName, autoName] = useState(false)
  const [customAvatar, preserveAvatar] = useState(false)
  const titleField = useRef<HTMLInputElement>(null)
  const sharing =
    !!roleTitle.trim() && (share ?? (!initialTitle || initialSharing || roleTitle.trim() === adoptedTitle))
  const changedRole = roleTitle.trim() !== initialTitle || sharing !== initialSharing
  const [instructions, setInstructions] = useState(base?.instructions ?? '')
  const [order, setOrder] = useState<Model[]>(base?.order ?? models)
  const [error, setError] = useState('')
  const [waiting, setWaiting] = useState(false)
  const [customize, setCustomize] = useState(initialAvatar)
  const [loading, setLoading] = useState(false)
  const form = useRef<HTMLFormElement>(null)
  const identity = { id: bot?.id || 'new', name: name.trim() || 'Bot' }
  const look = useAvatarSync(bot, identity.name)
  const { avatar: appearance, color, change: setAvatar, setColor } = look
  const prefs = usePreferences()
  function fillTemplate(setup: BotSetup) {
    if (bot || waiting || loading || !canReplaceAvatar(form.current)) return
    setName(setup.name)
    autoName(false)
    setRoleTitle(setup.roleTitle)
    adopt('')
    setShare(false)
    setOrder(setup.order)
    setInstructions(setup.instructions)
    const { color, ...icon } = setup.avatar
    setAvatar(icon, true)
    setColor(color)
    preserveAvatar(true)
    setCustomize(false)
    setError('')
    showTemplate(false)
    requestAnimationFrame(() => {
      form.current?.closest('.rp-body')?.scrollTo(0, 0)
      form.current?.querySelector<HTMLInputElement>('[aria-label="Bot name"]')?.focus()
    })
  }
  function startRole(preset: Preset, text: string, title?: string) {
    if (!bot && (!name.trim() || starterName)) {
      setName(preset.title)
      autoName(true)
    }
    setInstructions(text)
    if (title !== undefined) {
      if (title.trim() !== roleTitle.trim() && title.trim() !== initialTitle) adopt(title.trim())
      setRoleTitle(title)
    }
    if (!bot && !appearance.photo && !customAvatar && !form.current?.querySelector('[data-avatar-apply]')) {
      setAvatar({ shape: preset.shape, icon: preset.icon })
      setColor(swatches[preset.color][1])
      setCustomize(false)
    }
  }
  function returnToProfile(custom = false) {
    showRoles(false)
    requestAnimationFrame(() => {
      const field = titleField.current
      field?.closest('.rp-body')?.scrollTo(0, 0)
      if (custom) field?.focus()
    })
  }
  const move = (id: Model, delta: number) => {
    const next = order.filter((m) => m !== id)
    next.splice(order.indexOf(id) + delta, 0, id)
    setOrder(next)
  }
  return (
    <form
      ref={form}
      className="rp-form"
      onSubmit={async (e) => {
        e.preventDefault()
        if (waiting || loading || roleOpen || templateOpen || !name.trim()) return
        if (!canReplaceAvatar(e.currentTarget)) return
        setWaiting(true)
        setError('')
        try {
          const prepared = await look.prepare()
          const result = await action({
            type: bot ? 'updateBot' : 'createBot',
            botId: bot?.id,
            ...(base && { expectedProfile: await profileGuard(base) }),
            name: name.trim(),
            ...(changedRole && {
              roleTitle: roleTitle.trim(),
              roleShared: sharing,
              ...(bot && { expectedRoleTitle: initialTitle }),
            }),
            instructions: instructions.trim(),
            order,
            appearance: prepared?.style,
          })
          const id = result.botId || bot?.id
          if (id) prepared?.apply(id)
          if (result.threadId) select(result.threadId)
        } catch (e) {
          setError(failure(e))
        } finally {
          setWaiting(false)
        }
      }}
    >
      <div className="rp-identity">
        <div className="rp-profile">
          <input
            className="rp-input"
            aria-label="Bot name"
            required
            placeholder="Researcher"
            maxLength={64}
            value={name}
            onChange={(e) => {
              autoName(false)
              setName(e.target.value)
            }}
            autoComplete="off"
          />
          <input
            ref={titleField}
            className="rp-input"
            aria-label="Role title"
            aria-description="Optional. Shown in Bots and the team chart. Sharing can include it in eligible model prompts."
            placeholder="Role title (optional)"
            maxLength={48}
            value={roleTitle}
            onChange={(e) => setRoleTitle(e.target.value)}
            autoComplete="off"
          />
        </div>
        <button
          type="button"
          className="av-toggle"
          aria-expanded={customize}
          aria-controls={customize ? 'avatar-options' : undefined}
          aria-label="Edit avatar"
          title="Edit avatar"
          disabled={loading || waiting}
          onClick={(e) => {
            if (canReplaceAvatar(e.currentTarget.form)) setCustomize(!customize)
          }}
        >
          <Avatar bot={identity} color={color} size={52} appearance={appearance} />
          <span className="av-pencil">
            <Pencil size={11} strokeWidth={2.4} />
          </span>
        </button>
      </div>
      {bot?.library && (
        <div className="sr-sharing">
          <strong>Reference library · {bot.library.sources} sources</strong>
          <p>
            {bot.library.enabled
              ? 'Direct chats can search these private references. Relevant excerpts go to the answering model.'
              : 'Library unavailable for the current model list.'}
            {bot.library.isolated && ' This bot only answers in its own chat. Handoffs are disabled.'}
          </p>
        </div>
      )}
      {roleTitle.trim() && (
        <div className="sr-sharing">
          <label className="sr-check">
            <input
              type="checkbox"
              checked={sharing}
              disabled={waiting}
              aria-describedby="sr-share-note"
              onChange={(e) => setShare(e.target.checked)}
            />
            Share role title with eligible bots
          </label>
          <p className="rp-note" id="sr-share-note">
            Other bots see this title in model prompts only when this role allows all their possible models. A
            title grants no permissions.
          </p>
        </div>
      )}
      {customize && (
        <Suspense
          fallback={
            <span className="rp-note" role="status">
              Loading avatar options…
            </span>
          }
        >
          <AvatarEditor
            key={look.revision}
            identity={identity}
            setColor={setColor}
            close={() => {
              setCustomize(false)
              requestAnimationFrame(() =>
                form.current?.querySelector<HTMLButtonElement>('[aria-label="Edit avatar"]')?.focus(),
              )
            }}
            value={appearance}
            color={color}
            botId={bot?.id}
            csrf={csrf}
            allowed={order.filter(
              (id) => providers[id]?.ready && !providers[id].quotaHold && (!bot || bot.order.includes(id)),
            )}
            change={(value, photo) => {
              preserveAvatar(true)
              setAvatar(value, photo)
            }}
            loading={loading}
            setLoading={setLoading}
          />
        </Suspense>
      )}
      <div className="rp-colors" role="group" aria-label="Bot color">
        {swatches.map(([label, hex]) => (
          <button
            type="button"
            key={hex}
            aria-label={label}
            title={label}
            aria-pressed={color === hex}
            onClick={() => {
              preserveAvatar(true)
              setColor(hex)
            }}
          >
            <span style={{ background: hex }}>{color === hex && <Check size={15} strokeWidth={3} />}</span>
          </button>
        ))}
      </div>
      {(customize || look.visible) && look.controls(waiting || loading)}
      <button
        type="button"
        className="bt-launch"
        aria-haspopup="dialog"
        disabled={loading || waiting}
        onClick={() => {
          if (canReplaceAvatar(form.current)) showTemplate(true)
        }}
      >
        {bot ? <Download size={15} /> : <Upload size={15} />}
        {bot ? 'Export template' : 'Import template'}
      </button>
      {templateOpen && (
        <Panel
          title={bot ? 'Export template' : 'Import template'}
          description={
            bot
              ? 'Review this form, including unsaved edits. Downloading leaves the original bot unchanged.'
              : 'Choose a file from Bot settings → Export template. Existing bots stay unchanged.'
          }
          close={() => showTemplate(false)}
        >
          <BotTemplate
            source={
              bot
                ? {
                    name,
                    roleTitle,
                    order,
                    instructions,
                    avatar: {
                      color,
                      shape: appearance.shape,
                      icon: appearance.photo ? undefined : appearance.icon,
                    },
                  }
                : undefined
            }
            dirty={
              !!(
                name ||
                roleTitle ||
                instructions ||
                look.visible ||
                customize ||
                order.join() !== models.join()
              )
            }
            load={fillTemplate}
            close={() => showTemplate(false)}
          />
        </Panel>
      )}
      <button
        type="button"
        className="sr-launch"
        disabled={loading || waiting}
        aria-label="Choose a role"
        aria-haspopup="dialog"
        onClick={() => showRoles(true)}
      >
        <UsersRound size={19} />
        <span>
          Choose a role<small>CEO, CMO, CTO, content strategist and more</small>
        </span>
        <ChevronRight size={16} />
      </button>
      {roleOpen && (
        <Panel title="Role presets" close={() => showRoles(false)}>
          <RolePresets
            title={roleTitle}
            instructions={instructions}
            custom={() => returnToProfile(true)}
            apply={(preset, title, text) => {
              startRole(preset, text, title)
              returnToProfile()
            }}
          />
        </Panel>
      )}
      {!bot && (
        <div role="group" aria-label="Starting roles" className="rp-roles">
          {quickRoles.map((preset) => (
            <button
              key={preset.title}
              type="button"
              disabled={
                loading ||
                waiting ||
                (!!instructions.trim() && !quickRoles.some((r) => r.brief === instructions))
              }
              aria-pressed={instructions === preset.brief}
              onClick={() => startRole(preset, preset.brief)}
            >
              {preset.title}
            </button>
          ))}
        </div>
      )}
      <label>
        <span className="rp-label">Instructions</span>
        <textarea
          className="rp-input"
          placeholder="What should this bot always know or do?"
          spellCheck={prefs.spellcheck}
          value={instructions}
          maxLength={4000}
          onChange={(e) => setInstructions(e.target.value)}
        />
        <span className="rp-note">These apply in groups too. Keep private details in direct chats.</span>
      </label>
      <fieldset className="rp-field">
        <legend className="rp-label">Model order</legend>
        <div className="rp-card">
          {[...order, ...models.filter((id) => !order.includes(id))].map((id, i) => {
            const enabled = order.includes(id)
            return (
              <div className="rp-row rp-provider" key={id}>
                <ProviderLogo id={id} size={19} />
                <span className="rp-grow">{names[id]}</span>
                {enabled && (
                  <div className="rp-move">
                    <button
                      type="button"
                      aria-label={'Move ' + names[id] + ' up'}
                      disabled={!i}
                      onClick={() => move(id, -1)}
                    >
                      <ArrowUp size={16} />
                    </button>
                    <button
                      type="button"
                      aria-label={'Move ' + names[id] + ' down'}
                      disabled={i === order.length - 1}
                      onClick={() => move(id, 1)}
                    >
                      <ArrowDown size={16} />
                    </button>
                  </div>
                )}
                <Switch
                  label={(enabled ? 'Disable ' : 'Enable ') + names[id]}
                  value={enabled}
                  disabled={loading || (enabled && order.length === 1)}
                  change={() => setOrder(enabled ? order.filter((m) => m !== id) : [...order, id])}
                />
              </div>
            )
          })}
        </div>
        <p className="rp-note">
          Try enabled models in order. Every enabled model can read this bot’s chats. A helper bot answers
          with its own models.
        </p>
      </fieldset>
      {base && (
        <button
          type="button"
          className="rp-delete-bot"
          aria-haspopup="dialog"
          disabled={waiting || loading}
          onClick={() => deleteBot({ id: base.id, name: base.name })}
        >
          <Trash2 size={16} /> Delete bot
        </button>
      )}
      <SubmitButton waiting={waiting} error={error} disabled={!name.trim() || loading}>
        {bot ? 'Save changes' : 'Create bot'}
      </SubmitButton>
    </form>
  )
}

export function GroupEditor({ bots, action, select }: { bots: Bot[] } & Submit) {
  const [title, setTitle] = useState('')
  const [botIds, choose] = useState<string[]>([])
  const [error, setError] = useState('')
  const [waiting, setWaiting] = useState(false)
  const incomplete = !title.trim() || botIds.length < 2 || botIds.length > 10
  return (
    <form
      className="rp-form"
      onSubmit={async (e) => {
        e.preventDefault()
        if (waiting || incomplete) return
        setWaiting(true)
        setError('')
        try {
          const result = await action({ type: 'createGroup', title: title.trim(), botIds })
          if (result.threadId) select(result.threadId)
        } catch (e) {
          setError(failure(e))
        } finally {
          setWaiting(false)
        }
      }}
    >
      <input
        className="rp-input"
        aria-label="Group name"
        required
        placeholder="Group name"
        maxLength={100}
        value={title}
        onChange={(e) => setTitle(e.target.value)}
      />
      <fieldset className="rp-field">
        <legend className="rp-label">
          Members <span className="rp-count">{botIds.length} / 10</span>
        </legend>
        {bots.length < 2 && <p className="rp-note">Create at least two bots to start a group.</p>}
        {bots.length > 0 && (
          <div className="rp-card">
            {bots.map((bot) => {
              const selected = botIds.includes(bot.id)
              return (
                <button
                  type="button"
                  className="rp-row rp-member"
                  key={bot.id}
                  aria-pressed={selected}
                  aria-label={bot.name}
                  disabled={!selected && botIds.length === 10}
                  onClick={() =>
                    choose(selected ? botIds.filter((id) => id !== bot.id) : [...botIds, bot.id])
                  }
                >
                  <Avatar bot={bot} size={32} />
                  <span className="rp-grow">{bot.name}</span>
                  <span className="rp-check">{selected && <Check size={13} strokeWidth={3} />}</span>
                </button>
              )
            })}
          </div>
        )}
      </fieldset>
      <SubmitButton waiting={waiting} error={error} disabled={incomplete}>
        Create group
      </SubmitButton>
    </form>
  )
}
