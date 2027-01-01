import { PostizCard } from './postiz-card'
import { ApprovalCard } from './approval-card'
import { memo, useEffect, useState, type MouseEvent, type RefObject } from 'react'
import { Menu } from '@base-ui/react/menu'
import {
  Check,
  ChevronDown,
  ChevronRight,
  Columns2,
  EyeOff,
  History,
  ListChecks,
  LoaderCircle,
  Mail,
  MoreHorizontal,
  PencilLine,
  Reply,
  RotateCw,
  ScanEye,
  Settings2,
  SmilePlus,
  Users,
} from 'lucide-react'
import {
  names,
  type Action,
  type Bot,
  type Message,
  type Model,
  type QuoteRange,
  type Run,
  type Snapshot,
  type Thread,
} from './client'
import type { MessageFocus } from './chat'
import type { Outbound } from './outbox'
import { Answer } from './answer'
import { AppRequest, type AppChoice } from './app-request'
import { ChatAvatar } from './chat-avatar'
import { Avatar, Popup, ProviderLogo } from './marks'
import { fileSize, SharedFiles } from './media'
import { Mentions } from './mentions'
import { UsingComputer } from './own-computer'
import { isPage, pageTitle } from './page-model'
import { normalizedText } from './passage'
import { Working } from './progress'
import { QuestionButton } from './questions'
import { MessageReactions } from './reactions'

export function labelDate(time: number) {
  const date = new Date(time),
    today = new Date()
  if (date.toDateString() === today.toDateString()) return 'Today'
  today.setDate(today.getDate() - 1)
  return date.toDateString() === today.toDateString()
    ? 'Yesterday'
    : date.toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })
}
export function clock(time: number) {
  return new Date(time).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
}
function Day({ label, at }: { label: string; at: number }) {
  return (
    <div className="day">
      <time title={label} dateTime={new Date(at).toISOString()}>
        {clock(at)}
      </time>
    </div>
  )
}
export function WorkUpdate({ message, day, cont }: { message: Message; day?: string; cont: boolean }) {
  return (
    <div className={cont ? 'turn continuation' : 'turn'}>
      {day && <Day label={day} at={message.createdAt} />}
      <article className="theirs work-update" title={clock(message.createdAt)}>
        <div className="bubble">
          <div className="msg">
            <Answer text={message.text} sender={message.botId ?? undefined} />
          </div>
        </div>
      </article>
    </div>
  )
}
// Where a message sits against the one above it.
export function spacing(message: { createdAt: number; answeredAt?: number; botId: string | null }, before?: Message) {
  const at = message.answeredAt ?? message.createdAt
  const prior = before?.answeredAt ?? before?.createdAt
  const separate =
    prior === undefined ||
    labelDate(prior) !== labelDate(at) ||
    at - prior > 60 * 60 * 1000
  return {
    day: separate ? labelDate(at) : undefined,
    cont: !separate && before?.botId === message.botId && at - prior < 180000,
  }
}
export function repliable(message?: Message, run?: Run) {
  return (
    message?.status === 'done' &&
    !!message.text.trim() &&
    run?.status === 'done' &&
    !run.retiredSource &&
    !run.excluded &&
    !run.recallBlocked
  )
}
function highlight(text: string, pattern?: RegExp) {
  const match = pattern?.exec(text)
  if (!match) return text
  return (
    <>
      {text.slice(0, match.index)}
      <mark>{match[0]}</mark>
      {text.slice(match.index + match[0].length)}
    </>
  )
}

// A source that can no longer be quoted arrives here as undefined.
export function Quote({
  source,
  composing = false,
  range,
  answerRun,
  bots,
  open,
}: {
  source?: Message
  composing?: boolean
  range?: QuoteRange
  answerRun?: string
  bots: Bot[]
  open: (id: string) => void
}) {
  if (!source)
    return (
      <span className="reply-missing" role="status">
        {composing
          ? 'Message unavailable for reply. Remove it or choose another.'
          : 'Original message unavailable'}
      </span>
    )
  const author = source.botId ? (bots.find((bot) => bot.id === source.botId)?.name ?? 'Bot') : 'You'
  return (
    <button
      type="button"
      className="reply-quote"
      data-passage={range ? true : undefined}
      title="Jump to quoted message"
      aria-label={'Jump to quoted message from ' + author}
      onClick={() => open(source.id)}
    >
      <strong>{composing ? 'Replying to ' + (source.botId ? author : 'yourself') : author}</strong>
      {answerRun && source.clarification?.answeredBy === answerRun ? (
        <span className="question-summary">
          {source.clarification.questions.map((item, i) => (
            <span key={i} className="question-summary">
              {i + 1}. {item.question}
            </span>
          ))}
        </span>
      ) : (
        <span>
          {range
            ? '“' +
              normalizedText(source.text)
                .slice(...range)
                .slice(0, 200) +
              '”'
            : source.text.slice(0, 200)}
        </span>
      )}
    </button>
  )
}

// Everything a turn can ask of its chat. The object never changes, so typing
// or a reply elsewhere cannot make a finished message draw itself again.
export type TurnHandlers = {
  action: Action
  act: (type: string, runId: string, excluded?: boolean) => Promise<void>
  select: (id: string, focus?: MessageFocus) => void
  press: (bubble: HTMLElement, message: Message) => void
  keepSelection: (control: HTMLElement, message: Message) => void
  showActions: (event: MouseEvent<HTMLDivElement>, message: Message) => void
  confirmRemoval: (message: Message) => void
  reviewAnswers: (runId: string) => void
  inspect: (runId: string) => void
  openBoard: () => void
  openFiles: (id?: string) => void
  openPage: (id: string) => void
  expandPage: (id: string, open: boolean) => void
  closeReactions: () => void
  openApps: (choice?: AppChoice) => void
  openQuestion: (message: Message) => void
  reviewMail: (id: string) => void
  connect: (to?: Model) => void
  sendAgain: (runId: string) => void
  reply: (id: string) => void
}
type Props = {
  message: Message
  before?: Message
  day?: string
  cont: boolean
  run?: Run
  bots: Bot[]
  providers: Snapshot['providers']
  group: boolean
  threadId: string
  outsider: boolean
  connected: boolean
  // Other messages this one refers to.
  request?: Message
  excludedSource?: Message
  original?: Message
  quotedSource?: Message
  evidence?: Message[]
  answer?: string
  related?: Thread[]
  last: boolean
  // Send again, only on the last failed answer of a task.
  again: boolean
  resendBusy: boolean
  focus?: MessageFocus
  anchor?: RefObject<HTMLElement | null>
  expanded: boolean
  reacting: boolean
  copied: boolean
  pending: boolean
  quiet: boolean
  appsBusy: boolean
  quickMenu: ReturnType<typeof Menu.createHandle<{ message: Message; compact: boolean }>>
  messageMenu: ReturnType<typeof Menu.createHandle<Message>>
  on: TurnHandlers
}

// Lists such as the quoted evidence are collected on every pass. Compare what
// is in them.
function same(previous: Props, next: Props) {
  return (Object.keys(next) as (keyof Props)[]).every((key) => {
    const a = previous[key],
      b = next[key]
    if (Object.is(a, b)) return true
    if (key !== 'evidence' && key !== 'related') return false
    const [from, to] = [a as unknown[] | undefined, b as unknown[] | undefined]
    return !!from && !!to && from.length === to.length && from.every((item, i) => item === to[i])
  })
}

export const Turn = memo(function Turn({
  message: m,
  before,
  day,
  cont,
  run,
  bots,
  providers,
  group,
  threadId,
  outsider,
  connected,
  request,
  excludedSource,
  original,
  quotedSource,
  evidence,
  answer,
  related,
  last,
  again,
  resendBusy,
  focus,
  anchor,
  expanded,
  reacting,
  copied,
  pending,
  quiet,
  appsBusy,
  quickMenu,
  messageMenu,
  on,
}: Props) {
  const own = !m.botId
  const bot = bots.find((b) => b.id === m.botId)
  const plan = run?.comparison
  const summary = plan?.final === m.id
  const recipient = run?.imageProvider ?? 'chatgpt'
  const available = run?.visual ? providers[recipient].ready : connected
  const provider = run?.visual
    ? recipient
    : (m.provider ?? (summary ? plan?.writer : plan?.answers.find((a) => a.id === m.id)?.model))
  const detail = plan || (m.route && m.route.length > 1)
  const typing = m.status === 'working'
  const peer = bots.find((b) => b.id === (m.handoffTo ?? m.handoffFrom))
  // Another bot asked this one for something. Its own chat says who asked, not
  // what was said, and the answer reads like any other message here.
  // The asking bot, and its task, may be gone by now.
  const received = !group && (run ? run.threadId !== threadId : !!(m.handoffTo || m.handoffFrom))
  const routed =
    !received &&
    !!(
      peer ||
      (bot && (group || outsider)) ||
      m.formerBotName ||
      (bot && before?.handoffFrom && before.botId !== m.botId)
    )
  const showRoute = !typing && !own && routed && (!cont || !!peer || !!before?.handoffTo)
  const pause = m.status === 'paused' && run?.status === 'paused'
  const selected = !!focus
  const document = isPage(m, request)
  const inline = expanded || !!focus?.pattern
  const compact = document && !inline
  const quoted = own && m.context?.length === 1
  const replyable = repliable(m, run)
  const mailable = !group && !own && last && run?.threadId === threadId && replyable
  if (received && m.handoffTo)
    return (
      <div className="turn" key={m.id}>
        {day && <Day label={day} at={m.createdAt} />}
        <details
          className="teammate-message"
          key={selected ? 'found' : 'closed'}
          open={selected || undefined}
          ref={anchor as RefObject<HTMLDetailsElement> | undefined}
          tabIndex={selected ? -1 : undefined}
          aria-current={selected ? 'location' : undefined}
        >
          <summary className="message-route" title={clock(m.createdAt)}>
            Message from
            {bot && <Avatar bot={bot} size={16} />}
            <bdi>{bot?.name ?? m.formerBotName ?? 'Bot'}</bdi>
          </summary>
          <div className="msg">{selected ? highlight(m.text, focus.pattern) : m.text}</div>
        </details>
      </div>
    )
  return (
    <div className={'turn' + (cont && !showRoute ? ' continuation' : '')} key={m.id}>
      {day && <Day label={day} at={m.answeredAt ?? m.createdAt} />}
      {showRoute && (
        <div className="message-route">
          Message from
          {bot && <Avatar bot={bot} size={16} />}
          <bdi>{bot?.name ?? m.formerBotName ?? 'Bot'}</bdi>
          {peer && (
            <>
              to
              <Avatar bot={peer} size={16} />
              <bdi>{peer.name}</bdi>
            </>
          )}
        </div>
      )}
      <article
        className={
          own ? 'mine' : typing ? 'theirs is-typing' : compact ? 'theirs is-page' : 'theirs'
        }
        title={typing ? undefined : clock(m.answeredAt ?? m.createdAt)}
        ref={anchor}
        aria-current={selected ? 'location' : undefined}
        tabIndex={selected ? -1 : undefined}
      >
        <div
          className="bubble"
          onPointerDown={(e) => on.press(e.currentTarget, m)}
          onClick={(e) => on.showActions(e, m)}
          onContextMenu={(e) => on.showActions(e, m)}
        >
          {m.botRemoval && (
            <button type="button" className="pill" onClick={() => on.confirmRemoval(m)}>
              Delete {m.botRemoval.name}
            </button>
          )}
          {original && (
            <button
              className="receipt original-request"
              onClick={() => on.select(original.threadId, { id: original.id })}
            >
              <History size={13} />
              View previous request
            </button>
          )}
          {own && plan && (
            <button
              className="receipt original-request compare-open"
              aria-label="Compare answers"
              onClick={() => on.reviewAnswers(m.runId)}
            >
              <Columns2 size={14} /> Compare {plan.models.length} answers{' '}
              <ChevronRight size={13} />
            </button>
          )}
          {provider && !typing && detail && (
            <button
              className="receipt"
              onClick={() => on.inspect(m.runId)}
              title={names[provider] + ' · Task activity'}
              aria-label={
                m.route && m.route.length > 1
                  ? 'Models used'
                  : 'Task activity · ' + names[provider]
              }
            >
              {m.route && m.route.length > 1 ? (
                m.route.map((id) => names[id]).join(' → ')
              ) : (
                <>
                  <ProviderLogo id={provider} size={13} />
                  {summary && 'Synthesis · '}
                  {names[provider]}
                </>
              )}
              <ChevronRight size={12} />
            </button>
          )}
          {quoted && (
            <Quote
              source={quotedSource}
              range={m.quoteRange}
              answerRun={m.runId}
              bots={bots}
              open={(id) => on.select(threadId, { id })}
            />
          )}
          {own && run?.boardTask && (
            <div className="recall-status project-receipt">
              <ListChecks size={14} />
              <button onClick={on.openBoard}>Team tasks</button>
              <span>
                {run.boardTask.sync === 'synced'
                  ? run.status === 'done'
                    ? 'Sent for review'
                    : 'Marked blocked'
                  : run.boardTask.sync === 'check' ||
                      ['done', 'stopped', 'error'].includes(run.status)
                    ? 'Check task status'
                    : run.status === 'paused'
                      ? 'Paused'
                      : run.boardTask.started
                        ? 'Working'
                        : 'Checking assignment'}
              </span>
            </div>
          )}
          {run?.visual && m.attachments?.length ? (
            <div className="recall-status">
              <ScanEye size={14} />
              Image request · {names[recipient]} only
            </div>
          ) : null}
          {!!m.attachments?.length && (
            <SharedFiles
              items={m.attachments}
              preview={quiet ? on.openFiles : undefined}
            />
          )}
          {document && (
            <div className="page-tile">
              <button
                type="button"
                className="chat-page-card"
                aria-label={'Open page · ' + pageTitle(m.text)}
                title={pageTitle(m.text)}
                onClick={() => on.openPage(m.id)}
              >
                <span className="page-glyph" aria-hidden="true" />
                <span>
                  <strong dir="auto">{pageTitle(m.text)}</strong>
                  <small>Page · {fileSize(new Blob([m.text]).size)}</small>
                </span>
              </button>
              <button
                type="button"
                className="icon"
                aria-label={inline ? 'Collapse page in chat' : 'Read page in chat'}
                title={inline ? 'Collapse page in chat' : 'Read page in chat'}
                aria-expanded={inline}
                disabled={!!(selected && focus?.pattern)}
                onClick={() => on.expandPage(m.id, !inline)}
              >
                <ChevronDown size={15} />
              </button>
            </div>
          )}
          {typing && m.progress?.phase === 'computer' ? (
            <UsingComputer
              message={m}
              name={bot?.name ?? 'A bot'}
              stop={() => void on.act('stop', m.runId)}
              resume={() => on.action({ type: 'continueComputer', runId: m.runId })}
            />
          ) : typing ? (
            <Working bot={bot} />
          ) : compact ? null : (
            <div className="msg">
              {pause && run.retiredSource ? (
                'This task used an earlier shared source. Stop it and start a new request.'
              ) : pause &&
                m.text === 'No subscription available. Check your accounts or resume later.' ? (
                (plan || run?.visual) && provider ? (
                  providers[provider].ready ? (
                    'Resume to retry ' + names[provider] + '.'
                  ) : (
                    'Connect ' + names[provider] + ' and resume for this answer.'
                  )
                ) : connected ? (
                  'Subscription connected. Resume to get a reply.'
                ) : (
                  'Connect a subscription so ' + (bot?.name || 'your bot') + ' can reply.'
                )
              ) : !own && m.status === 'done' ? (
                <Answer
                  sender={m.botId ?? undefined}
                  text={
                    m.handoffTo && peer && m.text.startsWith('@' + peer.name + ' ') && !selected
                      ? m.text.slice(peer.name.length + 2)
                      : m.text
                  }
                  pattern={selected ? focus?.pattern : undefined}
                />
              ) : selected ? (
                highlight(m.text, focus.pattern)
              ) : own ? (
                <Mentions text={m.text} />
              ) : (
                m.text
              )}
            </div>
          )}
          {m.avatarReview && (
            <ChatAvatar plan={m.avatarReview} id={m.id} action={on.action} bots={bots} />
          )}
          {m.status === 'done' && (
            <MessageReactions
              message={m}
              bots={bots}
              action={on.action}
              open={reacting}
              close={on.closeReactions}
            />
          )}
          {!own && m.postiz && <PostizCard message={m} action={on.action} />}
          {!own && m.approval && <ApprovalCard message={m} action={on.action} />}
          {!group && !own && m.appRequest && replyable && (
            <AppRequest
              slug={m.appRequest}
              messageId={m.id}
              disabled={appsBusy}
              open={on.openApps}
            />
          )}
          {m.clarification && replyable && (
            <QuestionButton
              answer={answer}
              message={m}
              open={() => on.openQuestion(m)}
            />
          )}
          {m.draftState && mailable && (
            <button className="recall-link" onClick={() => on.reviewMail(m.id)}>
              <Mail size={14} />
              {m.draftState === 'saved'
                ? 'Gmail draft saved'
                : m.draftState === 'saving'
                  ? 'Saving draft…'
                  : 'Check Gmail draft'}
              <ChevronRight size={13} />
            </button>
          )}
          {!quoted && m.status === 'done' && !!evidence?.length && (
            <Popup
              className="recall-link"
              variant="recall-sources"
              label="Earlier messages in context"
              align="start"
              button={
                <>
                  <History size={14} />
                  {evidence.length} earlier {evidence.length === 1 ? 'message' : 'messages'}
                  <ChevronDown size={13} />
                </>
              }
            >
              <div className="recall-title">Earlier messages shared with the bot</div>
              {evidence.map((source) => (
                <Menu.Item key={source.id} onClick={() => on.select(threadId, { id: source.id })}>
                  <span>
                    <small>
                      {labelDate(source.createdAt)} · {clock(source.createdAt)}
                    </small>
                    <span>{source.text}</span>
                  </span>
                  <ChevronRight size={14} />
                </Menu.Item>
              ))}
            </Popup>
          )}
          {pause && (
            <div className="ops">
              {!run.retiredSource && !available && (
                <button
                  className="pill primary"
                  onClick={() => on.connect(run.visual ? recipient : undefined)}
                >
                  {run.visual ? 'Connect ' + names[recipient] : 'Connect subscription'}
                </button>
              )}
              {!run.retiredSource && (
                <button
                  className={'pill' + (available ? ' primary' : '')}
                  disabled={run.visual && !available}
                  onClick={() => void on.act('resume', run.id)}
                >
                  {run.visual ? 'Resume image with ' + names[recipient] : 'Resume'}
                </button>
              )}
              <button className="pill" onClick={() => void on.act('stop', run.id)}>
                Stop
              </button>
            </div>
          )}
          {again && (
            <div className="ops">
              <button
                className="pill"
                disabled={resendBusy}
                onClick={() => on.sendAgain(m.runId)}
              >
                <RotateCw size={15} />
                Send again
              </button>
            </div>
          )}
        </div>
        {!typing && (m.text || m.attachments?.length) && (
          <>
            <div className="message-controls">
              <Menu.Trigger
                handle={quickMenu}
                payload={{ message: m, compact: false }}
                id={'quick-' + m.id}
                className="icon"
                title="React"
                aria-label="React"
              >
                <SmilePlus size={15} />
              </Menu.Trigger>
              <button
                className="icon"
                disabled={!replyable || pending}
                title="Reply"
                aria-label="Reply"
                onClick={() => on.reply(m.id)}
              >
                <Reply size={15} />
              </button>
              <Menu.Trigger
                handle={quickMenu}
                payload={{ message: m, compact: true }}
                className="icon"
                title="More"
                aria-label="More message options"
              >
                {copied ? <Check size={15} /> : <MoreHorizontal size={15} />}
              </Menu.Trigger>
            </div>
            <Menu.Trigger
              handle={messageMenu}
              payload={m}
              onPointerDownCapture={(e) => on.keepSelection(e.currentTarget, m)}
              className="icon message-tools"
              id={'tools-' + m.id}
              title="Message actions"
              aria-label={copied ? 'Copied' : 'Message actions'}
            >
              {copied ? <Check size={16} /> : <Settings2 size={16} />}
            </Menu.Trigger>
          </>
        )}
      </article>
      {last && run?.recallBlocked && (
        <div className="recall-status">
          <EyeOff size={13} />
          {run.retiredSource
            ? 'Earlier shared content stays out of recall'
            : 'A source exchange is excluded from recall'}
          {excludedSource && excludedSource.threadId === threadId && (
            <button onClick={() => on.select(threadId, { id: excludedSource.id })}>
              Show source
            </button>
          )}
        </div>
      )}
      {last && run?.excluded && (
        <div className="recall-status" role="status">
          <EyeOff size={13} /> Exchange excluded from recall
          {!run.retiredSource && ['done', 'stopped', 'error'].includes(run.status) && (
            <button onClick={() => void on.act('setRecall', m.runId, false)}>Restore</button>
          )}
        </div>
      )}
      {related?.map((other) => (
        <button className="handoff" key={other.id} onClick={() => on.select(other.id)}>
          <Users size={14} />
          Open {other.title}
          <ChevronRight size={14} />
        </button>
      ))}
    </div>
  )
}, same)

// Most messages arrive within a second. Say nothing unless one is slow.
function Sending({ files, uploaded }: { files: number; uploaded: number }) {
  const [slow, notice] = useState(false)
  useEffect(() => {
    const timer = setTimeout(() => notice(true), 1200)
    return () => clearTimeout(timer)
  }, [])
  if (!slow) return null
  return (
    <div className="out-status" role="status">
      <LoaderCircle size={13} className="spin" />
      {uploaded < files ? 'Sending ' + uploaded + ' of ' + files + ' files…' : 'Sending…'}
    </div>
  )
}
// A sent message, shown until the server's own copy of it arrives.
export function OutboundTurn({
  row,
  before,
  follows,
  bots,
  quoted,
  open,
  retry,
  edit,
}: {
  row: Outbound
  before?: Message
  // Sent straight after another message that is still on its way.
  follows: boolean
  bots: Bot[]
  quoted?: Message
  open: (id: string) => void
  retry: () => void
  edit: () => void
}) {
  const { draft, at, error, uploaded } = row
  const { day, cont } = follows
    ? { day: undefined, cont: true }
    : spacing({ createdAt: at, botId: null }, before)
  const files = draft.files ?? []
  return (
    <div className={'turn' + (cont ? ' continuation' : '')}>
      {day && <Day label={day} at={at} />}
      <article className="mine" title={clock(at)} aria-busy={!error}>
        <div className="bubble">
          {draft.comparison && (
            <span className="receipt original-request">
              <Columns2 size={14} /> Compare {draft.comparison.models.length} answers
            </span>
          )}
          {draft.replyTo && <Quote source={quoted} range={draft.quoteRange} bots={bots} open={open} />}
          {files.slice(0, 4).map(({ key, file }) => (
            <div className="out-file" key={key}>
              <span>{file.name}</span>
              <small>{fileSize(file.size)}</small>
            </div>
          ))}
          {files.length > 4 && <div className="out-file">and {files.length - 4} more files</div>}
          <div className="msg">
            <Mentions text={draft.text.trim()} />
          </div>
        </div>
      </article>
      {error ? (
        <div className="out-status out-failed" role="alert">
          <span>Not sent. {error}</span>
          <button className="pill" onClick={retry}>
            <RotateCw size={14} />
            Send again
          </button>
          <button className="pill" onClick={edit}>
            <PencilLine size={14} />
            Edit
          </button>
        </div>
      ) : (
        <Sending files={files.length} uploaded={uploaded} />
      )}
    </div>
  )
}
