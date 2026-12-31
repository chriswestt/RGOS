import { useEffect, useRef, useState } from 'react'
import { Hand, Keyboard, LockKeyhole, Monitor, Scan, ZoomIn } from 'lucide-react'
import type RFB from '@novnc/novnc'
import { Panel } from './panels'
import LiveKeys from './live-keys'
import './live-display.css'

type Props = {
  botId: string
  name: string
  revision: string
  csrf: string
  takeover?: string
  close: () => void
  proceed: () => void
}

export default function LiveDisplay({ name, botId, revision, csrf, takeover, close, proceed }: Props) {
  const [stage, setStage] = useState<'opening' | 'connected' | 'closed' | 'hidden'>('opening')
  const [keys, toggle] = useState(false)
  const [fit, scale] = useState(true)
  const [target, mount] = useState<HTMLDivElement | null>(null)
  const desktop = useRef<RFB | undefined>(undefined)
  const active = stage === 'connected'
  const lost = stage === 'closed' || stage === 'hidden'
  useEffect(() => {
    if (!target) return
    const surface = target
    const scope = new AbortController()
    const { signal } = scope
    let socket: WebSocket | undefined
    let viewer: RFB | undefined
    const timeout = setTimeout(() => stop('closed'), 25000)
    function stop(next?: 'closed' | 'hidden') {
      if (signal.aborted) return
      scope.abort()
      clearTimeout(timeout)
      desktop.current = undefined
      try {
        viewer?.disconnect()
      } catch {
        /* Already detached */
      }
      socket?.close()
      surface.replaceChildren()
      if (next) setStage(next)
    }
    async function start() {
      try {
        const { default: Screen } = await import('@novnc/novnc')
        if (signal.aborted) return
        if (document.hidden || !window.isSecureContext) return stop('hidden')
        const endpoint = new URL('/api/computer/bot/live', location.href)
        endpoint.protocol = location.protocol === 'https:' ? 'wss:' : 'ws:'
        const channel = (socket = new WebSocket(endpoint))
        channel.addEventListener('close', () => stop('closed'), { signal })
        channel.addEventListener('error', () => stop('closed'), { signal })
        channel.addEventListener(
          'open',
          () => {
            if (signal.aborted || document.hidden) return stop('hidden')
            try {
              channel.send(
                JSON.stringify({
                  csrf,
                  action: takeover ? 'control' : 'watch',
                  botId,
                  revision,
                  confirmed: true,
                  takeover,
                }),
              )
              const session = (viewer = new Screen(surface, channel))
              desktop.current = session
              session.background = '#0d0e11'
              session.scaleViewport = true
              session.viewOnly = true
              session.showDotCursor = !!takeover
              session.addEventListener(
                'connect',
                function waitForPixels() {
                  if (signal.aborted) return
                  // The RFB handshake can finish before a single pixel
                  // arrives. Keep the controls locked until a frame paints.
                  const canvas = surface.querySelector('canvas')
                  if (
                    !canvas?.width ||
                    !canvas.height ||
                    !canvas
                      .getContext('2d')
                      ?.getImageData(Math.floor(canvas.width / 2), Math.floor(canvas.height / 2), 1, 1)
                      .data[3]
                  ) {
                    requestAnimationFrame(waitForPixels)
                    return
                  }
                  clearTimeout(timeout)
                  session.viewOnly = !takeover
                  setStage('connected')
                },
                { signal },
              )
              session.addEventListener('disconnect', () => stop('closed'), { signal })
            } catch {
              stop('closed')
            }
          },
          { signal },
        )
      } catch {
        stop('closed')
      }
    }
    // No background streaming, clipboard sync, or automatic reconnection.
    document.addEventListener(
      'visibilitychange',
      () => {
        if (document.hidden) stop('hidden')
      },
      { signal },
    )
    window.addEventListener('pagehide', () => stop('hidden'), { signal })
    window.addEventListener('rgos:window-hidden', () => stop('hidden'), { signal })
    window.addEventListener('offline', () => stop('closed'), { signal })
    // Always leave a local exit, even with keyboard focus inside the canvas.
    window.addEventListener(
      'keydown',
      (event) => {
        if (event.key === 'Escape') {
          event.preventDefault()
          event.stopImmediatePropagation()
          stop()
          close()
        }
      },
      { signal, capture: true },
    )
    void start()
    return () => stop()
  }, [target, botId, revision, csrf, takeover, close])
  return (
    <Panel
      title={takeover ? 'Private control' : 'Watch live'}
      description={name + ' · Orgo · Main screen'}
      close={close}
    >
      <div className="ld-body">
        <div className="ld-bar">
          <span role="status">
            {takeover ? <LockKeyhole size={15} /> : <Monitor size={15} />}
            {lost ? 'Disconnected' : active ? (takeover ? 'You have control' : 'View only') : 'Connecting…'}
          </span>
          {active && (
            <button
              className="pill"
              onClick={() => {
                const session = desktop.current
                if (!session) return
                session.scaleViewport = !fit
                scale(!fit)
              }}
            >
              {fit ? <ZoomIn size={16} /> : <Scan size={16} />}
              {fit ? 'Actual size' : 'Fit screen'}
            </button>
          )}
        </div>
        <div className="ld-stage" data-ready={active}>
          <div
            className="ld-mount"
            ref={mount}
            aria-label={takeover ? 'Remote desktop controls' : 'Read-only remote desktop'}
            role="region"
          />
          {!active && (
            <div className="ld-center">
              {lost ? (
                <>
                  <Monitor size={28} />
                  <b>{stage === 'hidden' ? 'Screen hidden' : 'Live screen unavailable'}</b>
                  <p>
                    {stage === 'hidden'
                      ? 'Return to the computer to reconnect.'
                      : 'Check the connection, the running Linux desktop and Orgo permissions. Only one live view can be open at a time.'}
                  </p>
                  {takeover && <p>Bot access stays paused until handback.</p>}
                </>
              ) : (
                <span>Connecting to the private host…</span>
              )}
            </div>
          )}
        </div>
        {active && takeover && keys && <LiveKeys send={(keysym) => desktop.current?.sendKey(keysym, '')} />}
        <div className="ld-buttons">
          {!(keys && active) && (
            <p>
              {takeover
                ? 'Select a field, then type or use the screen keyboard. Close private pages before handback. Escape leaves control and keeps bots paused.'
                : 'Escape leaves the viewer. Take over before signing in.'}
            </p>
          )}
          <div>
            {active && takeover && (
              <button
                type="button"
                className="pill ld-keyboard"
                aria-label="Screen keyboard"
                aria-pressed={keys}
                title="Screen keyboard"
                onClick={() => toggle(!keys)}
              >
                <Keyboard size={18} />
              </button>
            )}
            <button className="pill" onClick={close}>
              {takeover ? 'End control' : 'Back'}
            </button>
            {!lost && (
              <button className="pill primary" onClick={proceed}>
                <Hand size={15} />
                {takeover ? 'Hand back' : 'Take over'}
              </button>
            )}
          </div>
        </div>
      </div>
    </Panel>
  )
}
