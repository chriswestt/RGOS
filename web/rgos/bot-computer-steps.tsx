import { useCallback, useEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react'
import { Crosshair, Hand, MousePointer2, RefreshCw, Sparkles } from 'lucide-react'
import {
  GuideForm,
  GuideProgress,
  GuideResult,
  advance,
  reviewers,
  type Guide,
  type Finding,
} from './computer-guide'
import { failure, names, request, type Bot, type Message, type Snapshot } from './client'

const endpoint = '/api/computer/bot/control'
const labels = { click: 'Click', up: 'Scroll up', down: 'Scroll down' }
type Input = keyof typeof labels
type Point = { x: number; y: number }
type Step = Point & { input: Input; reason?: string }
type Pick = (Step & { reason: string }) | Finding
type Frame = { url: string; id: string; width: number; height: number; allowed: string[] }
type Props = {
  state: Snapshot
  bot: Bot
  revision: string
  task?: Message
  back: () => void
  takeOver: () => void
  lock: (locked: boolean) => void
  guide?: Guide
  update: (next: Guide) => void
  insert?: (taskId: string, text: string) => void
}

export default function BotSteps({
  state,
  bot,
  revision,
  task,
  back,
  takeOver,
  lock,
  guide,
  update,
  insert,
}: Props) {
  const [finding, finish] = useState<Finding>()
  const [goal, write] = useState(() => (task && task.text.length <= 1000 ? task.text : ''))
  const [frame, show] = useState<Frame>()
  const [step, mark] = useState<Step>()
  const [busy, work] = useState('')
  const [problem, report] = useState('')
  const [notice, inform] = useState('')
  const [large, zoom] = useState(false)
  const controller = useRef<AbortController | null>(null)
  const marker = useRef<HTMLSpanElement>(null)
  const taskId = task?.id ?? null
  const provider = state.providers.chatgpt
  const reviewer = guide?.provider ?? 'chatgpt'
  const enabled =
    (!frame || frame.allowed.includes(reviewer)) &&
    (guide
      ? reviewers(bot, state).includes(reviewer)
      : bot.order.includes('chatgpt') && provider.ready && !provider.quotaHold)
  const base = { revision, botId: bot.id, taskId, confirmed: true }
  useEffect(() => {
    if (step) marker.current?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  }, [step, large])
  const review = useCallback(
    async (notice = '') => {
      if (document.hidden) return
      controller.current?.abort()
      const operation = new AbortController()
      controller.current = operation
      const { signal } = operation
      finish(undefined)
      work('Capturing main screen…')
      mark(undefined)
      show(undefined)
      report('')
      inform(notice)
      zoom(false)
      try {
        const response = await fetch(endpoint, {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: { 'Content-Type': 'application/json', 'X-CSRF-Token': state.csrf },
          body: JSON.stringify({ action: 'frame', botId: bot.id, taskId, revision, confirmed: true }),
        })
        if (!response.ok) throw Error((await response.json()).error || 'Review the computer again.')
        const id = response.headers.get('X-RGOS-Frame')
        const allowed = (response.headers.get('X-RGOS-Reviewers') || '').split(',')
        const image = await response.blob()
        if (!id || image.type !== 'image/png') throw Error('No usable screen returned.')
        if (signal.aborted) return
        const url = URL.createObjectURL(image)
        const preview = new Image()
        preview.src = url
        try {
          await preview.decode()
        } catch {
          URL.revokeObjectURL(url)
          throw Error('Unable to display this screen.')
        }
        if (signal.aborted) URL.revokeObjectURL(url)
        else show({ id, url, allowed, width: preview.naturalWidth, height: preview.naturalHeight })
      } catch (error) {
        if (!signal.aborted) report(failure(error))
      } finally {
        if (!signal.aborted) work('')
      }
    },
    [bot.id, revision, state.csrf, taskId],
  )
  useEffect(() => {
    // Also guard the first capture. It can still be in flight when the
    // owner switches apps to sign in, before there is an image to hide.
    const start = document.hidden ? undefined : requestAnimationFrame(() => void review())
    function hide() {
      if (start !== undefined) cancelAnimationFrame(start)
      controller.current?.abort()
      show(undefined)
      mark(undefined)
      work('')
      lock(false)
      inform('')
      finish(undefined)
      report('Screen hidden. Check the computer before continuing.')
    }
    const cover = () => {
      if (document.hidden) hide()
    }
    document.addEventListener('visibilitychange', cover)
    window.addEventListener('pagehide', hide)
    window.addEventListener('rgos:window-hidden', hide)
    return () => {
      document.removeEventListener('visibilitychange', cover)
      window.removeEventListener('pagehide', hide)
      window.removeEventListener('rgos:window-hidden', hide)
      if (start !== undefined) cancelAnimationFrame(start)
      controller.current?.abort()
    }
  }, [review, lock])
  useEffect(() => {
    if (!frame) return
    return () => URL.revokeObjectURL(frame.url)
  }, [frame])

  async function suggest() {
    const purpose = guide?.goal ?? goal
    if (document.hidden || !frame || busy || !enabled || !taskId || !purpose.trim()) return
    const operation = new AbortController()
    controller.current = operation
    const { signal } = operation
    report('')
    inform('')
    work('Reviewing one screen with ' + names[reviewer] + '…')
    try {
      const result = await request<Pick>(
        endpoint,
        {
          ...base,
          action: 'suggest',
          frame: frame.id,
          goal: purpose,
          ...(guide && { provider: guide.provider, history: guide.history }),
        },
        state.csrf,
        signal,
      )
      if (signal.aborted) return
      if (!('x' in result)) {
        show(undefined)
        if (guide) finish(result)
        else inform('ChatGPT recommends stopping. ' + result.reason)
      } else {
        mark(result)
        zoom(false)
      }
    } catch (error) {
      if (!signal.aborted) {
        show(undefined)
        report(failure(error))
      }
    } finally {
      if (!signal.aborted) work('')
    }
  }
  async function execute() {
    if (document.hidden || !frame || !step || busy || (step.reason && !enabled)) return
    const operation = new AbortController()
    controller.current = operation
    const { signal } = operation
    work('Sending one step to Orgo…')
    lock(true)
    report('')
    inform('')
    const { input, x, y } = step
    try {
      await request(
        endpoint,
        { ...base, action: 'execute', frame: frame.id, x, y, input },
        state.csrf,
        signal,
      )
      if (!signal.aborted) {
        if (guide) update(advance(guide, input))
        void review('Orgo accepted the step. Check the result before continuing.')
      }
    } catch (error) {
      if (!signal.aborted) {
        show(undefined)
        mark(undefined)
        work('')
        report(failure(error) + ' Check the screen before retrying.')
      }
    } finally {
      lock(false)
    }
  }
  function pick(event: MouseEvent<HTMLButtonElement>) {
    if (!frame || step?.reason || busy) return
    const bounds = event.currentTarget.getBoundingClientRect()
    const x = event.detail
      ? Math.floor(((event.clientX - bounds.left) * frame.width) / bounds.width)
      : Math.floor(frame.width / 2)
    const y = event.detail
      ? Math.floor(((event.clientY - bounds.top) * frame.height) / bounds.height)
      : Math.floor(frame.height / 2)
    if (x >= 0 && y >= 0 && x < frame.width && y < frame.height) mark({ x, y, input: step?.input ?? 'click' })
  }
  function move(event: KeyboardEvent) {
    if (
      !frame ||
      !step ||
      step.reason ||
      busy ||
      !['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown'].includes(event.key)
    )
      return
    event.preventDefault()
    const delta = event.shiftKey ? 10 : 1
    const x = step.x + (event.key === 'ArrowRight' ? delta : event.key === 'ArrowLeft' ? -delta : 0)
    const y = step.y + (event.key === 'ArrowDown' ? delta : event.key === 'ArrowUp' ? -delta : 0)
    mark({
      ...step,
      x: Math.max(0, Math.min(frame.width - 1, x)),
      y: Math.max(0, Math.min(frame.height - 1, y)),
    })
  }
  return (
    <section className={'ca-box bc-steps' + (guide ? ' bc-guided' : '')} aria-label="Main screen controls">
      <header>
        {!guide && <b>Main screen</b>}
        <button
          type="button"
          className="pill bc-takeover"
          disabled={busy.startsWith('Sending')}
          onClick={() => {
            controller.current?.abort()
            takeOver()
          }}
        >
          <Hand size={15} /> Take over
        </button>
        {frame && (
          <button className="pill" disabled={!!busy} onClick={() => zoom(!large)}>
            {large ? 'Fit screen' : '1:1 preview'}
          </button>
        )}
        <button
          type="button"
          className="pill bc-refresh"
          aria-label="Refresh screen"
          title="Refresh screen"
          disabled={!!busy}
          onClick={() => void review()}
        >
          <RefreshCw size={14} /> <span>Refresh screen</span>
        </button>
      </header>
      {guide && <GuideProgress guide={guide} />}
      {guide && finding && (
        <GuideResult guide={guide} finding={finding} insert={enabled ? insert : undefined} />
      )}
      {notice && <p role="status">{notice}</p>}
      {problem && (
        <p className="ca-error" role="alert">
          {problem}
        </p>
      )}
      {frame && (
        <div className="bc-review-pair">
          <div className="bc-step-scroll">
            <button
              type="button"
              className="bc-target"
              disabled={!!guide || !!busy || !!step?.reason}
              style={{
                width: large ? frame.width : 'min(100%, ' + (50 * frame.width) / frame.height + 'vh)',
              }}
              aria-label={guide ? 'Current screen for review' : 'Mark a target on the main screen'}
              onClick={pick}
              onKeyDown={move}
            >
              <img alt="Main screen for step review" src={frame.url} draggable={false} />
              {step && (
                <span
                  ref={marker}
                  style={{
                    left: ((step.x + 0.5) / frame.width) * 100 + '%',
                    top: ((step.y + 0.5) / frame.height) * 100 + '%',
                  }}
                >
                  <Crosshair size={32} />
                </span>
              )}
            </button>
          </div>
          <div className="bc-step-details">
            {step ? (
              <>
                {step.reason && (
                  <p role="status">
                    <b>
                      {names[reviewer]} suggests a {labels[step.input].toLowerCase()}
                    </b>{' '}
                    · {step.reason}
                  </p>
                )}
                <div className="ca-actions">
                  {!step.reason &&
                    (Object.keys(labels) as Input[]).map((key) => (
                      <button
                        key={key}
                        aria-pressed={key === step.input}
                        className="pill"
                        disabled={!!busy}
                        onClick={() => mark({ ...step, input: key })}
                      >
                        {labels[key]}
                      </button>
                    ))}
                  <small aria-live="polite">
                    Target ({step.x}, {step.y})
                  </small>
                </div>
                <p>
                  Check the marker yourself. This runs once on a live computer and refreshes the screen. Pages
                  can move and Orgo usage may apply. Never approve spending, sending, deletion, access changes
                  or a terminal.
                </p>
                <div className="ca-actions">
                  <button
                    className="pill primary"
                    disabled={!!busy || (!!step.reason && !enabled)}
                    onClick={() => void execute()}
                  >
                    <MousePointer2 size={15} /> Approve {labels[step.input].toLowerCase()}
                  </button>
                  <button
                    className="pill"
                    disabled={!!busy}
                    onClick={() => (step.reason ? void review() : mark(undefined))}
                  >
                    Discard step
                  </button>
                </div>
              </>
            ) : guide ? (
              <GuideForm
                guide={guide}
                allowed={frame.allowed}
                state={state}
                bot={bot}
                busy={!!busy}
                update={update}
                suggest={() => void suggest()}
              />
            ) : (
              <>
                <p>
                  Select a point to mark it. Nothing runs until you approve. Use Enter to mark the center,
                  then arrow keys to adjust.
                </p>
                {task && enabled ? (
                  <>
                    <label className="ca-input">
                      Goal for {bot.name}
                      <textarea
                        disabled={!!busy}
                        value={goal}
                        maxLength={1000}
                        rows={2}
                        onChange={(e) => write(e.target.value)}
                        placeholder="Describe one navigation goal"
                      />
                    </label>
                    <small>
                      Share only this screen and goal with ChatGPT to suggest one step. Uses your
                      subscription. RGOS adds nothing to chat. Never share a login, code or private details.
                    </small>
                    <button className="pill" disabled={!!busy || !goal.trim()} onClick={() => void suggest()}>
                      <Sparkles size={15} /> Ask ChatGPT for one step
                    </button>
                  </>
                ) : (
                  <small>
                    {!task
                      ? 'Open this computer from a completed direct task to request a suggestion.'
                      : 'Allow and connect ChatGPT for this bot and check usage holds to get a suggestion.'}
                  </small>
                )}
              </>
            )}
          </div>
        </div>
      )}
      {busy && <p role="status">{busy}</p>}
      <button className="ca-link" disabled={busy.startsWith('Sending')} onClick={back}>
        Back to computer
      </button>
    </section>
  )
}
