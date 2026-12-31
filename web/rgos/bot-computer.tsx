import { useCallback, useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Check, Copy, Hand, Monitor, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react'
import { failure, names, request, type Action, type Bot, type Message, type Snapshot } from './client'
import { Panel } from './panels'
import { ComputerPreview, type ComputerStatus } from './ComputerPreview'
import BotSteps from './bot-computer-steps'
import { advance, reviewers, startGuide, type Guide } from './computer-guide'
import LiveDisplay from './live-display'
import './connections.css'
import './bot-computer.css'

type Desktop = Omit<ComputerStatus, 'configured'> & {
  botId: string
  id?: string
  name?: string
  source?: 'host' | 'session'
  assigned: boolean
  connected: boolean
  paused: boolean
  takeover?: string
  taskId?: string
  revision: string
  hostAvailable: boolean
  canVisit: boolean
  sites: { name: string; url: string }[]
}

type Props = {
  bot: Bot
  state: Snapshot
  task?: Message
  resolveTask: (id: string) => Message | undefined
  suggestion?: Message['computer']
  close: () => void
  shared: () => void
  review?: (file: File) => void
  insert?: (taskId: string, result: string) => void
  action: Action
}
type Operation = 'assign' | 'unassign' | 'visit' | 'pause' | 'resume'
const api = '/api/computer/bot'
const suggested = {
  youtube: 'https://www.youtube.com/',
  studio: 'https://studio.youtube.com/',
  drive: 'https://drive.google.com/',
  docs: 'https://docs.google.com/',
  gmail: 'https://mail.google.com/',
  canva: 'https://www.canva.com/',
  github: 'https://github.com/',
  notion: 'https://www.notion.so/',
  wikipedia: 'https://www.wikipedia.org/',
}
const handback =
  'I’ve handed the computer back. Continue the original task from my update. Ask to review a screen if you need visual evidence.'

// Keep the proof from a confirmed pause in this page only. A panel dismissal
// should not force handback to regain control. Never put it in browser storage,
// a URL or a GET response. The worker still checks the session and revision.
const privateControls = new Map<string, { csrf: string; id: string; revision: string; proof: string }>()
function retainControl(desktop: Desktop, csrf: string): Desktop {
  const { botId, id, revision, takeover } = desktop
  const saved = privateControls.get(botId)
  if (desktop.paused && desktop.connected && id) {
    if (takeover) {
      privateControls.set(botId, { csrf, id, revision, proof: takeover })
      return desktop
    }
    if (saved && saved.csrf === csrf && saved.id === id && saved.revision === revision)
      return { ...desktop, takeover: saved.proof }
  }
  privateControls.delete(botId)
  return desktop
}

// Catch common accidental pastes locally, before the hand-back or chat POST.
// This isn't a guarantee that arbitrary text contains no private information.
function resemblesLogin(text: string) {
  return (
    /^(?:\d[ -]?){4,8}$/.test(text.trim()) ||
    /\b(?:code|otp|pin)\b\s*(?:[:=]|\bis\b)?\s*\d{3}/i.test(text) ||
    /\b(?:password|passcode|secret|api[ _-]?key|token|cookie)\b\s*(?:[:=]|\bis\b)\s*\S/i.test(text) ||
    /\bbearer\s+\S|\b(?:sk|ghp|github_pat)[_-][\w-]{8,}/i.test(text)
  )
}

function PrivateHandoff({ id, resume, control }: { id?: string; resume: () => void; control?: () => void }) {
  const [copied, change] = useState<'done' | 'error'>()
  async function copyId() {
    if (!id) return
    try {
      await navigator.clipboard.writeText(id)
      change('done')
    } catch {
      change('error')
    }
  }
  return (
    <section className="ca-box bc-handoff" aria-label="Private sign-in">
      <div className="bc-lock" role="status">
        <ShieldCheck size={21} />
        <div>
          <b>RGOS access paused</b>
          <p>Bot actions and shared previews are locked until you hand back.</p>
        </div>
      </div>
      {control && (
        <div className="bc-private">
          <b>Use the main screen here</b>
          <p>
            Your private RGOS host relays the screen and keyboard to Orgo. Use a trusted host and verify the
            site address before signing in. Nothing you type here goes into chat.
          </p>
          <button className="pill primary" onClick={control}>
            <Hand size={15} /> Open private control
          </button>
          <small>Requires a running Linux desktop. You can also sign in directly in Orgo below.</small>
        </div>
      )}
      <ol>
        <li>
          <b>Find this computer in Orgo</b>
          {id && (
            <div className="bc-machine">
              <code>{id}</code>
              <button className="icon" aria-label="Copy computer ID" onClick={() => void copyId()}>
                {copied === 'done' ? <Check size={16} /> : <Copy size={16} />}
              </button>
            </div>
          )}
          {copied && (
            <small role="status">
              {copied === 'done' ? 'ID copied.' : 'Select the ID above to copy it.'}
            </small>
          )}
          <a className="ca-link" target="_blank" rel="noreferrer" href="https://www.orgo.ai/start">
            Open Orgo dashboard <ArrowUpRight size={15} />
          </a>
        </li>
        <li>
          <b>Sign in privately</b>
          <p>
            In the dashboard, choose <strong>Click to take over</strong>. Verify the sign-in page before
            typing. Keep passwords and codes out of chat.
          </p>
        </li>
        <li>
          <b>Return when ready</b>
          <p>Close sensitive screens and release control in Orgo first.</p>
          <button className="pill primary" onClick={resume}>
            Hand back
          </button>
        </li>
      </ol>
    </section>
  )
}

export default function BotComputer({
  bot,
  state,
  task: candidate,
  resolveTask,
  suggestion,
  close,
  shared,
  review,
  insert,
  action,
}: Props) {
  const [desktop, setDesktop] = useState<Desktop>()
  const [problem, report] = useState('')
  const [notice, inform] = useState('')
  const [busy, setBusy] = useState(false)
  const [controls, setControls] = useState(false)
  const [live, setLive] = useState<'watch' | 'control'>()
  const leaveLive = useCallback(() => setLive(undefined), [])
  const [login, showLogin] = useState(suggestion === 'login')
  const [operation, confirm] = useState<Operation>()
  const [id, setId] = useState('')
  const [useSession, changeSource] = useState(false)
  const [site, select] = useState(
    suggestion && suggestion !== 'screen' && suggestion !== 'login' ? suggested[suggestion] : '',
  )
  const [note, write] = useState('')
  const [continueTask, setContinue] = useState(false)
  const privateNote = continueTask && resemblesLogin(note)
  const [guide, setGuide] = useState<Guide>()
  const [anchor, setAnchor] = useState(candidate?.id)
  const [requestId] = useState(() => crypto.randomUUID())
  const currentId = desktop?.paused ? desktop.taskId : anchor
  const task = currentId ? resolveTask(currentId) : undefined
  const taskAvailable = !!task && task.id === currentId
  const firstReviewer = reviewers(bot, state)[0]
  const activeGuide = guide && guide.taskId === currentId && guide.machine === desktop?.id ? guide : undefined
  const canGuide = taskAvailable && firstReviewer && desktop?.id && desktop.connected
  function start() {
    if (!firstReviewer || !task || !taskAvailable || !desktop?.id || !desktop.canVisit) return
    begin()
    setGuide(startGuide(task, desktop.id, firstReviewer))
    setControls(true)
  }
  const secret = useRef<HTMLInputElement>(null)
  const [refresh, check] = useState(0)
  const host = !state.remote || state.ownerComputer === true
  const session = useSession || !desktop?.hostAvailable
  const destination = site ? desktop?.sites?.find((s) => s.url === site) : desktop?.sites?.[0]
  const detail = useRef<HTMLDivElement>(null)
  const endpoint = api + '?botId=' + encodeURIComponent(bot.id)
  useEffect(() => {
    const controller = new AbortController()
    request<Desktop>(endpoint, undefined, undefined, controller.signal)
      .then((d) => {
        if (!controller.signal.aborted) setDesktop(retainControl(d, state.csrf))
      })
      .catch((e) => {
        if (!controller.signal.aborted) report(failure(e))
      })
    return () => controller.abort()
  }, [endpoint, refresh, state.csrf])
  useEffect(() => {
    if (operation || (notice && !desktop?.paused) || problem) detail.current?.focus()
  }, [operation, notice, problem, desktop?.paused])
  function begin(next?: Operation) {
    setControls(false)
    report('')
    inform('')
    if (next !== 'resume') {
      setContinue(false)
      write('')
    }
    confirm(next)
  }
  function reload() {
    begin()
    setDesktop(undefined)
    check((r) => r + 1)
  }
  async function apply(resumeGuide = false) {
    if (!desktop || !operation || busy || !host) return
    if (resumeGuide && (operation !== 'resume' || continueTask || !canGuide)) return
    const resume = operation === 'resume' && continueTask
    if (resume && (!taskAvailable || privateNote)) return
    const payload = {
      botId: bot.id,
      revision: desktop.revision,
      action: operation,
      confirmed: true,
      ...(operation === 'assign' && { id: id.trim(), ...(session && { key: secret.current?.value.trim() }) }),
      ...(operation === 'visit' && { url: destination?.url }),
      ...(operation === 'pause' && taskAvailable && { taskId: currentId }),
    }
    setBusy(true)
    report('')
    inform('')
    if (secret.current) secret.current.value = ''
    let applied = false
    try {
      const next = await request<Desktop>(api, payload, state.csrf)
      setDesktop(retainControl(next, state.csrf))
      if (operation === 'pause' || operation === 'resume') showLogin(false)
      applied = true
      begin()
      setId('')
      if (resumeGuide && task && firstReviewer && desktop.id) {
        setAnchor(task.id)
        if (next.id !== desktop.id || !next.canVisit || next.paused || !next.connected) {
          setGuide(undefined)
          inform('Computer handed back. Check that the assigned desktop is running before reviewing it.')
          return
        }
        setGuide(advance(activeGuide ?? startGuide(task, desktop.id, firstReviewer), 'handback'))
        setControls(true)
        return
      }
      if (operation !== 'pause') setGuide(undefined)
      if (resume && task) {
        await action({
          type: 'send',
          threadId: task.threadId,
          replyTo: task.id,
          text: handback + (note.trim() ? '\n\n' + note.trim() : ''),
          requestId,
        })
        close()
      } else
        inform(
          {
            assign: 'Computer assigned.',
            pause: 'RGOS screen updates and visits are locked.',
            resume: 'Computer handed back. No message sent.',
            unassign: 'Assignment removed. The computer and billing are unchanged.',
            visit: 'Launch requested. Check the main screen to see what opened.',
          }[operation],
        )
    } catch (e) {
      confirm(undefined)
      report(
        (applied
          ? 'Computer handed back. Check the chat before retrying your message. '
          : operation === 'visit'
            ? 'Check the computer before trying again. '
            : '') + failure(e),
      )
    } finally {
      setBusy(false)
    }
  }
  const setup = desktop && !desktop.paused && (!desktop.assigned || !desktop.connected)
  if (host && desktop && live && (live === 'watch' ? !desktop.paused : desktop.paused && desktop.takeover))
    return (
      <LiveDisplay
        botId={bot.id}
        name={bot.name}
        csrf={state.csrf}
        revision={desktop.revision}
        takeover={live === 'control' ? desktop.takeover : undefined}
        close={leaveLive}
        proceed={() => {
          leaveLive()
          begin(live === 'watch' ? 'pause' : 'resume')
        }}
      />
    )
  return (
    <Panel title="Bot computer" description={bot.name + ' · Orgo'} close={close} locked={busy}>
      <div className="bc-body">
        {desktop ? (
          <>
            <div className="bc-head">
              <Monitor size={18} />
              <div>
                <strong>
                  {desktop.name || (desktop.assigned ? bot.name + '’s computer' : 'No computer assigned')}
                </strong>
                {desktop.assigned && (
                  <small>
                    {desktop.paused ? 'Paused' : desktop.state} ·{' '}
                    {desktop.source === 'session' ? 'Session key' : 'Host key'}
                  </small>
                )}
              </div>
              {!operation && !controls && (
                <button className="icon" aria-label="Check computer status" onClick={reload}>
                  <RefreshCw size={16} />
                </button>
              )}
            </div>
            {desktop.id && !controls && (!desktop.paused || operation || !host) && (
              <small className="bc-id">{desktop.id}</small>
            )}
            {!host && <p>Manage this computer and take over from the RGOS host.</p>}
            {host && setup && (
              <div className="ca-box">
                <b>{desktop.assigned ? 'Reconnect this computer' : 'Assign an existing computer'}</b>
                <p>Use a different Orgo computer for each bot. RGOS won’t create or start one.</p>
                {!operation && (
                  <div className="bc-onboarding">
                    <b>New to Orgo?</b>
                    <p>
                      Sign up and review pricing in Orgo first. If you choose to rent a computer, create a
                      Linux desktop and copy its computer ID.
                    </p>
                    <a className="ca-link" href="https://www.orgo.ai/start" target="_blank" rel="noreferrer">
                      Get started with Orgo <ArrowUpRight size={15} />
                    </a>
                    <p>
                      Restrict a key to that computer. Choose Computers read and Control read for preview. Add
                      Control write only for reviewed visits and steps.
                    </p>
                    <a
                      className="ca-link"
                      href="https://www.orgo.ai/api-keys"
                      target="_blank"
                      rel="noreferrer"
                    >
                      Manage Orgo keys <ArrowUpRight size={15} />
                    </a>
                  </div>
                )}
                <label className="ca-input">
                  Orgo computer ID
                  <input
                    placeholder="Computer UUID"
                    autoComplete="off"
                    value={id}
                    onChange={(e) => setId(e.currentTarget.value)}
                    disabled={!!operation}
                  />
                </label>
                {desktop.hostAvailable && (
                  <label className="ca-check">
                    <input
                      type="checkbox"
                      checked={useSession}
                      onChange={(e) => changeSource(e.currentTarget.checked)}
                      disabled={!!operation}
                    />
                    Use a temporary key instead of the host key
                  </label>
                )}
                {session && (
                  <label className="ca-input">
                    Restricted Orgo key
                    <input
                      type="password"
                      ref={secret}
                      autoComplete="new-password"
                      spellCheck={false}
                      readOnly={!!operation}
                      placeholder="This host session only"
                    />
                    <small>
                      Use Computers read and Control read for previews. The key stays in host memory until
                      removal or restart.
                    </small>
                  </label>
                )}
                {!operation && (
                  <button className="pill primary" disabled={!id.trim()} onClick={() => begin('assign')}>
                    Review assignment
                  </button>
                )}
              </div>
            )}
            {!operation && desktop.paused && host && (
              <PrivateHandoff
                id={desktop.id}
                resume={() => begin('resume')}
                control={desktop.takeover ? () => setLive('control') : undefined}
              />
            )}
            {!operation &&
              desktop.assigned &&
              !desktop.paused &&
              desktop.connected &&
              (login && host ? (
                <div className="ca-box bc-login">
                  <b>
                    <Hand size={17} /> {bot.name} requested a takeover
                  </b>
                  <p>Pause bot access before signing in privately. Nothing has been paused yet.</p>
                  <div className="ca-actions">
                    <button className="pill primary" onClick={() => begin('pause')}>
                      Take over
                    </button>
                    <button className="pill" onClick={() => showLogin(false)}>
                      Show computer controls
                    </button>
                  </div>
                </div>
              ) : controls && host ? (
                anchor && !taskAvailable ? (
                  <div className="ca-box">
                    <p role="alert">
                      The selected request is no longer available. Reopen the computer from a current task.
                    </p>
                    <button className="pill" onClick={() => setControls(false)}>
                      Back to computer
                    </button>
                  </div>
                ) : (
                  <BotSteps
                    key={desktop.revision}
                    bot={bot}
                    state={state}
                    revision={desktop.revision}
                    task={taskAvailable ? task : undefined}
                    guide={activeGuide}
                    update={setGuide}
                    insert={insert}
                    back={() => {
                      setControls(false)
                      setGuide(undefined)
                    }}
                    takeOver={() => begin('pause')}
                    lock={setBusy}
                  />
                )
              ) : (
                <div className="ca-box">
                  {host && (
                    <div className="ca-actions">
                      {desktop.canVisit && canGuide && (
                        <button className="pill primary" onClick={start}>
                          <Sparkles size={15} /> Guide this task
                        </button>
                      )}
                      {desktop.canVisit && (
                        <button className="pill" onClick={() => setLive('watch')}>
                          <Monitor size={15} /> Watch live
                        </button>
                      )}
                      <button
                        className={desktop.canVisit && canGuide ? 'pill' : 'pill primary'}
                        onClick={() => begin('pause')}
                      >
                        Take over
                      </button>
                      {desktop.canVisit && (
                        <button
                          className="pill"
                          onClick={() => {
                            begin()
                            setGuide(undefined)
                            setControls(true)
                          }}
                        >
                          Review a screen step
                        </button>
                      )}
                    </div>
                  )}
                  {host && desktop.canVisit && (
                    <small>
                      {canGuide
                        ? 'Guide a task with a series of reviewed screens, or mark a step yourself.'
                        : 'Pick a target on the screen to review one step.'}{' '}
                      Each action needs your approval. For private sign-in, take over first.
                    </small>
                  )}
                  <ComputerPreview
                    status={{ ...desktop, configured: true }}
                    label={bot.name + ' computer screen'}
                    endpoint={
                      api +
                      '/screen?' +
                      new URLSearchParams({ botId: bot.id, revision: desktop.revision }) +
                      '&screen='
                    }
                    review={host ? review : undefined}
                  />
                  {host && desktop.state === 'running' && (
                    <small>
                      Pause updates to review one frame with a bot. Use an empty draft and an allowed vision
                      model. Never share a sign-in screen.
                    </small>
                  )}
                </div>
              ))}
            {!login &&
              !controls &&
              !operation &&
              host &&
              desktop.canVisit &&
              !desktop.paused &&
              destination && (
                <div className="ca-box">
                  <label className="ca-input">
                    Open on the main screen
                    <select value={destination.url} onChange={(e) => select(e.currentTarget.value)}>
                      {desktop.sites.map((s) => (
                        <option key={s.url} value={s.url}>
                          {s.name}
                        </option>
                      ))}
                    </select>
                  </label>
                  <button className="pill" onClick={() => begin('visit')}>
                    Review visit
                  </button>
                </div>
              )}
            <div ref={detail} tabIndex={-1} className="bc-confirm">
              {operation && (
                <div className="ca-box">
                  {operation === 'assign' && (
                    <>
                      <b>Assign to {bot.name}?</b>
                      <small>{id.trim()}</small>
                      <p>
                        Only this bot can use the assignment. Paired devices can view the screen. Existing
                        logins stay on the computer.
                      </p>
                    </>
                  )}
                  {operation === 'unassign' && (
                    <>
                      <b>Remove this assignment?</b>
                      <p>
                        Other bots could then be assigned this computer. Remove private files and sign out in
                        Orgo first. Billing continues.
                      </p>
                    </>
                  )}
                  {operation === 'visit' && (
                    <>
                      <b>
                        Open {destination?.name} for {bot.name}?
                      </b>
                      <p>{destination?.url}</p>
                      <small>
                        Requires Control write. Runs a fixed browser launch on this Linux desktop. The site
                        can use its existing login. Check the screen after opening.
                      </small>
                    </>
                  )}
                  {operation === 'pause' && (
                    <>
                      <b>Pause RGOS access?</b>
                      <p>
                        Ends live viewing and blocks new bot visits and captures. You can then control the
                        screen privately here or in Orgo. Other tasks can continue.
                      </p>
                      {taskAvailable && task && (
                        <>
                          <small>You can return to this request after signing in.</small>
                          <blockquote>{task.text}</blockquote>
                        </>
                      )}
                    </>
                  )}
                  {operation === 'resume' && (
                    <>
                      <b>Allow screen previews and reviewed visits again?</b>
                      <p>Close private screens in Orgo first. Paired devices can view the computer again.</p>
                      {desktop.taskId && !taskAvailable && (
                        <p>
                          The original request is unavailable. You can hand back without sending a message.
                        </p>
                      )}
                      {taskAvailable && task && (
                        <>
                          <label className="ca-check">
                            <input
                              type="checkbox"
                              checked={continueTask}
                              onChange={(e) => setContinue(e.currentTarget.checked)}
                              disabled={busy}
                            />
                            Continue this task with {bot.name} in chat
                          </label>
                          <blockquote>{task.text}</blockquote>
                          {canGuide && !continueTask && (
                            <div className="bc-guide-result">
                              <strong>
                                <Sparkles size={16} /> Continue on the computer
                              </strong>
                              <small>
                                Unlock and show a fresh screen for this task. You choose whether to share it
                                with a model. No chat message will be sent.
                              </small>
                              <button
                                className="pill primary"
                                disabled={busy}
                                onClick={() => void apply(true)}
                              >
                                Hand back to guide
                              </button>
                            </div>
                          )}
                          {continueTask && (
                            <>
                              <p>{handback}</p>
                              <label className="ca-input">
                                Optional progress update
                                <textarea
                                  maxLength={1000}
                                  rows={3}
                                  autoComplete="off"
                                  spellCheck={false}
                                  aria-invalid={privateNote}
                                  value={note}
                                  onChange={(e) => write(e.currentTarget.value)}
                                  disabled={busy}
                                  placeholder="What changed? Leave out passwords and codes."
                                />
                              </label>
                              {privateNote && (
                                <p className="ca-error" role="alert">
                                  Remove the possible password, key or sign-in code before continuing.
                                </p>
                              )}
                              <small>
                                Sends the reply above and your update to {bot.name} using{' '}
                                {bot.order.map((model) => names[model]).join(' → ')}. No screenshot is
                                attached.
                              </small>
                            </>
                          )}
                        </>
                      )}
                    </>
                  )}
                  <div className="ca-actions">
                    <button
                      className={
                        operation === 'resume' && canGuide && !continueTask ? 'pill' : 'pill primary'
                      }
                      disabled={
                        busy || (operation === 'resume' && continueTask && (!taskAvailable || privateNote))
                      }
                      onClick={() => void apply()}
                    >
                      {busy
                        ? 'Working…'
                        : {
                            assign: 'Confirm assignment',
                            unassign: 'Confirm removal',
                            pause: 'Pause and take over',
                            resume: continueTask ? 'Hand back and continue' : 'Confirm hand-back',
                            visit: 'Approve visit',
                          }[operation]}
                    </button>
                    <button className="pill" disabled={busy} onClick={() => begin()}>
                      Cancel
                    </button>
                  </div>
                </div>
              )}
              {problem && (
                <p role="alert" className="ca-error">
                  {problem} <button onClick={reload}>Check status</button>
                </p>
              )}
              {notice && !desktop.paused && (
                <p role="status" className="ca-note">
                  {notice}
                </p>
              )}
            </div>
            {!controls && !operation && host && desktop.assigned && !desktop.paused && (
              <button className="ca-link" onClick={() => begin('unassign')}>
                Remove assignment
              </button>
            )}
          </>
        ) : problem ? (
          <p role="alert">
            {problem}{' '}
            <button className="pill" onClick={reload}>
              Try again
            </button>
          </p>
        ) : (
          <p role="status">Checking computer…</p>
        )}
        {!controls && !operation && (
          <button className="ca-link" onClick={shared}>
            Shared computer settings
          </button>
        )}
      </div>
    </Panel>
  )
}
