import { useEffect, useRef, useState } from 'react'
import {
  ArrowLeft,
  ArrowUpRight,
  Check,
  ChevronRight,
  Copy,
  KeyRound,
  LockKeyhole,
  Monitor,
  RefreshCw,
  Search,
  ShieldCheck,
  Terminal,
  X,
} from 'lucide-react'
import { Overlay, ProviderLogo, ProviderTile } from './marks'
import { names, request, failure, type Model, type Snapshot } from './client'
import { lastAttempt } from './provider-outcome'
import { ComputerPreview, type ComputerStatus as Status } from './ComputerPreview'
import { AppMatches, ComposioEntry, Integrations, type Toolkit } from './integrations'
import './connections.css'

type Client = Model | 'computer'
export type Destination = Client | 'integrations' | 'bland_ai' | 'recallai'
type ProviderInfo = {
  id: Model
  client: string
  installed: boolean
  managed: boolean
  enabled: boolean
  needsModel: boolean
  model: string
  installUrl: string
}
type BrowserSignIn = {
  provider: Model
  phase: 'checking' | 'browser' | 'verifying' | 'connected' | 'failed' | 'cancelled'
  ticket: string
  error?: string
}
function pending(signIn?: BrowserSignIn) {
  return !!signIn && ['checking', 'browser', 'verifying'].includes(signIn.phase)
}
type Accounts = {
  signIn?: BrowserSignIn
  canLaunch: boolean
  providers: ProviderInfo[]
  message?: string
  command?: string
}
type Machine = {
  id: string
  name: string
  state: string
  diskGB?: number
  ramGB?: number
}
const clients: Record<Model, string> = {
  chatgpt: 'Codex',
  claude: 'Claude Code',
  grok: 'Grok Build',
  gemini: 'Antigravity',
}
const planChecks: Record<Model, { note: string; url: string }> = {
  chatgpt: {
    note: 'Codex can use existing credits after your limit, even with auto-reload off. Check your balance and workspace spending limit.',
    url: 'https://help.openai.com/en/articles/12642688-chatgpt-rate-card-for-plus-pro-and-business',
  },
  gemini: {
    note: 'Standard Workspace alone does not include Antigravity. Check your model quota and turn off AI credit overages.',
    url: 'https://antigravity.google/docs/plans/',
  },
  claude: {
    note: 'Claude may charge usage credits for third-party tools. Confirm your plan covers this use of Claude Code with credits disabled.',
    url: 'https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account',
  },
  grok: {
    note: 'This connects Grok Build. Your Grok Bot workspace stays separate. Block additional usage and prepaid credit spending.',
    url: 'https://docs.grok.com/build/agents-window/models-and-pricing',
  },
}
const catalog: Client[] = ['chatgpt', 'claude', 'gemini', 'grok', 'computer']
const titles = { ...names, computer: 'Orgo' }
const tabs = ['All', 'Subscriptions', 'Computers', 'Connected']
function Icon({ id }: { id: Client }) {
  return id === 'computer' ? <Monitor size={14} /> : <ProviderLogo id={id} size={14} />
}
function Intro({ id, children }: { id: Client; children: React.ReactNode }) {
  return (
    <div className="ca-intro">
      <ProviderTile id={id} />
      <div>
        <h2>{titles[id]}</h2>
        <p>{children}</p>
      </div>
    </div>
  )
}
export function Connections({
  state,
  start,
  close,
  refresh,
}: {
  state: Snapshot
  start?: Destination
  close: () => void
  refresh: () => Promise<void>
}) {
  const [page, go] = useState<Client | 'integrations' | undefined>(
    start === 'bland_ai' || start === 'recallai' ? 'integrations' : start,
  )
  const [selectedApp, selectApp] = useState<Toolkit>()
  const [directory, setDirectory] = useState<{ catalog?: { total: number }; csrf?: string }>()
  const appCount = directory?.catalog?.total
  const [filter, setFilter] = useState(0)
  const [query, search] = useState(
    start === 'bland_ai' ? 'Bland AI' : start === 'recallai' ? 'Recall.ai' : '',
  )
  const [account, setAccounts] = useState<Accounts>()
  const [computer, setComputer] = useState<Status>()
  const [error, report] = useState('')
  const [compError, problem] = useState('')
  const [loading, check] = useState(true)
  function retry() {
    check(true)
    report('')
    problem('')
    load()
  }
  function load() {
    void Promise.all([
      request<Accounts>('/api/subscriptions')
        .then(setAccounts)
        .catch((e) => report(failure(e))),
      request<Status>('/api/computer')
        .then(setComputer)
        .catch((e) => problem(failure(e))),
    ]).finally(() => check(false))
  }
  useEffect(load, [])
  // Saving a Mac connection restarts the worker. Refresh the local catalog
  // token when returning to search, even before the next state update.
  useEffect(() => {
    if (page) return
    const controller = new AbortController()
    void request<{ catalog?: { total: number }; csrf?: string }>(
      '/api/integrations',
      undefined,
      undefined,
      controller.signal,
    )
      .then((data) => {
        if (!controller.signal.aborted) setDirectory(data)
      })
      .catch(() => {})
    return () => controller.abort()
  }, [page, state.csrf])
  const ticket = pending(account?.signIn) ? account?.signIn?.ticket : undefined
  const [delayed, setDelayed] = useState(false)
  useEffect(() => {
    if (!ticket) return
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout>
    let failures = 0
    async function watch() {
      try {
        const next = await request<Accounts>('/api/subscriptions', undefined, undefined, abort.signal)
        if (abort.signal.aborted) return
        setDelayed(false)
        failures = 0
        setAccounts((prev) => (prev?.signIn?.ticket === ticket && pending(prev?.signIn) ? next : prev))
        if (!pending(next.signIn)) {
          void refresh()
          return
        }
      } catch {
        if (abort.signal.aborted) return
        if (++failures >= 2) setDelayed(true)
      }
      timer = setTimeout(watch, 1200)
    }
    timer = setTimeout(watch, 650)
    return () => {
      clearTimeout(timer)
      abort.abort()
    }
  }, [refresh, ticket])
  const linked = (id: Client) => (id === 'computer' ? !!computer?.configured : !!state.providers[id].ready)
  const connected = catalog.filter(linked)
  const info = account?.providers.find((p) => p.id === page)
  const results = catalog.filter((id) => {
    if (
      (filter === 3 && !linked(id)) ||
      (filter === 1 && id === 'computer') ||
      (filter === 2 && id !== 'computer')
    )
      return false
    const terms =
      id === 'computer'
        ? 'shared computer cloud desktop orgo'
        : names[id] +
          ' ' +
          clients[id] +
          ' subscription ' +
          (id === 'chatgpt' ? 'OpenAI' : id === 'gemini' ? 'Google' : id === 'grok' ? 'xAI' : 'Anthropic')
    return terms.toLowerCase().includes(query.trim().toLowerCase())
  })
  const err = page === 'computer' ? compError : error
  const appQuery = query.trim().toLowerCase() === 'composio' ? '' : query.trim()
  if (page === 'integrations')
    return (
      <Overlay close={close} label="Connect apps" variant="connect">
        <Integrations
          csrf={state.csrf}
          initialSearch={appQuery}
          initialApp={selectedApp}
          initialConnected={filter === 3}
          back={() => {
            selectApp(undefined)
            go(undefined)
          }}
          close={close}
        />
      </Overlay>
    )
  return (
    <Overlay close={close} label="Connect apps" variant="connect">
      <div className="ca-shell">
        <div className="ca-top">
          {page && (
            <button className="ca-back" onClick={() => go(undefined)}>
              <ArrowLeft size={17} />
              Connect apps
            </button>
          )}
          <button className="icon" aria-label="Close dialog" onClick={close}>
            <X size={20} />
          </button>
        </div>
        <div className="ca-scroll" key={page || 'index'}>
          {delayed && ticket && (
            <p className="ca-error" role="alert">
              Reconnecting to your Mac to check sign-in…
            </p>
          )}
          {!page ? (
            <>
              <div className="ca-heading">
                <h2>Connect apps</h2>
                <button onClick={() => setFilter(3)} className="ca-count">
                  <span>
                    {connected.slice(0, 4).map((id) => (
                      <i key={id}>
                        <Icon id={id} />
                      </i>
                    ))}
                  </span>
                  Connections <ChevronRight size={15} />
                </button>
              </div>
              <label className="ca-search">
                <Search size={16} />
                <input
                  type="search"
                  placeholder="Search apps, subscriptions, computers…"
                  aria-label="Search apps"
                  maxLength={128}
                  autoComplete="off"
                  value={query}
                  onChange={(e) => search(e.target.value)}
                />
              </label>
              <div className="ca-tabs">
                {tabs.map((t, i) => (
                  <button key={t} aria-pressed={filter === i} onClick={() => setFilter(i)}>
                    {t}
                  </button>
                ))}
              </div>
              {(filter === 0 || filter === 3) && (
                <ComposioEntry
                  total={appCount}
                  query={appQuery}
                  connected={filter === 3}
                  open={() => go('integrations')}
                />
              )}
              {!!results.length && results.some((id) => id !== 'computer') && <h3>Model subscriptions</h3>}
              {results.map((id) => {
                const active = linked(id)
                const item = account?.providers.find((p) => p.id === id)
                const attempt =
                  id !== 'computer' && (active || item?.enabled)
                    ? lastAttempt(state.providers[id])
                    : undefined
                const detail =
                  ticket && account?.signIn?.provider === id
                    ? 'Finishing sign-in on this Mac…'
                    : id === 'computer'
                      ? computer?.legacy
                        ? 'Old saved key · review on host'
                        : active
                          ? (computer?.managed === 'memory' ? 'This session only · ' : 'Shared desktop · ') +
                            computer?.state
                          : 'Connect an existing cloud computer'
                      : state.providers[id].quotaHold
                        ? 'Usage limit · skipped on new tasks'
                        : active
                          ? 'Signed in with ' + clients[id]
                          : item?.enabled
                            ? 'Check ' + clients[id] + ' sign-in'
                            : clients[id] +
                              ' · ' +
                              (item ? (item.installed ? 'Installed' : 'Install required') : 'Subscription')
                return (
                  <div key={id}>
                    {id === 'computer' && <h3>Shared computer</h3>}
                    <button
                      className="ca-row"
                      onClick={() => go(id)}
                      aria-label={(active ? 'Manage ' : 'Connect ') + titles[id]}
                      aria-description={
                        attempt ? detail + '. Last attempt · ' + attempt.label + ', ' + attempt.time : detail
                      }
                    >
                      <ProviderTile id={id} />
                      <span>
                        <b>{titles[id]}</b>
                        <small>{detail}</small>
                        {attempt && (
                          <small className="ca-activity" title={attempt.time}>
                            Last attempt · {attempt.label}
                          </small>
                        )}
                      </span>
                      <span className={'ca-cta' + (active ? ' active' : '')}>
                        {active ? (
                          <>
                            <Check size={14} />
                            Manage
                          </>
                        ) : (
                          'Connect'
                        )}
                      </span>
                    </button>
                  </div>
                )
              })}
              {filter === 0 && !!appCount && (
                <AppMatches
                  csrf={directory?.csrf ?? state.csrf}
                  query={appQuery}
                  open={(app) => {
                    selectApp(app)
                    go('integrations')
                  }}
                  all={() => go('integrations')}
                />
              )}
              {!results.length && (
                <div className="ca-empty">
                  {query
                    ? appCount && filter === 0
                      ? ''
                      : 'No matching subscriptions or computers'
                    : 'No connections yet for subscriptions or computers'}
                  <button
                    className="pill"
                    onClick={() => {
                      setFilter(0)
                      search('')
                    }}
                  >
                    Show all apps
                  </button>
                </div>
              )}
              {(error || compError) && (
                <div className="ca-error" role="alert">
                  Some connections are unavailable. <button onClick={retry}>Retry</button>
                </div>
              )}
            </>
          ) : page === 'computer' && computer ? (
            <ComputerSetup status={computer} csrf={state.csrf} update={setComputer} remote={state.remote} />
          ) : page !== 'computer' && account && info ? (
            <Subscription
              key={info.id}
              info={info}
              account={account}
              state={state}
              onSave={async (data) => {
                setAccounts(data)
                await refresh()
              }}
            />
          ) : (
            <div className="ca-empty">
              {loading ? 'Checking connection…' : err || 'Connection details unavailable.'}
              {!loading && (
                <button className="pill" onClick={retry}>
                  Retry
                </button>
              )}
            </div>
          )}
        </div>
      </div>
    </Overlay>
  )
}

function PlanRules({ id }: { id: Model }) {
  return (
    <a className="ca-plan" href={planChecks[id].url} target="_blank" rel="noopener noreferrer">
      Check plan rules <ArrowUpRight size={13} />
    </a>
  )
}

function Subscription({
  info,
  account,
  state,
  onSave,
}: {
  info: ProviderInfo
  account: Accounts
  state: Snapshot
  onSave: (a: Accounts) => Promise<void>
}) {
  const { id } = info
  const [model, setModel] = useState(info.model || '')
  const [confirmed, confirm] = useState(false)
  const [working, work] = useState('')
  const [message, note] = useState('')
  const [error, report] = useState('')
  const [cmd, command] = useState('')
  const [copied, copy] = useState(false)
  const [method, setMethod] = useState<'device' | 'browser'>('device')
  const alert = useRef<HTMLParagraphElement>(null)
  useEffect(() => {
    if (error) alert.current?.scrollIntoView({ block: 'nearest' })
  }, [error])
  const ready = state.providers[id].ready
  const native = account.canLaunch && info.installed && !state.remote && (id === 'chatgpt' || id === 'claude')
  const signIn = account.signIn?.provider === id ? account.signIn : undefined
  const running = pending(signIn)
  const [disconnected, setDisconnected] = useState(false)
  const fresh = disconnected || signIn?.phase === 'failed'
  const other = !signIn && pending(account.signIn) ? account.signIn?.provider : undefined
  const attempt = lastAttempt(state.providers[id])
  const hold = state.providers[id].quotaHold
  async function send(action: string, selected = method) {
    work(action)
    report('')
    note('')
    copy(false)
    try {
      if (action === 'check' && !info.enabled) {
        const current = await request<Accounts>('/api/subscriptions')
        if (!current.providers.find((p) => p.id === id)?.installed)
          report('Client not found yet. Check the installation on the RGOS host.')
        await onSave(current)
        return
      }
      const data = await request<Accounts>(
        '/api/subscriptions',
        {
          provider: id,
          action,
          ...(id === 'chatgpt' && (action === 'login' || action === 'prepare') ? { method: selected } : {}),
          ...(action === 'connect' ? { confirmed, ...(fresh && { fresh: true }) } : {}),
          ...(action === 'cancelSignIn' ? { ticket: signIn?.ticket } : {}),
          ...(action === 'enable' ? { confirmed, model: model.trim() } : {}),
          ...(action === 'releaseQuota' ? { since: hold?.since } : {}),
        },
        state.csrf,
      )
      if (action === 'disable') setDisconnected(true)
      if (data.command) command(data.command)
      if (action === 'disable' || action === 'enable' || action === 'connect') {
        command('')
        confirm(false)
      }
      await onSave(data)
      note(action === 'check' ? 'Sign-in checked. No task was sent.' : data.message || '')
    } catch (e) {
      report(failure(e))
    } finally {
      work('')
    }
  }
  return (
    <>
      <Intro id={id}>
        {ready
          ? 'Signed in with ' + clients[id]
          : running
            ? 'Sign-in in progress'
            : clients[id] +
              ' · ' +
              (info.enabled ? 'Sign-in required' : info.installed ? 'Ready to set up' : 'Client required')}
      </Intro>
      {(info.enabled || info.managed || ready) && (
        <section className="ca-configured" aria-labelledby="ca-model-label">
          <span id="ca-model-label">Configured model</span>
          <PlanRules id={id} />
          <b>{info.needsModel ? info.model || 'No model selected' : 'Official client default'}</b>
        </section>
      )}
      {(info.enabled || ready) && (
        <div className="ca-attempt">
          <span>Last {names[id]} attempt across all bots</span>
          {attempt ? (
            <div>
              <b>{attempt.label}</b>
              <time dateTime={attempt.iso}>{attempt.time}</time>
            </div>
          ) : (
            <b>No attempts recorded</b>
          )}
          <span>Check usage and billing with {names[id]}.</span>
        </div>
      )}
      {hold && (
        <section className="ca-box ca-hold" aria-label="Usage limit">
          <b>Skipped on new tasks</b>
          <small>Limit reported {new Date(hold.since).toLocaleString()}</small>
          <p>
            All bots skip {names[id]} until you retry. Check your allowance with {names[id]} first. Checking
            sign-in alone won’t restart it.
          </p>
          {state.phoneAlerts !== undefined ? (
            <small>Use the Mac to allow future tasks.</small>
          ) : (
            <button className="pill" disabled={!!working} onClick={() => send('releaseQuota')}>
              <RefreshCw size={15} />
              {working === 'releaseQuota' ? 'Updating…' : 'Allow future tasks'}
            </button>
          )}
          <small>
            To retry a paused request now, choose Resume in chat. A successful retry also clears the limit.
          </small>
        </section>
      )}
      {info.managed ? (
        <div className="ca-box">
          <b>Managed by the host</b>
          <p>{state.providers[id].reason}. Change this connection on the server.</p>
        </div>
      ) : (
        <>
          {!ready && !info.enabled && native && (
            <div className="ca-box ca-browser">
              {running ? (
                <>
                  <b role="status">
                    {signIn?.phase === 'checking'
                      ? 'Checking your existing sign-in…'
                      : signIn?.phase === 'verifying'
                        ? 'Verifying sign-in…'
                        : 'Finish signing in on your Mac'}
                  </b>
                  <p>
                    {signIn?.phase === 'browser'
                      ? 'Complete the ' +
                        (id === 'claude' ? 'Claude Code' : 'OpenAI') +
                        ' sign-in in your default browser. RGOS will connect automatically.'
                      : 'This checks the account without sending a message or starting a task.'}
                  </p>
                  <button className="pill" disabled={!!working} onClick={() => send('cancelSignIn')}>
                    Cancel sign-in
                  </button>
                </>
              ) : other ? (
                <p role="status">
                  Finish or cancel {names[other]} sign-in before connecting {names[id]}.
                </p>
              ) : (
                <>
                  <b>Use your {names[id]} subscription</b>
                  <p>
                    {fresh
                      ? 'Connect again to choose your account in the browser. RGOS will verify the new sign-in.'
                      : 'RGOS checks your private ' +
                        clients[id] +
                        ' profile and opens your browser if you need to sign in.'}
                  </p>
                  <p>
                    {planChecks[id].note} <PlanRules id={id} />
                  </p>
                  {signIn?.phase === 'failed' && (
                    <p className="ca-error" role="alert">
                      {signIn.error || 'Sign-in did not finish. Please try again.'}
                    </p>
                  )}
                  <label className="ca-check">
                    <input
                      type="checkbox"
                      checked={confirmed}
                      disabled={!!working}
                      onChange={(event) => confirm(event.target.checked)}
                    />
                    <span>
                      My plan covers this use. I’ve blocked extra charges, credit spending and automatic
                      top-ups.
                    </span>
                  </label>
                  <button
                    className="pill primary"
                    disabled={!!working || !confirmed}
                    onClick={() => send('connect')}
                  >
                    {working ? 'Checking…' : id === 'claude' ? 'Connect Claude Code' : 'Connect ChatGPT'}{' '}
                    <ArrowUpRight size={16} />
                  </button>
                </>
              )}
            </div>
          )}
          {!ready && !info.enabled && !native && (
            <>
              <div className="ca-box">
                <b>{info.installed ? 'Sign in with ' + clients[id] : 'Install ' + clients[id]}</b>
                {info.installed && id === 'chatgpt' && (
                  <div className="ca-tabs ca-method" role="group" aria-label="Sign-in method">
                    {(['device', 'browser'] as const).map((next) => (
                      <button
                        key={next}
                        aria-pressed={method === next}
                        disabled={!!working}
                        onClick={() => {
                          if (method === next) return
                          setMethod(next)
                          note('')
                          report('')
                          command('')
                          copy(false)
                          if (cmd) void send('prepare', next)
                        }}
                      >
                        {next === 'device' ? 'Device code' : 'Browser'}
                      </button>
                    ))}
                  </div>
                )}
                <p>
                  {!info.installed
                    ? 'Install the official client on the computer running RGOS, then check again.'
                    : id === 'chatgpt'
                      ? method === 'device'
                        ? 'Open the link in Terminal. Enter the code on OpenAI’s page. If needed, enable device code login in ChatGPT security settings.'
                        : 'Finish signing in with ChatGPT in the browser Codex opens on the RGOS host.'
                      : id === 'claude'
                        ? 'Sign in through your browser. If it shows a code, paste it into Claude Code’s Terminal prompt when asked.'
                        : 'Use the official client on the RGOS host. Your password stays with the provider.'}
                </p>
                <div className="ca-actions">
                  {!info.installed ? (
                    <>
                      <a className="pill primary" href={info.installUrl} target="_blank" rel="noreferrer">
                        Get {clients[id]} <ArrowUpRight size={15} />
                      </a>
                      <button disabled={!!working} className="pill" onClick={() => send('check')}>
                        {working ? 'Checking…' : 'Check again'}
                      </button>
                    </>
                  ) : (
                    <>
                      {account.canLaunch && (
                        <button disabled={!!working} className="pill primary" onClick={() => send('login')}>
                          <Terminal size={16} />
                          {working === 'login' ? 'Opening…' : 'Open sign-in'}
                        </button>
                      )}
                      <button
                        disabled={!!working}
                        onClick={() => send('prepare')}
                        className={'pill' + (!account.canLaunch ? ' primary' : '')}
                      >
                        Show command
                      </button>
                    </>
                  )}
                </div>
                {cmd && (
                  <div className="ca-command">
                    <code>{cmd}</code>
                    <button
                      aria-label="Copy command"
                      className="icon"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(cmd)
                          copy(true)
                        } catch {
                          report('Select the command to copy it manually.')
                        }
                      }}
                    >
                      {copied ? <Check /> : <Copy />}
                    </button>
                  </div>
                )}
                {(cmd || info.installed) && (
                  <small>
                    {id === 'chatgpt'
                      ? 'Codex saves this sign-in in your private RGOS profile.'
                      : id === 'claude'
                        ? 'On Mac, Claude Code uses a separate keychain entry for RGOS.'
                        : 'Native clients may share your Mac keychain. A separate macOS account keeps them isolated.'}
                  </small>
                )}
              </div>
              {info.installed && (
                <div className="ca-box">
                  <b>Use my subscription</b>
                  <p>
                    {planChecks[id].note} <PlanRules id={id} />
                  </p>
                  {info.needsModel && (
                    <label className="ca-input">
                      Included {names[id]} model ID
                      <input
                        autoComplete="off"
                        placeholder={id === 'grok' ? 'grok-…' : 'gemini-…'}
                        value={model}
                        onChange={(e) => {
                          setModel(e.target.value)
                          confirm(false)
                        }}
                      />
                    </label>
                  )}
                  <label className="ca-check">
                    <input type="checkbox" checked={confirmed} onChange={(e) => confirm(e.target.checked)} />
                    <span>
                      My plan includes this use. I blocked credit spending, extra charges and automatic
                      top-ups.
                    </span>
                  </label>
                  <button
                    className="pill primary"
                    disabled={!!working || !confirmed || (info.needsModel && !model.trim())}
                    onClick={() => send('enable')}
                  >
                    {working === 'enable' ? 'Verifying…' : 'Verify and connect'}
                  </button>
                  <small>RGOS checks sign-in. Only {names[id]} can confirm billing.</small>
                </div>
              )}
            </>
          )}
          {(info.enabled || ready) && (
            <div className="ca-box">
              <b>{ready ? 'Account access' : 'Check your sign-in'}</b>
              <p>
                {ready
                  ? 'Disconnecting removes access for future tasks. You stay signed in to ' +
                    clients[id] +
                    ' on the host.'
                  : 'Your saved connection is unavailable. Check again or disconnect to start a new sign-in.'}
              </p>
              <div className="ca-actions">
                <button className="pill" onClick={() => send('check')} disabled={!!working}>
                  <RefreshCw size={14} />
                  {working === 'check' ? 'Checking…' : ready ? 'Check sign-in' : 'Check again'}
                </button>
                <button className="pill danger" disabled={!!working} onClick={() => send('disable')}>
                  Disconnect {names[id]}
                </button>
              </div>
            </div>
          )}
        </>
      )}
      {(error || message) && (
        <p ref={alert} role={error ? 'alert' : 'status'} className={error ? 'ca-error' : 'ca-note'}>
          {error || message}
        </p>
      )}
      <div className="ca-foot">
        <ShieldCheck size={15} />
        Only providers in a bot’s model order can receive its requests.
      </div>
    </>
  )
}
function ComputerSetup({
  status,
  csrf,
  update,
  remote,
}: {
  status: Status
  csrf: string
  update: (s: Status) => void
  remote: boolean
}) {
  const [key, setKey] = useState('')
  const [id, setId] = useState('')
  const [mode, setMode] = useState<'list' | 'id'>('id')
  const [machines, list] = useState<Machine[]>()
  const [busy, work] = useState('')
  const [error, report] = useState('')
  const [confirm, ask] = useState<'disconnect' | 'removeLegacy'>()
  const [removed, markRemoved] = useState(false)
  const locked = useRef(false)
  const disconnect = confirm === 'disconnect'
  const removeLegacy = confirm === 'removeLegacy'
  const memory = status.managed === 'memory'
  const feedback = useRef<HTMLParagraphElement>(null)
  const legacyBox = useRef<HTMLElement>(null)
  useEffect(() => {
    if (removeLegacy) legacyBox.current?.scrollIntoView({ block: 'start' })
  }, [removeLegacy])
  useEffect(() => {
    if (error) feedback.current?.scrollIntoView({ block: 'nearest' })
  }, [error])
  async function run(action: string) {
    if (locked.current) return
    locked.current = true
    work(action)
    report('')
    try {
      if (action === 'list') {
        const data = await request<{ computers: Machine[] }>(
          '/api/computer',
          { action, key: key.trim() },
          csrf,
        )
        list(data.computers)
      } else {
        const data = await request<Status>(
          '/api/computer',
          action === 'refresh'
            ? undefined
            : action === 'connect'
              ? { action, key: key.trim(), id: id.trim() }
              : action === 'allowSharedPreview'
                ? { action, id: id.trim(), confirmed: true }
                : { action },
          csrf,
        )
        update(data)
        ask(undefined)
        if (action === 'removeLegacy') {
          markRemoved(true)
          return
        }
        markRemoved(false)
        setKey('')
        setId('')
        list(undefined)
      }
    } catch (e) {
      report(failure(e))
    } finally {
      locked.current = false
      work('')
    }
  }
  const session = (
    <div>
      <b>This session only</b>
      <p id="orgo-session">
        The RGOS host keeps this key in memory until you disconnect or restart the host. Closing this tab
        keeps the connection active.
      </p>
    </div>
  )
  const keep = (
    <p className="ca-note">
      <b>Keep access across restarts</b>
      <br />
      On a Mac, choose <b>RGOS → Connect Orgo…</b> in the menu bar to use Keychain. Finish running work first.
      Saving restarts the RGOS host.
    </p>
  )
  return (
    <>
      <Intro id="computer">
        {status.configured ? 'Shared computer · ' + status.state : 'Connect your shared computer'}
      </Intro>
      {status.legacy ? (
        <section className="ca-box" ref={legacyBox} aria-label="Old saved key">
          <b>Old saved key</b>
          <p>
            An earlier RGOS version saved a key in plain text on this host. RGOS ignores that entry. Removing
            it leaves your current connection and Mac Keychain unchanged.
          </p>
          {removeLegacy && <p>Removal can’t be undone. To invalidate the key itself, revoke it in Orgo.</p>}
          <div className="ca-actions">
            <button
              className="pill danger"
              disabled={!!busy || disconnect}
              onClick={() => (removeLegacy ? run('removeLegacy') : ask('removeLegacy'))}
            >
              {removeLegacy ? 'Confirm removal' : 'Remove saved key'}
            </button>
            {removeLegacy && (
              <button className="pill" disabled={!!busy} onClick={() => ask(undefined)}>
                Cancel
              </button>
            )}
          </div>
        </section>
      ) : status.legacyUnavailable ? (
        <p role="alert" className="ca-error">
          RGOS couldn’t check an older computer settings file and won’t use it. Check its permissions on the
          host. Revoke any old key in Orgo if needed.
        </p>
      ) : removed ? (
        <p className="ca-note" role="status">
          Old saved key removed from this host.
        </p>
      ) : null}
      {status.state === 'locked' ? (
        <section className="ca-box">
          <b>Shared previews locked after recovery</b>
          {remote ? (
            <p>Open Orgo settings on the RGOS host to review shared access.</p>
          ) : (
            <>
              <p>
                The backup left out computer assignments. To keep this computer with one bot, open its chat
                and choose Bot computer.
              </p>
              <p>
                To share this screen with your paired devices, close private pages in Orgo and enter the
                computer ID saved on this host. Approval stays in effect after restart.
              </p>
              <label className="ca-input">
                Shared computer ID
                <input
                  value={id}
                  onChange={(e) => setId(e.currentTarget.value)}
                  autoComplete="off"
                  spellCheck={false}
                  disabled={!!busy}
                  placeholder="Orgo computer UUID"
                />
              </label>
              <button
                className="pill primary"
                disabled={
                  !!busy || !!confirm || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(id.trim())
                }
                onClick={() => run('allowSharedPreview')}
              >
                Allow shared previews
              </button>
            </>
          )}
        </section>
      ) : status.configured ? (
        <>
          <div className="ca-box">
            <b>{status.state === 'running' ? 'Computer online' : 'Computer ' + status.state}</b>
            <p>
              {[
                status.diskGB && status.diskGB + ' GB disk',
                status.ramGB && status.ramGB + ' GB RAM',
                status.screens && status.screens + (status.screens === 1 ? ' screen' : ' screens'),
              ]
                .filter(Boolean)
                .join(' · ')}
            </p>
            {(!busy || busy === 'removeLegacy') && !disconnect && <ComputerPreview status={status} />}
            {memory ? session : <b>Managed by the host</b>}
            <div className="ca-actions">
              <button className="pill" disabled={!!busy || !!confirm} onClick={() => run('refresh')}>
                <RefreshCw size={14} />
                {busy === 'refresh' ? 'Checking…' : 'Check status'}
              </button>
              {memory && (
                <button
                  className="pill danger"
                  disabled={!!busy || removeLegacy}
                  onClick={() => (disconnect ? run('disconnect') : ask('disconnect'))}
                >
                  {disconnect ? 'Confirm disconnect' : 'Disconnect'}
                </button>
              )}
              {disconnect && (
                <button className="pill" disabled={!!busy} onClick={() => ask(undefined)}>
                  Cancel
                </button>
              )}
            </div>
            <small>Read-only previews. Disconnecting leaves the computer and its billing unchanged.</small>
            {!memory && !remote && (
              <small>
                If you used Mac Keychain, choose RGOS → Remove Orgo settings… on the Mac. This restarts the
                host.
              </small>
            )}
          </div>
          {memory && keep}
        </>
      ) : status.managed === 'env' ? (
        <p className="ca-body">Set up Orgo on the host to preview its screen on this device.</p>
      ) : (
        <>
          <p className="ca-body">
            Check status and preview an existing computer. RGOS won’t create, wake or control it.
          </p>
          <div className="ca-box">
            {session}
            <label className="ca-input">
              <span>
                <KeyRound size={15} />
                Orgo API key
              </span>
              <input
                disabled={!!busy}
                type="password"
                aria-describedby="orgo-session"
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                value={key}
                onChange={(e) => {
                  setKey(e.target.value)
                  list(undefined)
                  setId('')
                  report('')
                }}
                placeholder="sk_…"
              />
            </label>
            <a
              className="ca-link"
              href="https://docs.orgo.ai/api-reference/api-keys/manage"
              target="_blank"
              rel="noreferrer"
            >
              How to get a restricted key <ArrowUpRight size={14} />
            </a>
            <div className="ca-tabs">
              {(['id', 'list'] as const).map((m) => (
                <button
                  key={m}
                  disabled={!!busy}
                  aria-pressed={m === mode}
                  onClick={() => {
                    setMode(m)
                    setId('')
                    report('')
                  }}
                >
                  {m === 'id' ? 'Enter ID' : 'Choose from list'}
                </button>
              ))}
            </div>
            {mode === 'list' ? (
              <>
                {!machines ? (
                  <>
                    <p>
                      Use a workspace key. Listing with an account key can create an empty default workspace
                      on a new account.
                    </p>
                    <button
                      className="pill primary"
                      disabled={!key.trim() || !!busy || removeLegacy}
                      onClick={() => run('list')}
                    >
                      {busy === 'list' ? 'Checking…' : 'Find computers'}
                    </button>
                  </>
                ) : !machines.length ? (
                  <p>No computers found. Check the key’s scope or enter the computer ID.</p>
                ) : (
                  <div className="ca-machines">
                    {machines.map((m) => (
                      <button
                        key={m.id}
                        disabled={!!busy}
                        aria-pressed={id === m.id}
                        onClick={() => setId(m.id)}
                      >
                        <Monitor size={18} />
                        <span>
                          {m.name}
                          <small>
                            {m.state}
                            {m.diskGB ? ' · ' + m.diskGB + ' GB' : ''}
                          </small>
                        </span>
                        {id === m.id && <Check size={16} />}
                      </button>
                    ))}
                  </div>
                )}
              </>
            ) : (
              <label className="ca-input">
                Computer ID
                <input
                  disabled={!!busy}
                  value={id}
                  onChange={(e) => setId(e.target.value)}
                  placeholder="Paste the computer UUID"
                  spellCheck={false}
                />
              </label>
            )}
            {(mode === 'id' || !!machines?.length) && (
              <button
                className="pill primary"
                disabled={!key.trim() || !id.trim() || !!busy || removeLegacy}
                onClick={() => run('connect')}
              >
                {busy === 'connect' ? 'Connecting…' : 'Connect computer'}
              </button>
            )}
          </div>
          {keep}
          <div className="ca-foot">
            <LockKeyhole size={14} />
            Use a restricted key with Computers read. For screen previews add Control read, which also grants
            file access. RGOS only requests screens. For the list, add Workspaces read.
          </div>
        </>
      )}
      {error && (
        <p ref={feedback} role="alert" className="ca-error">
          {error}
        </p>
      )}
    </>
  )
}
