import {
  lazy,
  Suspense,
  Fragment,
  memo,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type ComponentType,
} from 'react'
import { Marked, type MarkedToken, type Token, type Tokens } from 'marked'
import { Check, Copy, ExternalLink, Square, SquareCheck } from 'lucide-react'
import { Panel } from './panels'
import './answer.css'
import { AppTile } from './app-icons'
import { Mentions } from './mentions'
// Keep the underlying text readable if a lazy chunk has expired or can't load offline.
const ColoredCode = lazy<ComponentType<{ source: string; lang: string }>>(() =>
  import('./rich-code')
    .then((m) => ({ default: m.ColoredCode }))
    .catch(() => ({ default: ({ source }: { source: string; lang: string }) => source })),
)
const Diagram = lazy<ComponentType<{ source: string }>>(() =>
  import('./rich-code').then((m) => ({ default: m.Diagram })).catch(() => ({ default: () => null })),
)
const Formula = lazy<ComponentType<{ source: string; raw: string; block: boolean }>>(() =>
  import('./formula').catch(() => ({
    default: ({ raw }: { raw: string; source: string; block: boolean }) => raw,
  })),
)

// Tokenize inside Markdown so escaped TeX survives but fences, code spans
// and literal link destinations remain untouched. Avoid pairing prices.
const markdown = new Marked({
  gfm: true,
  extensions: [
    {
      name: 'formula',
      level: 'inline',
      start(src) {
        return src.search(/\$|\\[([]/)
      },
      tokenizer(src) {
        const pair = src.startsWith('$$')
          ? ['$$', '$$']
          : src.startsWith('\\[')
            ? ['\\[', '\\]']
            : src.startsWith('\\(')
              ? ['\\(', '\\)']
              : src.startsWith('$')
                ? ['$', '$']
                : null
        if (!pair) return
        const block = pair[0] === '$$' || pair[0] === '\\['
        const end = src.slice(0, 1810).indexOf(pair[1], pair[0].length)
        if (end < 0) return
        const expr = src.slice(pair[0].length, end)
        if (
          !expr.trim() ||
          expr.length > 1800 ||
          (!block && expr.includes('\n')) ||
          (pair[0] === '$' && (/(^\s|\s$|^\d+[,.\d]*$)/.test(expr) || /\d/.test(src[end + 1] ?? '')))
        )
          return
        return { type: 'formula', raw: src.slice(0, end + pair[1].length), text: expr, block }
      },
    },
  ],
})
function fileKind(url: URL) {
  if (url.protocol !== 'https:' || url.port) return
  if (url.hostname === 'drive.google.com') return ['drive', 'Google Drive']
  if (url.hostname !== 'docs.google.com') return
  const kind = url.pathname.split('/')[1]
  if (kind === 'document') return ['docs', 'Google Docs']
  if (kind === 'spreadsheets') return ['sheets', 'Google Sheets']
  if (kind === 'presentation') return ['slides', 'Google Slides']
  if (kind === 'forms') return ['docs', 'Google Forms']
}

// Only the reviewed URL can become an anchor. Never pass a model-supplied
// string to an HTML renderer, a resource attribute or a navigation API.
function externalURL(href: string) {
  if (!/^https?:\/\/[^/]/i.test(href) || /[\s\\\p{Cc}\u202a-\u202e\u2066-\u2069]/u.test(href)) return
  try {
    const url = new URL(href)
    if (url.hostname && !url.username && !url.password) return url
  } catch {
    // Incomplete destinations stay plain text.
  }
}

function ReviewLink({ url, close }: { url: URL; close: () => void }) {
  return (
    <Panel title="Open external link?" close={close}>
      <div className="answer-review">
        <p>Check the destination before leaving RGOS.</p>
        <div className="answer-address" dir="ltr">
          <strong>{url.host}</strong>
          <code>{url.href}</code>
        </div>
        {url.protocol === 'http:' && <p className="answer-insecure">This address uses unencrypted HTTP.</p>}
        <div className="answer-actions">
          <button className="pill" type="button" onClick={close}>
            Cancel
          </button>
          <a
            className="pill primary"
            href={url.href}
            target="_blank"
            rel="noopener noreferrer"
            referrerPolicy="no-referrer"
            onClick={close}
          >
            Open link <ExternalLink size={14} />
          </a>
        </div>
      </div>
    </Panel>
  )
}

function CodeBlock({ token, children }: { token: Tokens.Code; children: ReactNode }) {
  const [status, setStatus] = useState('')
  const timer = useRef<number>(undefined)
  useEffect(() => () => clearTimeout(timer.current), [])
  async function copy() {
    try {
      await navigator.clipboard.writeText(token.text)
      setStatus('Copied')
    } catch {
      setStatus('Select the code to copy it manually.')
    }
    clearTimeout(timer.current)
    timer.current = window.setTimeout(() => setStatus(''), 3000)
  }
  const lang = token.lang?.match(/^[\w+.#-]{1,32}(?=\s|$)/)?.[0]
  return (
    <div className="answer-code">
      <div className="answer-tools">
        <span>{lang || 'Code'}</span>
        <button type="button" onClick={copy}>
          {status === 'Copied' ? (
            <>
              <Check size={14} /> Copied
            </>
          ) : (
            <>
              <Copy size={14} /> Copy code
            </>
          )}
        </button>
      </div>
      {status && status !== 'Copied' && <p role="status">{status}</p>}
      {lang?.toLowerCase() === 'mermaid' && typeof children === 'string' && (
        <Suspense fallback={null}>
          <Diagram source={token.text} />
        </Suspense>
      )}
      <pre tabIndex={0} aria-label={lang ? lang + ' code' : 'Code'}>
        <code>
          {lang && lang !== 'mermaid' && typeof children === 'string' ? (
            <Suspense fallback={children}>
              <ColoredCode lang={lang} source={children} />
            </Suspense>
          ) : (
            children
          )}
        </code>
      </pre>
    </div>
  )
}

type Props = { text: string; pattern?: RegExp; sender?: string }
function format({ text, pattern, sender }: Props, review: (url: URL) => void) {
  // Search uses the original Markdown. If syntax or a hidden destination was
  // matched, expose the matching source block so the chat still has its mark.
  let found = false
  function literal(value: string) {
    const hit = !found && pattern?.exec(value)
    if (!hit) return value
    found = true
    return (
      <>
        {value.slice(0, hit.index)}
        <mark>{hit[0]}</mark>
        {value.slice(hit.index + hit[0].length)}
      </>
    )
  }

  let count = 0,
    equations = 0
  function nodes(tokens: Token[], depth = 0, inLink = false): ReactNode {
    if (depth > 40) throw Error('Nested answer')
    return tokens.map((t, i) => {
      if (++count > 8192) throw Error('Large answer')
      const block =
        t.type === 'formula' && !inLink && ++equations <= 64 && !pattern?.test(t.raw) ? (
          <Suspense fallback={t.raw}>
            <Formula raw={t.raw} source={t.text as string} block={!!t.block} />
          </Suspense>
        ) : t.type === 'formula' ? (
          literal(t.raw)
        ) : (
          render(t as MarkedToken, depth, inLink)
        )
      const source = depth === 0 && !found && pattern?.test(t.raw)
      return (
        <Fragment key={i}>{source ? <div className="answer-source">{literal(t.raw)}</div> : block}</Fragment>
      )
    })
  }
  function render(t: MarkedToken, depth: number, inLink: boolean): ReactNode {
    const children = (tokens: Token[]) => nodes(tokens, depth + 1, inLink)
    switch (t.type) {
      case 'text':
        return t.tokens?.length ? (
          children(t.tokens)
        ) : sender && !inLink && !pattern ? (
          <Mentions sender={sender} text={t.text} />
        ) : (
          literal(t.text)
        )
      case 'escape':
        return literal(t.text)
      case 'html':
        return literal(t.raw)
      case 'space':
      case 'def':
        return null
      case 'br':
        return <br />
      case 'hr':
        return <hr />
      case 'paragraph':
        return <p>{children(t.tokens)}</p>
      case 'strong':
        return <strong>{children(t.tokens)}</strong>
      case 'em':
        return <em>{children(t.tokens)}</em>
      case 'del':
        return <del>{children(t.tokens)}</del>
      case 'blockquote':
        return <blockquote>{children(t.tokens)}</blockquote>
      case 'heading': {
        const Heading = (['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] as const)[t.depth - 1]
        return <Heading>{children(t.tokens)}</Heading>
      }
      case 'list':
        return t.ordered ? (
          <ol start={t.start === '' ? undefined : t.start}>{children(t.items)}</ol>
        ) : (
          <ul>{children(t.items)}</ul>
        )
      case 'list_item':
        return <li className={t.task ? 'answer-task' : undefined}>{children(t.tokens)}</li>
      case 'checkbox': {
        const Icon = t.checked ? SquareCheck : Square
        return (
          <span role="img" aria-label={t.checked ? 'Completed' : 'Incomplete'}>
            <Icon size={15} />
          </span>
        )
      }
      case 'code':
        return <CodeBlock token={t}>{literal(t.text)}</CodeBlock>
      case 'codespan':
        return <code>{literal(t.text)}</code>
      case 'image':
        return <span className="answer-alt">{literal(t.text || 'Image omitted')}</span>
      case 'link': {
        const url = !inLink && externalURL(t.href)
        const kind = url && fileKind(url)
        const label =
          kind && t.text === t.href
            ? kind[1]
            : t.text.trim()
              ? nodes(t.tokens, depth + 1, true)
              : literal(url ? url.host : t.text)
        return url ? (
          <button
            type="button"
            className="answer-link"
            title={'Review link to ' + url.host}
            onClick={() => review(url)}
          >
            {kind && <AppTile slug={kind[0]} />}
            {label}
            <ExternalLink size={12} />
          </button>
        ) : (
          label
        )
      }
      case 'table': {
        function cell(c: Tokens.TableCell, i: number) {
          const Cell = c.header ? 'th' : 'td'
          return (
            <Cell key={i} scope={c.header ? 'col' : undefined} style={{ textAlign: c.align ?? 'start' }}>
              {children(c.tokens)}
            </Cell>
          )
        }
        return (
          <div className="answer-table" role="region" aria-label="Table" tabIndex={0}>
            <table>
              <thead>
                <tr>{t.header.map(cell)}</tr>
              </thead>
              <tbody>
                {t.rows.map((row, i) => (
                  <tr key={i}>{row.map(cell)}</tr>
                ))}
              </tbody>
            </table>
          </div>
        )
      }
    }
  }
  try {
    if (text.length <= 64000) {
      const formatted = nodes(markdown.lexer(text))
      if (found || !pattern?.test(text)) return formatted
    }
  } catch {
    // Keep unusually large or deeply nested responses readable.
    found = false
  }
  return <div className="answer-source">{literal(text)}</div>
}

export const Answer = memo(function Answer({ text, pattern, sender }: Props) {
  const [url, review] = useState<URL>()
  const body = useMemo(() => format({ text, pattern, sender }, review), [text, pattern, sender])
  return (
    <div className="answer">
      {body}
      {url && <ReviewLink url={url} close={() => review(undefined)} />}
    </div>
  )
})
