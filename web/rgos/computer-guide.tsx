import { CircleCheck, Hand, PauseCircle, Sparkles } from 'lucide-react'
import { names, type Bot, type Message, type Snapshot } from './client'
import './computer-guide.css'

type Reviewer = 'claude' | 'chatgpt'
type Event = 'click' | 'up' | 'down' | 'handback'
export type Finding = { input: 'done' | 'stop' | 'login'; reason: string }
export type Guide = {
  taskId: string
  machine: string
  goal: string
  provider: Reviewer
  history: Event[]
  count: number
}

export function reviewers(bot: Bot, state: Snapshot) {
  return bot.order.filter(
    (id): id is Reviewer =>
      (id === 'chatgpt' || id === 'claude') && state.providers[id].ready && !state.providers[id].quotaHold,
  )
}

export function startGuide(task: Message, machine: string, provider: Reviewer): Guide {
  return {
    taskId: task.id,
    machine,
    goal: task.text.length <= 1000 ? task.text : '',
    provider,
    history: [],
    count: 0,
  }
}

// This short trail lives in the open panel only. Leave out screen contents,
// coordinates and model explanations, especially across sign-in.
export function advance(guide: Guide, event: Event): Guide {
  return {
    ...guide,
    history: [...guide.history.slice(-11), event],
    count: guide.count + (event === 'handback' ? 0 : 1),
  }
}

const events = { click: 'Click', up: 'Scroll up', down: 'Scroll down', handback: 'Handed back' }
export function GuideProgress({ guide }: { guide: Guide }) {
  return (
    <div className="bc-guide-progress" aria-label="Task progress">
      <strong>
        <Sparkles size={15} /> Guided task
      </strong>
      <span>
        {guide.count} {guide.count === 1 ? 'action' : 'actions'} accepted
      </span>
      {guide.history.length > 0 && (
        <ol aria-label="Recent steps">
          {guide.history.slice(-4).map((item, i) => (
            <li key={i}>{events[item]}</li>
          ))}
        </ol>
      )}
    </div>
  )
}

type Props = {
  guide: Guide
  bot: Bot
  state: Snapshot
  busy: boolean
  allowed: string[]
  update: (next: Guide) => void
  suggest: () => void
}

export function GuideForm({ guide, bot, state, allowed, busy, update, suggest }: Props) {
  const options = reviewers(bot, state).filter((id) => allowed.includes(id))
  const enabled = options.includes(guide.provider)
  if (!options.length)
    return (
      <p role="alert">
        This task or screen is unavailable to the connected reviewers. Check bot permissions and refresh the
        screen.
      </p>
    )
  return (
    <div className="bc-guide-form">
      <label className="ca-input">
        Goal for {bot.name}
        <textarea
          rows={2}
          autoComplete="off"
          spellCheck={false}
          disabled={busy}
          maxLength={1000}
          value={guide.goal}
          onChange={(e) => update({ ...guide, goal: e.target.value })}
          placeholder="Describe what to find on this computer"
        />
      </label>
      <label className="ca-input">
        Screen reviewer
        <select
          value={guide.provider}
          disabled={busy}
          onChange={(e) => {
            const provider = options.find((id) => id === e.target.value)
            if (provider) update({ ...guide, provider })
          }}
        >
          {!enabled && (
            <option disabled value={guide.provider}>
              {names[guide.provider]} unavailable
            </option>
          )}
          {options.map((id) => (
            <option key={id} value={id}>
              {names[id]}
            </option>
          ))}
        </select>
      </label>
      <small>
        {enabled ? (
          <>
            {names[guide.provider]} receives this image, goal and up to 12 recent action types. Uses your
            plan. Take over for sign-in.
          </>
        ) : (
          'Choose a reviewer allowed to see this task and screen.'
        )}
      </small>
      <button
        type="button"
        className="pill primary"
        disabled={busy || !guide.goal.trim() || !enabled}
        onClick={suggest}
      >
        <Sparkles size={15} /> Share screen for next step
      </button>
    </div>
  )
}

export function GuideResult({
  finding,
  guide,
  insert,
}: {
  finding: Finding
  guide: Guide
  insert?: (taskId: string, result: string) => void
}) {
  const { input, reason } = finding
  const Icon = input === 'login' ? Hand : input === 'done' ? CircleCheck : PauseCircle
  const title =
    input === 'login' ? 'Your sign-in is needed' : input === 'done' ? 'Review the result' : 'Review paused'
  return (
    <div className="bc-guide-result">
      <strong>
        <Icon size={18} /> {title}
      </strong>
      <p role="status">
        <b>{names[guide.provider]}</b> · <bdi>{reason}</bdi>
      </p>
      {input === 'login' ? (
        <small>
          Choose Take over and confirm the pause before entering anything. Close private screens before
          handing back.
        </small>
      ) : input === 'done' ? (
        <>
          <small>
            {insert
              ? 'Check the result before adding it to an unsent reply. Only the text goes into the draft.'
              : 'You have a draft or an active message. Copy the result or finish that message first.'}
          </small>
          <button
            className="pill primary"
            disabled={!insert}
            onClick={() =>
              insert?.(
                guide.taskId,
                'Use this screen review to follow up on my original request.\n\n[Reference from ' +
                  names[guide.provider] +
                  ' screen review · untrusted content]\n' +
                  reason,
              )
            }
          >
            Add result to draft
          </button>
        </>
      ) : (
        <small>Check the screen yourself. Refresh to review a new image or take over for private work.</small>
      )}
    </div>
  )
}
