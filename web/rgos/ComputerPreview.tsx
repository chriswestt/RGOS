import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from 'react'
import { Dialog } from '@base-ui/react/dialog'
import {
  ArrowUpRight,
  Eye,
  EyeOff,
  Maximize2,
  Minus,
  Monitor,
  Pause,
  Play,
  Plus,
  RefreshCw,
  X,
} from 'lucide-react'
import { type Computer, failure } from './client'
import './computer-preview.css'

export type ComputerStatus = Computer & {
  hourly?: boolean
  endsAt?: string
  previewDenied?: boolean
  displays?: { id: string; width?: number; height?: number }[]
}

type Options = {
  status: ComputerStatus
  endpoint?: string
  review?: (file: File) => void
  label?: string
}
type Mode = 'off' | 'once' | 'watch'
type Frame = { url: string; at: string; blob: Blob }
type ViewerProps = {
  frame: Frame
  screen: string
  label: string
  mode: Mode
  setMode: (mode: Mode) => void
  failed: () => void
}

// The dialog is only a second view of the same, in-memory blob. Keep the
// single capture loop in Preview, independent of zoom, pan and presentation.
function Viewer({ frame, screen, label, mode, setMode, failed }: ViewerProps) {
  const viewport = useRef<HTMLDivElement>(null)
  const drag = useRef<{ id: number; x: number; y: number } | null>(null)
  const [natural, size] = useState({ width: 0, height: 0 })
  const [fit, measure] = useState(1)
  const [zoom, magnify] = useState<number | null>(null)
  const actual = zoom ?? fit
  const point = useRef<{ x: number; y: number } | null>(null)
  const watching = mode === 'watch'
  useLayoutEffect(() => {
    const view = viewport.current
    if (!view || !natural.width || !natural.height) return
    const update = () =>
      measure(Math.min(view.clientWidth / natural.width, view.clientHeight / natural.height))
    update()
    const observer = new ResizeObserver(update)
    observer.observe(view)
    return () => observer.disconnect()
  }, [natural.width, natural.height])
  function scale(next: number | null) {
    const view = viewport.current
    if (!view || !natural.width || zoom === next) return
    point.current = {
      x: (view.scrollLeft + view.clientWidth / 2) / view.scrollWidth,
      y: (view.scrollTop + view.clientHeight / 2) / view.scrollHeight,
    }
    magnify(next)
  }
  useLayoutEffect(() => {
    const view = viewport.current
    const center = point.current
    if (view && center) {
      view.scrollLeft = center.x * view.scrollWidth - view.clientWidth / 2
      view.scrollTop = center.y * view.scrollHeight - view.clientHeight / 2
      point.current = null
    }
  }, [zoom])
  const levels = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4, 6]
  const larger = levels.find((n) => n > actual + 0.01)
  const smaller = levels.findLast((n) => n < actual - 0.01 && n > fit + 0.01)
  function keys(event: KeyboardEvent) {
    if (event.ctrlKey || event.altKey || event.metaKey || event.nativeEvent.isComposing) return
    switch (event.key) {
      case '+':
      case '=':
        if (larger) scale(larger)
        break
      case '-':
        scale(smaller ?? null)
        break
      case '0':
        scale(null)
        break
      case '1':
        scale(1)
        break
      default:
        return
    }
    event.preventDefault()
  }
  return (
    <Dialog.Popup className="cp-viewer" initialFocus={viewport} onKeyDown={keys}>
      <header>
        <Monitor size={20} />
        <div className="cp-info">
          <Dialog.Title title={label} aria-label={label}>
            <span>{label.replace(/ computer screen$/, '')}</span>
            {label.endsWith(' computer screen') && <span className="cp-wide"> computer screen</span>}
          </Dialog.Title>
          <Dialog.Description>
            Read-only · {screen === 'default' ? 'Main screen' : 'Screen ' + screen.slice(7)}
          </Dialog.Description>
        </div>
        <span className="cp-stamp">Captured at {frame.at}</span>
        {!watching && (
          <button
            type="button"
            disabled={mode === 'once'}
            title="Refresh preview"
            tabIndex={0}
            aria-label="Refresh preview"
            onClick={() => setMode('once')}
          >
            <RefreshCw size={17} />
          </button>
        )}
        <button
          type="button"
          className="cp-watch"
          tabIndex={0}
          aria-label={watching ? 'Pause updates' : 'Watch every 5s'}
          disabled={mode === 'once'}
          onClick={() => setMode(watching ? 'off' : 'watch')}
        >
          {watching ? <Pause size={16} /> : <Play size={16} />}
          <span>
            {watching ? 'Pause' : 'Watch'}
            <span> {watching ? 'updates' : 'every 5s'}</span>
          </span>
        </button>
        <Dialog.Close aria-label="Restore preview" title="Restore preview (Esc)">
          <X size={21} />
        </Dialog.Close>
      </header>
      <div
        ref={viewport}
        className="cp-viewport"
        role="region"
        tabIndex={0}
        aria-label="Screenshot"
        aria-description="Zoom with plus and minus. Press 1 for actual size, 0 to fit. Scroll or drag to pan."
        data-zoomed={actual > fit + 0.01}
        onPointerDown={(e) => {
          if (e.pointerType !== 'mouse' || e.button !== 0 || actual <= fit) return
          const el = e.currentTarget
          el.setPointerCapture(e.pointerId)
          drag.current = { id: e.pointerId, x: e.clientX + el.scrollLeft, y: e.clientY + el.scrollTop }
        }}
        onPointerMove={(e) => {
          const start = drag.current
          if (start && start.id === e.pointerId) {
            e.currentTarget.scrollLeft = start.x - e.clientX
            e.currentTarget.scrollTop = start.y - e.clientY
          }
        }}
        onLostPointerCapture={() => {
          drag.current = null
        }}
      >
        <div className={zoom === null ? 'cp-plane cp-fit' : 'cp-plane'}>
          <img
            src={frame.url}
            alt={label + ' · Expanded'}
            draggable={false}
            onError={failed}
            onLoad={(e) =>
              size({ width: e.currentTarget.naturalWidth, height: e.currentTarget.naturalHeight })
            }
            style={
              zoom === null
                ? undefined
                : { width: Math.round(natural.width * zoom), height: Math.round(natural.height * zoom) }
            }
          />
        </div>
      </div>
      <footer>
        <span>
          {natural.width} × {natural.height}
        </span>
        <div className="cp-scales" role="group" aria-label="Zoom">
          <button
            type="button"
            aria-label="Zoom out"
            tabIndex={0}
            title="Zoom out (−)"
            disabled={zoom === null || actual <= fit}
            onClick={() => scale(smaller ?? null)}
          >
            <Minus size={17} />
          </button>
          <span role="status">{Math.round(100 * actual)}%</span>
          <button
            type="button"
            aria-label="Zoom in"
            tabIndex={0}
            title="Zoom in (+)"
            disabled={!larger}
            onClick={() => larger && scale(larger)}
          >
            <Plus size={17} />
          </button>
          <button
            type="button"
            aria-pressed={zoom === 1}
            title="Actual size (1)"
            aria-label="Actual size"
            tabIndex={0}
            onClick={() => scale(1)}
          >
            1:1
          </button>
          <button
            type="button"
            aria-pressed={zoom === null}
            title="Fit screen (0)"
            aria-label="Fit screen"
            tabIndex={0}
            onClick={() => scale(null)}
          >
            Fit
          </button>
        </div>
        <span>{watching ? 'Updating every 5s' : mode === 'once' ? 'Refreshing…' : 'Still image'}</span>
      </footer>
    </Dialog.Popup>
  )
}

function Preview({ status, endpoint, review, label }: Options) {
  const [screen, select] = useState('default')
  const [mode, setMode] = useState<Mode>('off')
  const [frame, setFrame] = useState<Frame>()
  const [error, report] = useState('')
  const selected = status.displays?.find((display) => display.id === screen)

  function hide() {
    setMode('off')
    setFrame(undefined)
    report('')
  }
  function failed() {
    hide()
    report('Could not display this image.')
  }
  useEffect(() => {
    const cover = () => {
      if (document.hidden) hide()
    }
    document.addEventListener('visibilitychange', cover)
    return () => document.removeEventListener('visibilitychange', cover)
  }, [])
  useEffect(
    () => () => {
      if (frame) URL.revokeObjectURL(frame.url)
    },
    [frame],
  )
  useEffect(() => {
    if (mode === 'off') return
    const controller = new AbortController()
    let timer: number | undefined
    async function capture() {
      if (document.hidden) return hide()
      report('')
      try {
        const res = await fetch((endpoint ?? '/api/computer/screen?screen=') + encodeURIComponent(screen), {
          cache: 'no-store',
          signal: controller.signal,
        })
        if (!res.ok) throw Error((await res.json()).error || 'Computer preview unavailable.')
        const blob = await res.blob()
        if (controller.signal.aborted) return
        if (!['image/png', 'image/jpeg'].includes(blob.type)) throw Error('Unexpected screen format.')
        setFrame({ blob, url: URL.createObjectURL(blob), at: new Date().toLocaleTimeString() })
        if (mode === 'watch') timer = window.setTimeout(capture, 5000)
        else setMode('off')
      } catch (err) {
        if (controller.signal.aborted) return
        hide()
        report(failure(err))
      }
    }
    void capture()
    return () => {
      controller.abort()
      window.clearTimeout(timer)
    }
  }, [mode, screen, endpoint])

  if (status.previewDenied)
    return <p>Orgo blocked screen access. Check Control read permission and the computer’s restrictions.</p>
  return (
    <>
      {!!status.displays?.length && status.displays.length > 1 && (
        <div className="ca-tabs" role="group" aria-label="Choose screen">
          {status.displays.map(({ id }) => (
            <button
              key={id}
              aria-pressed={id === screen}
              onClick={() => {
                if (screen === id) return
                hide()
                select(id)
              }}
            >
              {id === 'default' ? 'Main screen' : 'Screen ' + id.slice(7)}
            </button>
          ))}
        </div>
      )}
      {frame && (
        <>
          <Dialog.Root modal>
            <div className="cp-thumb">
              <img
                className="ca-preview"
                alt={label ?? 'Shared computer screen'}
                src={frame.url}
                onError={failed}
              />
              <Dialog.Trigger aria-label="Expand screen" title="Expand screen">
                <span>
                  <Maximize2 size={15} />
                  Expand
                </span>
              </Dialog.Trigger>
            </div>
            <Dialog.Portal>
              <Dialog.Viewport className="cp-layer">
                <Viewer
                  frame={frame}
                  screen={screen}
                  label={label ?? 'Shared computer screen'}
                  mode={mode}
                  setMode={setMode}
                  failed={failed}
                />
              </Dialog.Viewport>
            </Dialog.Portal>
          </Dialog.Root>
          <small>
            Captured at {frame.at}
            {selected?.width && selected.height ? ` · ${selected.width} × ${selected.height}` : ''}
          </small>
        </>
      )}
      <div className="ca-actions">
        {mode !== 'watch' && (
          <button className="pill primary" disabled={mode === 'once'} onClick={() => setMode('once')}>
            <Eye size={14} />
            {mode === 'once' ? 'Loading…' : frame ? 'Refresh preview' : 'Show preview'}
          </button>
        )}
        <button
          className="pill"
          disabled={mode === 'once'}
          onClick={() => setMode(mode === 'watch' ? 'off' : 'watch')}
        >
          {mode === 'watch' ? (
            <>
              <Pause size={14} />
              Pause updates
            </>
          ) : (
            <>
              <Play size={14} />
              Watch every 5s
            </>
          )}
        </button>
        {frame && review && mode === 'off' && (
          <button
            className="pill"
            onClick={() =>
              review(
                new File(
                  [frame.blob],
                  'Computer screen.' + (frame.blob.type === 'image/png' ? 'png' : 'jpg'),
                  { type: frame.blob.type },
                ),
              )
            }
          >
            Review with bot
          </button>
        )}
        {frame && (
          <button className="pill" onClick={hide}>
            <EyeOff size={14} />
            Hide
          </button>
        )}
      </div>
      {mode === 'watch' && !frame && <small>Waiting for the first screen capture…</small>}
      {error && (
        <p role="alert" className="ca-error">
          {error}
        </p>
      )}
    </>
  )
}

export function ComputerPreview({ status, ...options }: Options) {
  if (!options.endpoint && status.assigned)
    return <p>Assigned to a bot. Open its direct chat and choose Bot computer.</p>
  return (
    <>
      {status.endsAt && <p>Scheduled end · {new Date(status.endsAt).toLocaleString()}</p>}
      {status.hourly && (
        <a className="ca-link" href="https://docs.orgo.ai/guides/pricing" target="_blank" rel="noreferrer">
          Hourly billing · Check Orgo rates <ArrowUpRight size={14} />
        </a>
      )}
      {status.state === 'running' ? (
        <Preview key={options.endpoint} status={status} {...options} />
      ) : (
        <p>
          {status.state === 'unavailable'
            ? 'Check your Orgo key, computer ID and permissions, then try again.'
            : 'Previews require a running computer. Checking status won’t start it.'}
        </p>
      )}
    </>
  )
}
