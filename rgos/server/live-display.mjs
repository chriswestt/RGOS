// A separate, scoped RFB session terminates on each side of the worker.
// No upstream password, clipboard, desktop name, audio or file transfer
// crosses this bridge. Only decoded pixels go out and only a human takeover
// may forward keyboard or pointer events. Never log sockets or provider URLs.
import { once } from 'node:events'
import { connect, encodings, RfbServerConnection, security } from 'rfb2'
import { WebSocket, WebSocketServer, createWebSocketStream } from 'ws'

const maxPixels = 9_000_000
const screenFits = (w, h) => w > 0 && h > 0 && w <= 4096 && h <= 4096 && w * h <= maxPixels
const closing = (ws) => !ws || ws.readyState !== WebSocket.OPEN
function openOrgo(id, password) {
  const url = new URL('wss://www.orgo.ai/desktops/' + id + '/ws/websockify')
  url.searchParams.set('token', password)
  return new WebSocket(url, {
    maxPayload: 40 * 1024 ** 2,
    perMessageDeflate: false,
    followRedirects: false,
    handshakeTimeout: 10000,
  })
}

// The only input carrying a credential is the private connection between
// worker and Orgo. Re-fetch on every connection. No reconnect or replay.
export async function relayDisplay({ socket, id, password, interactive, valid, signal, dial = openOrgo }) {
  let upstream,
    remote,
    display,
    next,
    pending = false,
    painted = false,
    alive = true
  const guard = new AbortController()
  const connected = () => !guard.signal.aborted && !signal.aborted && !closing(socket) && valid()
  const end = () => {
    if (guard.signal.aborted) return
    guard.abort()
    clearTimeout(next)
    clearInterval(heartbeat)
    clearTimeout(limit)
    signal.removeEventListener('abort', end)
    socket.terminate()
    upstream?.terminate()
    display?.destroy()
    remote?.destroy()
  }
  const limit = setTimeout(end, 30 * 60 * 1000)
  let lastInput = Date.now()
  const heartbeat = setInterval(() => {
    if (!alive || !connected() || (interactive && Date.now() - lastInput >= 5 * 60 * 1000)) return end()
    alive = false
    socket.ping()
  }, 10000)
  const finished = new Promise((resolve) => guard.signal.addEventListener('abort', resolve, { once: true }))
  signal.addEventListener('abort', end, { once: true })
  socket.on('pong', () => {
    alive = true
  })
  socket.once('close', end)
  socket.once('error', end)
  try {
    if (!connected()) return
    upstream = dial(id, password)
    upstream.once('error', end)
    upstream.once('close', end)
    // A desktop can send the RFB greeting with the upgrade response.
    // Buffer it before yielding to the socket's open event.
    const hostStream = createWebSocketStream(upstream)
    hostStream.on('error', end)
    if (upstream.readyState === WebSocket.CONNECTING) await once(upstream, 'open', { signal: guard.signal })
    if (!connected() || closing(upstream)) return
    remote = await connect({
      stream: hostStream,
      password,
      security: [security.VNC, security.None],
      pixelFormat: 'bgrx',
      initialUpdate: false,
      autoUpdate: false,
      maxClipboardBytes: 0,
      shared: true,
      timeout: 10000,
      signal: guard.signal,
      encodings: [
        encodings.zrle,
        encodings.hextile,
        encodings.zlib,
        encodings.raw,
        encodings.pseudoDesktopSize,
      ],
    })
    remote.on('error', end)
    remote.once('close', end)
    if (!connected() || !screenFits(remote.width, remote.height)) return
    const browserStream = createWebSocketStream(socket)
    browserStream.on('error', end)
    display = new RfbServerConnection(browserStream, {
      width: remote.width,
      height: remote.height,
      name: 'RGOS',
    })
    display.on('error', end)
    display.once('close', end)
    const ready = setTimeout(end, 12000)
    guard.signal.addEventListener('abort', () => clearTimeout(ready), { once: true })
    // Only one update in flight. Never queue a transcript of the screen.
    display.on('updateRequest', ({ incremental }) => {
      if (!connected()) return end()
      if (pending) return
      pending = true
      next = setTimeout(
        () => {
          if (!connected()) return end()
          try {
            remote.requestUpdate(incremental)
          } catch {
            end()
          }
        },
        incremental ? 60 : 0,
      )
    })
    remote.on('update', ({ rects }) => {
      if (!connected() || !pending || socket.bufferedAmount > 8 * 1024 ** 2 || rects.length > 8192)
        return end()
      pending = false
      let pixels = 0
      const output = []
      // A resize requires a fresh connection, so pointer coordinates can
      // never be applied to a different size than the owner is looking at.
      for (const r of rects) {
        if (
          r.type !== 'pixels' ||
          r.x + r.width > display.width ||
          r.y + r.height > display.height ||
          r.data.length !== r.width * r.height * 4 ||
          (pixels += r.width * r.height) > maxPixels
        )
          return end()
        output.push(r)
      }
      try {
        if (pixels > 0) {
          painted = true
          clearTimeout(ready)
        }
        display.sendUpdate(output)
      } catch {
        end()
      }
    })
    function control(fn) {
      if (!painted || !interactive || !connected() || closing(upstream) || upstream.bufferedAmount > 65536)
        return end()
      lastInput = Date.now()
      try {
        fn()
      } catch {
        end()
      }
    }
    display.on('pointer', ({ x, y, buttons }) => {
      if (x >= display.width || y >= display.height || buttons > 127) return end()
      control(() => remote.pointerEvent(x, y, buttons))
    })
    display.on('key', ({ keysym, down }) => control(() => remote.keyEvent(keysym, down)))
    await finished
  } finally {
    end()
  }
}

export function installLiveDisplay(server, authorize, open) {
  const live = new WebSocketServer({
    noServer: true,
    maxPayload: 16384,
    perMessageDeflate: {
      serverNoContextTakeover: true,
      clientNoContextTakeover: true,
      zlibDeflateOptions: { level: 2 },
    },
  })
  server.on('upgrade', (req, raw, head) => {
    raw.on('error', () => raw.destroy())
    const session =
      req.method === 'GET' &&
      req.url === '/api/computer/bot/live' &&
      !req.headers['sec-websocket-protocol'] &&
      authorize(req)
    if (!session || live.clients.size >= 8) return raw.destroy()
    live.handleUpgrade(req, raw, head, (socket) => {
      const halt = () => socket.terminate()
      const timeout = setTimeout(halt, 5000)
      const timer = session.expires ? setTimeout(halt, Math.max(0, session.expires - Date.now())) : null
      session.signal?.addEventListener('abort', halt, { once: true })
      socket.on('error', halt)
      socket.once('close', () => {
        clearTimeout(timeout)
        clearTimeout(timer)
        session.signal?.removeEventListener('abort', halt)
      })
      // The CSRF and takeover proofs exist only in a same-origin first
      // message. No bearer credentials in URLs, logs or socket protocols.
      socket.once('message', async (bytes, binary) => {
        clearTimeout(timeout)
        try {
          if (binary || bytes.length > 1024 || !session.valid()) return halt()
          const { csrf, ...data } = JSON.parse(bytes.toString('utf8'))
          if (csrf !== session.csrf) return halt()
          await open(data, socket, session)
        } catch {
          // Never return upstream handshake failures to the browser.
        } finally {
          halt()
        }
      })
    })
  })
  server.once('close', () => {
    for (const ws of live.clients) ws.terminate()
    live.close()
  })
}
