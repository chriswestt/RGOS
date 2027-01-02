import { createServer } from 'node:http'
import { promisify } from 'node:util'
import { gzip } from 'node:zlib'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { readFile } from 'node:fs/promises'
import { extname, join } from 'node:path'

import { videoLayout } from './visuals.mjs'
import { maxDictationBytes } from './dictation.mjs'
import { publicIdentity, publicUsage } from './plan-usage.mjs'
import { createHookReceiver, issueHookKey } from './hooks-http.mjs'
import { createSessions, loginThrottle } from './sessions.mjs'
const types = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript',
  '.css': 'text/css',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.webmanifest': 'application/manifest+json',
  '.woff2': 'font/woff2',
  '.svg': 'image/svg+xml',
}
const compress = promisify(gzip)

// A version is opaque, specific to this worker and never grants access.
// Compare the actual serialized lists so edits outside chat also invalidate
// them. Keep just the last version of each, never a per-client history.
function listVersion() {
  let last, version
  return (items) => {
    const value = JSON.stringify(items)
    if (last !== value) {
      last = value
      version = randomToken()
    }
    return version
  }
}
const pushPath = '/api/v1/notifications/push/'
const limit = 65536
const randomToken = () => randomBytes(32).toString('hex')
const stillSignedIn = Symbol('stillSignedIn')

// Read once so rebuilding files under a running worker cannot change its identity.
function localBuildID(dist) {
  if (!dist) return
  try {
    const value = readFileSync(join(dist, 'rgos-build.txt'), 'utf8')
    if (/^[a-f0-9]{64}\n?$/.test(value)) return value.trim()
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
}

function json(res, status, body) {
  if (res.destroyed || res.writableEnded) return
  if (res[stillSignedIn] && !res[stillSignedIn]()) {
    // Preserve explicit access denials from cancelled connected-app reads.
    // No body from a completed operation may escape after remote sign-out.
    status = status === 403 ? 403 : 401
    body = { error: status === 403 ? 'Access denied.' : 'Sign in again.' }
  }
  const payload = JSON.stringify(body)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(payload)
}

function subscriptionsResponse({ canLaunch, providers, message, command, signIn }) {
  return {
    canLaunch,
    ...(signIn && {
      signIn: { provider: signIn.provider, ticket: signIn.ticket, phase: signIn.phase, error: signIn.error },
    }),
    message,
    command,
    providers: providers.map(
      ({ id, client, installed, managed, enabled, needsModel, model, installUrl }) => ({
        id,
        client,
        installed,
        managed,
        enabled,
        needsModel,
        model,
        installUrl,
      }),
    ),
  }
}

async function input(req, maxBytes = limit) {
  if (
    req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
    req.headers['content-encoding']
  )
    throw Error()
  let bytes = 0
  const chunks = []
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > maxBytes) {
      req.resume()
      throw Error()
    }
    chunks.push(chunk)
  }
  const data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)))
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error()
  return data
}

// A partial remote configuration must never silently switch to local access.
export function validateAccess({ origin, secret }) {
  if (!origin && !secret) return
  const site = typeof origin === 'string' && URL.parse(origin)
  if (
    !site ||
    site.protocol !== 'https:' ||
    site.origin !== origin ||
    typeof secret !== 'string' ||
    secret.trim().length < 32
  ) {
    throw Error('Use an HTTPS origin without a path and a random owner key of at least 32 characters.')
  }
}

// Listeners bind only to loopback. A private HTTPS listener accepts an owner
// secret or a Mac-approved device ticket. The two flows are mutually exclusive.
export function createApp({
  runtime,
  push,
  computer,
  subscriptions,
  integrations,
  openComposio,
  work,
  suggest,
  designAvatar,
  macAlerts,
  vault,
  browserEnabled,
  attachments,
  studio,
  exports: videoExports,
  ocr,
  dictation,
  visuals,
  dist,
  origin,
  secret,
  subscribe,
  changed,
  phone,
  pairing,
  computerLink,
  server = createServer(),
}) {
  validateAccess({ origin, secret })
  const external = Boolean(origin)
  const buildID = external ? undefined : localBuildID(dist)
  if ((phone && external) || (pairing && !external)) throw Error('Invalid phone access mode.')
  const receiveHook = pairing ? null : createHookReceiver(runtime)
  const ownerSessions = external && !pairing
  const throttle = loginThrottle()
  const sessions = createSessions({
    paired: !!pairing,
    expire(row) {
      if (ownerSessions && row.endpoint && !sessions.owner(row.endpoint)) {
        // Removing the session already blocks new push deliveries, even
        // if the on-disk registration cannot be removed during shutdown.
        try {
          push?.unsubscribe(row.endpoint)
        } catch {}
      }
      videoExports?.revoke(row.scope)
    },
  })
  if (ownerSessions) push?.limitDeliveries?.((endpoint) => !!sessions.owner(endpoint))
  const roster = listVersion()
  const schedule = listVersion()
  const pairedResponses = new Set()
  let reading = false
  const local = { csrf: randomToken(), scope: 'local' }
  // An export may outlive its upload. Keep only a session check, never the
  // request, response or their captured data, for subsequent worker checks.
  const checkSession = (token) => () =>
    !external || (sessions.get(token)?.expires > Date.now() && (!pairing || pairing.paired()))
  if (external) server.once('close', sessions.clear)
  // Big files in parts, and deleting a sent file. The caller has checked the session.
  async function files(req, res, path, site, signedIn, session) {
    const { method } = req
    const [, kind, id, extra] = path.slice(1).split('/')
    try {
      if (!attachments || extra !== undefined || (kind !== 'uploads' && kind !== 'attachments'))
        return json(res, 404, { error: 'Missing resource.' })
      if (kind === 'attachments') {
        if (method !== 'DELETE' || !id) return json(res, 404, { error: 'Missing resource.' })
        const { messageId } = attachments.remove(id)
        // Open screens learn of it, and the bots' copy goes. The file is already
        // deleted, so a failure there is not his.
        if (messageId) {
          try {
            Promise.resolve(runtime.fileRemoved?.(messageId, id)).catch(() => {})
          } catch {}
        }
        changed?.()
        return json(res, 200, {})
      }
      const { uploads } = attachments
      if (method === 'POST' && id === undefined) {
        const data = await input(req)
        if (!signedIn()) return json(res, 401, { error: 'Sign in again.' })
        return json(res, 200, uploads.create(data, session))
      }
      if (!id) return json(res, 404, { error: 'Missing resource.' })
      if (method === 'GET') return json(res, 200, uploads.status(id))
      if (method === 'DELETE') return json(res, 200, await uploads.cancel(id))
      if (method !== 'PUT') return json(res, 404, { error: 'Missing resource.' })
      const at = new URL(req.url, site).searchParams.get('at')
      return json(res, 200, await uploads.part(id, at, req, signedIn))
    } catch (error) {
      // Take in the rest of a refused part, so the answer can be read.
      if (!req.complete) req.resume()
      const message = error.expose ? error.message : 'Could not upload the file.'
      return json(res, error.expose ? error.status : 400, {
        error: message,
        message,
        ...(error.have !== undefined && { have: error.have }),
      })
    }
  }
  server.on('request', async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    res.setHeader('Referrer-Policy', 'no-referrer')
    res.setHeader('X-Content-Type-Options', 'nosniff')
    res.setHeader('Cross-Origin-Resource-Policy', 'same-origin')
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    )
    const { method, headers } = req
    const deny = () => json(res, 403, { error: 'Access denied.' })
    try {
      const site = origin || 'http://127.0.0.1:' + server.address().port
      const post = method === 'POST'
      // Only this exact machine endpoint uses a per-routine bearer key.
      // Never share the exception with the authenticated app or phone.
      if (req.url.startsWith('/api/hooks/')) {
        if (!receiveHook || headers.host !== new URL(site).host || req.headersDistinct.host?.length !== 1)
          return deny()
        const status = await receiveHook(req)
        if (res.destroyed) return
        if (!req.complete) {
          res.setHeader('Connection', 'close')
          req.resume()
        }
        return json(res, status, { ok: status === 200 || status === 202 })
      }
      // The owner's Mac dials in with its own key. Browsers always send an
      // Origin on these POSTs, so a web page can never act as the computer.
      if (req.url.startsWith('/api/computer-link/')) {
        if (
          !computerLink ||
          pairing ||
          method !== 'POST' ||
          headers.origin !== undefined ||
          headers.host !== new URL(site).host ||
          req.headersDistinct.host?.length !== 1
        )
          return deny()
        if (req.url === '/api/computer-link/pair') {
          const result = computerLink.pair(await input(req, 1024))
          return result ? json(res, 200, result) : json(res, 403, { error: 'Ask RGOS for a new code.' })
        }
        if (!computerLink.authorized(headers.authorization)) return json(res, 401, { error: 'Not connected.' })
        if (req.url === '/api/computer-link/next') {
          const info = await input(req, 1024)
          const gone = new AbortController()
          res.once('close', () => gone.abort())
          return json(res, 200, { command: await computerLink.next(info, gone.signal) })
        }
        if (req.url === '/api/computer-link/result')
          return json(res, 200, { ok: computerLink.result(await input(req, 6 * 1024 * 1024)) })
        return deny()
      }
      // Sending a file in parts and deleting one are the only other verbs.
      const other =
        (method === 'PUT' && req.url.startsWith('/api/uploads/')) ||
        (method === 'DELETE' && /^\/api\/(?:uploads|attachments)\//.test(req.url))
      if (
        headers.host !== new URL(site).host ||
        req.headersDistinct.host?.length !== 1 ||
        (headers.origin !== undefined && headers.origin !== site) ||
        ((post || other) && headers.origin !== site) ||
        (method !== 'GET' && !post && !other) ||
        !req.url.startsWith('/') ||
        req.url.startsWith('//') ||
        req.url.includes('\\')
      )
        return deny()
      const path = new URL(req.url, site).pathname
      // The chat app does not register any video handlers. Do not accept
      // media or advertise a workspace when those services are absent.
      if (
        (!studio &&
          !videoExports &&
          !suggest &&
          (path === '/api/studio' || path.startsWith('/api/studio/'))) ||
        (path === '/api/visuals/video' && !visuals?.video)
      )
        return json(res, 404, { error: 'Missing resource.' })
      const api = path.startsWith('/api/')
      if (
        ['cross-site', 'same-site'].includes(headers['sec-fetch-site']) &&
        (api || headers['sec-fetch-mode'] !== 'navigate')
      )
        return deny()
      if (!api) {
        const asset = path === '/' || /^\/n\/[\w-]+$/.test(path) ? 'index.html' : path.slice(1)
        if (post || !/^(assets\/|brand\/)?[A-Za-z0-9_.-]+$/.test(asset) || !types[extname(asset)])
          return json(res, 404, { error: 'Missing resource.' })
        const body = await readFile(join(dist, asset))
        if (asset === 'manifest.webmanifest' && buildID) res.setHeader('X-RGOS-Build', buildID)
        res.setHeader('Content-Type', types[extname(asset)])
        // Only public bundled assets. Private responses and event streams
        // never share a compression context with user-supplied content.
        if (body.length >= 1024 && /\.(?:html|css|js|svg)$/.test(asset)) {
          res.setHeader('Vary', 'Accept-Encoding')
          const accepts = headers['accept-encoding']?.split(',').some((coding) => {
            const match = /^\s*gzip\s*(?:;\s*q=(0(?:\.\d+)?|1(?:\.0+)?))?\s*$/i.exec(coding)
            return match && Number(match[1] ?? 1) > 0
          })
          if (accepts) {
            const encoded = await compress(body, { level: 4 })
            res.setHeader('Content-Encoding', 'gzip')
            return res.end(encoded)
          }
        }
        return res.end(body)
      }
      const token = headers.cookie?.match(/(?:^|;\s*)__Host-rgos=([a-f0-9]{64})(?:;|$)/)?.[1]
      function issueCookie() {
        const id = sessions.create(token, headers['user-agent'])
        if (!id)
          return json(res, 409, { error: 'Sign out an older login in Settings → Account on another device.' })
        res.setHeader(
          'Set-Cookie',
          '__Host-rgos=' + id + '; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=604800',
        )
        return json(res, 200, { ok: true })
      }
      if (pairing && path === '/api/pair') {
        if (!post) return json(res, 200, { id: pairing.id })
        const data = await input(req)
        try {
          if (data.action === 'request') return json(res, 200, pairing.request())
          if (data.action === 'poll') {
            if (pairing.poll(data.ticket)) return issueCookie()
            return json(res, 200, { ok: false })
          }
          return deny()
        } catch (error) {
          return json(res, 400, { error: error?.expose ? error.message : 'Request a new code.' })
        }
      }
      if (post && external && !pairing && path === '/api/login') {
        if (req.url !== path) return deny()
        const limited = () => {
          res.setHeader('Retry-After', String(throttle.wait() || 1))
          return json(res, 429, { error: 'Please wait a minute before trying again.' })
        }
        if (throttle.wait()) {
          req.resume()
          return limited()
        }
        const { key } = await input(req, 8192)
        if (throttle.wait()) return limited()
        const a = Buffer.from(typeof key === 'string' ? key : ''),
          b = Buffer.from(secret)
        if (a.length !== b.length || !timingSafeEqual(a, b)) {
          throttle.failed()
          return deny()
        }
        throttle.success()
        return issueCookie()
      }
      const signedIn = checkSession(token)
      const signIn = () => json(res, 401, { error: 'Sign in again.', ...(pairing ? { pairing: true } : {}) })
      if (!signedIn()) {
        sessions.close(token)
        return signIn()
      }
      const { csrf, scope } = external ? sessions.get(token) : local
      const owner = ownerSessions ? sessions.get(token) : undefined
      if (owner) {
        owner.lastSeenAt = Date.now()
        if (path !== '/api/logout') {
          res[stillSignedIn] = signedIn
          owner.transfers.add(res)
          res.once('close', () => owner.transfers.delete(res))
        }
      }
      if (!post && path === '/api/sessions') {
        if (!owner || req.url !== path) return deny()
        return json(res, 200, { sessions: sessions.list(owner) })
      }
      if (pairing) {
        pairedResponses.add(res)
        res.once('close', () => pairedResponses.delete(res))
      }
      if (other || path === '/api/uploads' || path.startsWith('/api/uploads/')) {
        // Reading how far an upload got changes nothing. Everything else here does.
        if (method !== 'GET' && headers['x-csrf-token'] !== csrf)
          return json(res, 403, { code: 'csrf_invalid', error: 'Access denied.' })
        return await files(req, res, path, site, signedIn, scope)
      }
      if (!post && path === '/api/team-tasks')
        return json(res, 200, work?.status() ?? { mode: 'unavailable' })
      if (!post && path === '/api/computer/setup') {
        return json(res, 200, { configured: !!computer })
      }
      if (!post && (path === '/api/computer' || path === '/api/computer/bot')) {
        const query = new URL(req.url, site).searchParams
        const scoped = path.endsWith('/bot')
        const botId = query.get('botId')
        if (scoped ? query.size !== 1 || !botId || !runtime.editorModels?.(botId) : query.size) return deny()
        if (!computer) return json(res, 503, { error: 'Host information unavailable.' })
        const { configured, assigned, state, name, host, os, cores, uptime, memory, available, disk, free, browser } = computer()
        return json(res, 200, { configured, assigned, state, name, host, os, cores, uptime, memory, available, disk, free, browser, ...(scoped && {botId}) })
      }
      if (path.startsWith('/api/computer/')) return deny()
      if (post && path === '/api/computer') return deny()
      if (pairing && post && path === '/api/subscriptions') {
        return deny()
      }
      if (!post && path === '/api/visuals') {
        const available = await visuals?.status(external)
        if (!signedIn()) return signIn()
        return json(res, 200, available ?? { styles: [], video: false })
      }
      if (!post && path === '/api/ocr') return json(res, 200, { available: ocr?.available === true })
      if (!post && path.startsWith('/api/appearance/')) {
        const version = path.slice('/api/appearance/'.length)
        const bytes = /^[\w-]{1,80}$/.test(version) && runtime.avatarPhoto?.(version)
        if (!Buffer.isBuffer(bytes)) return json(res, 404, { error: 'Avatar unavailable.' })
        res.setHeader('Content-Type', 'image/png')
        return res.end(bytes)
      }
      if (!post && path.startsWith('/api/activity/')) {
        const task = runtime.taskDetails?.(path.slice('/api/activity/'.length))
        return task ? json(res, 200, task) : json(res, 404, { error: 'Task unavailable.' })
      }
      if (!post && path === '/api/state') {
        const params = new URL(req.url, site).searchParams
        const cursors = params.getAll('since')
        const state = await runtime.snapshot(cursors.length === 1 ? cursors[0] : undefined)
        // A sign-in probe may have delayed this read past session expiry
        // or an explicit sign-out. Never deliver the old session's snapshot.
        if (!signedIn()) return signIn()
        const lists = {}
        if (state.cursor) {
          lists.rosterVersion = roster(state.bots)
          lists.routineVersion = schedule(state.routines)
          // Older clients never send versions and still get both lists.
          if (state.delta && params.get('roster') === lists.rosterVersion) lists.bots = undefined
          if (state.delta && params.get('routines') === lists.routineVersion) lists.routines = undefined
        }
        return json(res, 200, {
          ...state,
          ...lists,
          remote: external,
          ...(owner && {
            sessionControls: true,
            sessionAlerts: !!owner.endpoint && !!push?.registered?.(owner.endpoint),
          }),
          ...(subscriptions?.usage && { planUsage: true }),
          ...(!pairing && subscriptions?.identity && { planIdentity: true }),
          ...(videoExports ? { backgroundExports: true } : {}),
          ...(browserEnabled && { browserEnabled: true }),
          ...(vault && { vaultEnabled: true }),
          ...(dictation && { dictation: true }),
          ...(computerLink && { ownComputer: computerLink.status() }),
          ...(!external && macAlerts ? { macAlerts: true } : {}),
          ...(phone ? { canPair: true, sharing: phone.active() } : {}),
          ...(pairing ? { phoneAlerts: push.hasDevices() } : {}),
          csrf,
          publicKey: push.publicKey,
        })
      }
      if (!post && path === '/api/v1/auth/csrf') return json(res, 200, { csrf_token: csrf })
      if (!post && path === pushPath + 'vapid-public-key') {
        if (!push.publicKey) return json(res, 404, { error: 'Push unavailable.' })
        return json(res, 200, { public_key: push.publicKey })
      }
      if (!post && path === '/api/integrations')
        return json(res, 200, {
          configured: Boolean(integrations?.configured),
          // Keychain setup restarts the worker. Give the local panel the
          // same current token as /api/state before it performs its next read.
          ...(!external && openComposio && { nativeSetup: true, csrf }),
          ...(integrations?.catalog && {
            catalog: { total: integrations.catalog.total, updated: integrations.catalog.updated },
          }),
        })
      if (!post && path === '/api/subscriptions') {
        const result = subscriptionsResponse(await subscriptions.status())
        if (!signedIn()) return signIn()
        if (external) {
          result.canLaunch = false
          delete result.signIn
        }
        if (pairing) {
          delete result.command
          delete result.message
          for (const provider of result.providers) provider.managed = true
        }
        return json(res, 200, result)
      }
      const library = '/api/studio/exports'
      if (videoExports && !post && (path === library || path.startsWith(library + '/'))) {
        try {
          if (path === library) return json(res, 200, { entries: videoExports.list(scope) })
          return await videoExports.serve(req, res, path.slice(library.length + 1), {
            scope,
            valid: signedIn,
          })
        } catch (error) {
          if (res.headersSent) return res.destroy()
          return json(res, error.expose ? error.status : 404, {
            error: error.expose ? error.message : 'Export unavailable.',
          })
        }
      }
      if (!post && path === '/api/studio')
        return json(res, 200, (await studio?.status()) ?? { available: false, reason: 'Studio unavailable.' })
      if (!post && path.startsWith('/api/attachments/')) {
        if (!attachments) return json(res, 404, { error: 'File unavailable.' })
        try {
          return await attachments.serve(path.slice('/api/attachments/'.length), req, res, signedIn)
        } catch (error) {
          if (res.headersSent) return res.destroy()
          if (error.expose) return json(res, error.status, { error: error.message })
          return json(res, 404, { error: 'File unavailable.' })
        }
      }
      if (!post && path === '/api/events') {
        if (owner) {
          if (owner.streams.size >= 32)
            return json(res, 429, { error: 'Close an unused RGOS tab and retry.' })
          owner.streams.add(res)
          res.once('close', () => owner.streams.delete(res))
        }
        res.writeHead(200, { 'Content-Type': 'text/event-stream', 'X-Accel-Buffering': 'no' })
        // Node 25 can finish a corked write without emitting drain and leave
        // writableNeedDrain set. Only the write that blocked this stream may
        // release it. A late callback from an older write must do nothing.
        let blocked
        const emit = (text) => {
          if (res.destroyed || res.writableEnded) return
          if (!signedIn()) return res.end()
          if (blocked) return
          const finished = (error) => {
            if (error) return res.destroy()
            if (blocked === finished) flush()
          }
          if (!res.write(text, finished)) blocked = finished
        }
        let missed = false
        const changed = () => {
          if (blocked) missed = true
          emit('data: changed\n\n')
        }
        const wantsWriting =
          req.url === '/api/events?writing=1' && headers.accept?.includes('text/event-stream')
        // A backed-up client only needs the newest prefix per live turn.
        // Preserve withdrawals too. Bound pending entries if jobs turn over
        // faster than the reader drains, then reconnect and replay live work.
        const pending = new Map()
        function frame({ id, text }) {
          if (!signedIn() || res.writableEnded) return res.end()
          if (blocked) {
            pending.set(id, text)
            if (pending.size > 8) res.end()
          } else {
            emit('event: writing\ndata: ' + JSON.stringify({ id, text }) + '\n\n')
          }
        }
        function flush() {
          if (!blocked || res.writableEnded || res.destroyed) return
          blocked = undefined
          if (missed) {
            missed = false
            changed()
          }
          for (const [id, text] of pending) {
            if (blocked || res.writableEnded || res.destroyed) break
            pending.delete(id)
            frame({ id, text })
          }
        }
        res.on('drain', flush)
        emit('data: ready\n\n')
        const off = subscribe(changed)
        const unwatch = wantsWriting ? runtime.watchWriting?.(frame) : undefined
        const ping = setInterval(() => emit(': keepalive\n\n'), 20000)
        res.on('close', () => {
          off()
          unwatch?.()
          clearInterval(ping)
        })
        return
      }
      if (!post) return deny()
      if (headers['x-csrf-token'] !== csrf) {
        // The shared PWA client drops a stale cached token on this code.
        return json(res, 403, { code: 'csrf_invalid', error: 'Access denied.' })
      }
      if (path === '/api/owner') {
        if (!runtime.saveOwner || req.url !== path) return deny()
        // One cropped 256px square of raw RGB, base64-encoded, plus a short name.
        const data = await input(req, 256 * 256 * 4 + 1024)
        if (!signedIn() || res.destroyed) return signIn()
        const profile = runtime.saveOwner(data)
        changed?.()
        return json(res, 200, { owner: profile })
      }
      if (path === '/api/own-computer') {
        // Connecting or removing a computer stays with a full owner session.
        if (!computerLink || pairing || req.url !== path) return deny()
        const data = await input(req, 1024)
        if (!signedIn()) return signIn()
        if (Object.keys(data).length !== 1) return deny()
        if (data.action === 'code') return json(res, 200, computerLink.offer())
        if (data.action !== 'disconnect') return deny()
        computerLink.disconnect()
        return json(res, 200, computerLink.status())
      }
      if (path === '/api/vault') {
        if (!vault || req.url !== path) return deny()
        try {
          const data = await input(req, 64 * 1024)
          const valid = () => signedIn() && !res.destroyed
          if (!valid()) return signIn()
          const items = await vault.action(data, valid)
          if (!valid()) return signIn()
          return json(res, 200, items)
        } catch (error) {
          return json(res, 400, {
            error: error.vaultError ? error.message : 'Vault unavailable. Check access and try again.',
          })
        }
      }
      if (path === '/api/sessions/revoke') {
        if (!owner || req.url !== path) return deny()
        const data = await input(req, 2048)
        if (!signedIn()) return signIn()
        const result = sessions.revoke(owner, data)
        return json(res, result.status, result.body)
      }
      if (path === '/api/routines/key') {
        if (pairing || req.url !== path || headers.authorization !== undefined) return deny()
        const data = await input(req, 1024)
        if (!signedIn() || res.destroyed) return signIn()
        const result = await issueHookKey(runtime, data)
        if (!signedIn()) return signIn()
        return json(res, result.status, result.body)
      }
      if (path === '/api/visuals/image' || path === '/api/visuals/video') {
        const image = path.endsWith('/image')
        if (!visuals || (external && image)) return deny()
        const abort = new AbortController()
        res.once('close', () => abort.abort())
        try {
          let output
          if (image) {
            const data = await input(req)
            if (!signedIn()) return signIn()
            output = await visuals.image(data, abort.signal)
          } else {
            const shape = {
              aspect: headers['x-rgos-aspect'],
              seconds: headers['x-rgos-seconds'],
              count: headers['x-rgos-frames'],
            }
            const { length } = videoLayout(shape.aspect, shape.seconds, shape.count)
            if (
              headers['content-type'] !== 'application/octet-stream' ||
              headers['content-encoding'] ||
              headers['x-rgos-confirmed'] !== 'yes' ||
              Number(headers['content-length']) !== length
            )
              return deny()
            let size = 0
            const chunks = []
            for await (const chunk of req) {
              size += chunk.length
              if (size > length) return deny()
              chunks.push(chunk)
            }
            if (size !== length || !signedIn()) return deny()
            output = await visuals.video(shape, Buffer.concat(chunks, size), abort.signal)
          }
          if (!signedIn()) return signIn()
          res.writeHead(200, {
            'Content-Type': image ? 'image/png' : 'video/mp4',
            'Content-Length': output.length,
          })
          return res.end(output)
        } catch (e) {
          req.resume()
          return json(res, e.expose ? e.status : 400, {
            error: e.expose ? e.message : 'Check your image or video and try again.',
          })
        }
      }
      if (path === '/api/studio/visual-suggest') {
        const abort = new AbortController()
        const cancel = () => abort.abort()
        res.once('close', cancel)
        try {
          if (typeof suggest?.visual !== 'function')
            return json(res, 503, { error: 'Visual editor unavailable.' })
          const size = Number(headers['content-length'])
          const raw = headers['x-rgos-review']
          if (
            !Number.isSafeInteger(size) ||
            size < 1 ||
            size > 10 * 1024 ** 2 ||
            headers['content-type'] !== 'image/png' ||
            req.headersDistinct['content-type']?.length !== 1 ||
            headers['content-encoding'] !== undefined ||
            !raw ||
            raw.length > 12288 ||
            req.headersDistinct['x-rgos-review']?.length !== 1
          )
            return json(res, 400, { error: 'Review one PNG up to 10 MiB and check your note.' })
          const review = JSON.parse(decodeURIComponent(raw))
          // Gate the account at header time. Allocate a single bounded buffer
          // only after validation and hand it directly to the visual editor.
          async function read(signal) {
            signal.throwIfAborted()
            const image = Buffer.alloc(size)
            const stop = () => {
              if (!req.complete) req.destroy()
            }
            const timer = setTimeout(stop, 60000)
            signal.addEventListener('abort', stop, { once: true })
            try {
              let at = 0
              for await (const chunk of req.iterator({ destroyOnReturn: false })) {
                signal.throwIfAborted()
                if (at + chunk.length > size) throw Error()
                at += chunk.copy(image, at)
              }
              if (at !== size || !req.complete || res.destroyed) throw Error()
              return image
            } catch (error) {
              image.fill(0)
              throw error
            } finally {
              signal.removeEventListener('abort', stop)
              clearTimeout(timer)
            }
          }
          const plan = await suggest.visual(review, read, signedIn, abort.signal)
          if (!signedIn()) return signIn()
          return json(res, 200, plan)
        } catch (error) {
          if (res.destroyed) return
          if (!signedIn()) return signIn()
          return json(res, (error?.expose && error.status) || 400, {
            error: error?.expose ? error.message : 'Could not review these frames. Your edit is unchanged.',
          })
        } finally {
          res.off('close', cancel)
          if (!req.complete) req.resume()
        }
      }
      if (path === '/api/dictation') {
        if (!dictation || req.url !== path) return deny()
        const size = Number(headers['content-length'])
        if (
          !Number.isSafeInteger(size) || size < 2 || size > maxDictationBytes || size % 2 ||
          headers['content-encoding'] || headers['content-type'] !== 'application/octet-stream'
        ) {
          req.resume()
          return json(res, 400, { error: 'Invalid dictation audio.' })
        }
        const abort = new AbortController()
        const cancel = () => abort.abort()
        res.once('close', cancel)
        const timer = setTimeout(() => req.destroy(), 15000)
        try {
          const chunks = []
          let total = 0
          for await (const chunk of req.iterator({ destroyOnReturn: false })) {
            total += chunk.length
            if (total > size) throw Error()
            chunks.push(chunk)
          }
          clearTimeout(timer)
          if (!signedIn() || res.destroyed) return signIn()
          if (total !== size) throw Error()
          const result = await dictation(Buffer.concat(chunks, total), abort.signal)
          if (!signedIn()) return signIn()
          if (result.busy) return json(res, 429, { error: 'Dictation is busy.' })
          return json(res, 200, { text: result.text })
        } catch {
          return json(res, 503, { error: 'Could not transcribe this audio.' })
        } finally {
          clearTimeout(timer)
          res.off('close', cancel)
          if (!req.complete) req.resume()
        }
      }
      if (path === '/api/ocr') {
        if (!ocr?.available)
          return json(res, 503, { error: 'Open RGOS on a Mac with text recognition installed.' })
        if (reading) return json(res, 429, { error: 'Finish reading the current image first.' })
        const size = Number(headers['content-length'])
        if (
          !Number.isSafeInteger(size) ||
          size < 1 ||
          size > 16777216 ||
          headers['content-encoding'] ||
          headers['content-type'] !== 'application/octet-stream'
        ) {
          req.resume()
          return json(res, 400, { error: 'Choose a supported file up to 16 MB.' })
        }
        const abort = new AbortController()
        const cancel = () => abort.abort()
        res.once('close', cancel)
        reading = true
        const timer = setTimeout(() => req.destroy(), 30000)
        try {
          const chunks = []
          let total = 0
          for await (const chunk of req.iterator({ destroyOnReturn: false })) {
            total += chunk.length
            if (total > size) throw Error()
            chunks.push(chunk)
          }
          clearTimeout(timer)
          if (!signedIn()) return signIn()
          if (total !== size || res.destroyed) throw Error()
          const { text, note } = await ocr.read(Buffer.concat(chunks, total), abort.signal)
          if (!signedIn()) return signIn()
          return json(res, 200, { text, note })
        } catch (e) {
          req.resume()
          if (!res.destroyed)
            return json(res, (e?.expose && e.status) || 400, {
              error: e?.expose ? e.message : 'Couldn’t read this file on the Mac.',
            })
        } finally {
          clearTimeout(timer)
          reading = false
          res.off('close', cancel)
        }
        return
      }
      if (videoExports && path === library) {
        try {
          const raw = headers['x-rgos-export']
          if (!raw || raw.length > 1400 || req.headersDistinct['x-rgos-export']?.length !== 1) throw Error()
          const meta = JSON.parse(decodeURIComponent(raw))
          if (!meta || Object.keys(meta).sort().join(',') !== 'id,name,threadId') throw Error()
          const entry = await videoExports.submit(req, meta, {
            response: res,
            scope,
            valid: signedIn,
            hasThread: runtime.hasThread,
          })
          if (!signedIn()) return signIn()
          return json(res, 202, { entry })
        } catch (error) {
          req.resume()
          if (res.headersSent) return res.destroy()
          return json(res, error.expose ? error.status : 400, {
            error: error.expose
              ? error.message
              : 'Could not queue this video. Check the file and available space.',
          })
        }
      }
      if (path === '/api/studio/render' || path === '/api/studio/pauses') {
        if (!studio) return json(res, 503, { error: 'Studio unavailable.' })
        try {
          if (path.endsWith('/pauses')) return await studio.pauses(req, res, signedIn)
          return await studio.render(req, res, signedIn)
        } catch (error) {
          if (res.headersSent) return res.destroy()
          req.resume()
          if (error.expose) return json(res, error.status, { error: error.message })
          return json(res, 500, {
            error: path.endsWith('/pauses')
              ? 'Could not check pauses. Check the audio track and try a shorter clip.'
              : 'Could not export the video. Check storage and try a shorter clip.',
          })
        }
      }
      if (path === '/api/attachments') {
        if (!attachments) return json(res, 503, { error: 'Attachments unavailable.' })
        try {
          return json(res, 201, await attachments.upload(req, signedIn))
        } catch (error) {
          req.resume()
          if (error.expose) return json(res, error.status, { error: error.message })
          return json(res, 400, { error: 'Could not upload the file.' })
        }
      }
      if (path === '/api/chat-memory') {
        const data = await input(req)
        if (!signedIn()) return signIn()
        if (!runtime.inspectMemory || Object.keys(data).some((k) => k !== 'threadId' && k !== 'messageId'))
          return deny()
        try {
          return json(res, 200, runtime.inspectMemory(data.threadId, data.messageId))
        } catch {
          return json(res, 400, { error: 'Choose an available conversation and answer.' })
        }
      }
      if (path === '/api/documents') {
        try {
          const document = await input(req, 512 * 1024)
          if (!signedIn()) return signIn()
          if (!runtime.documents) return json(res, 503, { error: 'Documents unavailable.' })
          const result = await runtime.documents(document)
          if (!signedIn()) return signIn()
          return json(res, 200, result)
        } catch (error) {
          if (!signedIn()) return signIn()
          return json(res, (error.expose && error.statusCode) || 400, {
            error: error.expose ? error.message : 'Check this document and try again.',
          })
        }
      }
      const data = await input(req)
      if (!signedIn()) return signIn()
      if (path === '/api/subscriptions/identity') {
        if (
          pairing ||
          !subscriptions?.identity ||
          req.url !== path ||
          !['claude', 'chatgpt'].includes(data?.provider) ||
          Object.keys(data).length !== 1
        )
          return deny()
        const abort = new AbortController()
        res.once('close', () => abort.abort())
        const signal = owner ? AbortSignal.any([abort.signal, owner.readers.signal]) : abort.signal
        let result
        try {
          result = await subscriptions.identity(data.provider, signal)
        } catch {}
        if (!signedIn()) return signIn()
        return json(res, 200, publicIdentity(data.provider, result))
      }
      if (path === '/api/subscriptions/usage') {
        if (
          !subscriptions?.usage ||
          new URL(req.url, site).search ||
          !['claude', 'chatgpt', 'gemini', 'grok'].includes(data?.provider) ||
          typeof data.refresh !== 'boolean' ||
          Object.keys(data).length !== 2
        )
          return deny()
        let result
        try {
          result = await subscriptions.usage(data.provider, data.refresh)
        } catch {}
        if (!signedIn()) return signIn()
        const serverNow = Date.now()
        return json(res, 200, { ...publicUsage(result, serverNow), serverNow })
      }
      if (path === '/api/team-tasks') {
        if (!work) return json(res, 503, { error: 'Team tasks are unavailable.' })
        if (!['check', 'list', 'history', 'claim', 'update'].includes(data?.action)) return deny()
        const abort = new AbortController()
        const cancel = () => abort.abort()
        res.once('close', cancel)
        try {
          const result = await work.action(data, abort.signal)
          if (!signedIn()) return signIn()
          return json(res, 200, result)
        } catch (e) {
          if (!signedIn()) return signIn()
          return json(res, e?.expose ? (e.status ?? 400) : 503, {
            error: e?.expose ? e.message : 'Check access to Team tasks.',
          })
        } finally {
          res.off('close', cancel)
        }
      }
      if (videoExports && path.startsWith(library + '/')) {
        const command = /^([0-9a-f-]{36})\/(cancel|delete)$/.exec(path.slice(library.length + 1))
        if (
          !command ||
          !data ||
          Array.isArray(data) ||
          typeof data !== 'object' ||
          Object.keys(data).length !== 0
        )
          return deny()
        try {
          if (command[2] === 'cancel') videoExports.cancel(command[1], scope)
          else videoExports.remove(command[1], scope)
          return json(res, 200, { ok: true })
        } catch (error) {
          return json(res, error.expose ? error.status : 400, {
            error: error.expose ? error.message : 'Could not update this export.',
          })
        }
      }
      if (path === '/api/phone' && phone && !external) {
        try {
          return json(res, 200, await phone.action(data))
        } catch (error) {
          return json(res, 400, { error: error?.expose ? error.message : 'Check private access on the Mac.' })
        }
      }
      if (path === '/api/draft-recovery') {
        // Deliberately separate from the general state, transcript, service
        // worker cache, push payloads and all provider-facing context.
        if (data?.action === 'unlock' && Object.keys(data).length === 1) {
          if (!external) return json(res, 200, runtime.localDraftKey())
          const session = sessions.get(token)
          session.recovery ??= { scope: randomToken(), key: randomToken() }
          return json(res, 200, session.recovery)
        }
        if (
          data?.action === 'check' &&
          Object.keys(data).length === 3 &&
          [data.threadId, data.requestId].every(
            (v) => typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v),
          )
        ) {
          return json(res, 200, { accepted: runtime.draftReceipt(data.threadId, data.requestId) })
        }
        return deny()
      }
      if (path === '/api/logout') {
        sessions.close(token)
        if (pairing) {
          for (const response of pairedResponses) if (response !== res) response.destroy()
          pairing.logout()
          changed?.()
        }
        res.setHeader('Set-Cookie', '__Host-rgos=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0')
      } else if (path === '/api/studio/suggest' || path === '/api/avatar') {
        const avatar = path === '/api/avatar'
        const generate = avatar ? designAvatar : suggest
        if (!generate)
          return json(res, 503, { error: avatar ? 'Avatar generation unavailable.' : 'Editor unavailable.' })
        const abort = new AbortController()
        const cancel = () => abort.abort()
        res.once('close', cancel)
        try {
          const plan = await generate(data, abort.signal)
          if (!signedIn()) return deny()
          return json(res, 200, plan)
        } catch (error) {
          return json(res, (error?.expose && error.status) || 400, {
            error: error?.expose
              ? error.message
              : avatar
                ? 'Could not design an avatar.'
                : 'Could not suggest edits.',
          })
        } finally {
          res.off('close', cancel)
        }
      } else if (path === '/api/calls' || path === '/api/memory-import') {
        const importing = path === '/api/memory-import'
        const execute = importing ? runtime.importMemory : runtime.calls
        if (!execute || new URL(req.url, site).search) return deny()
        const abort = new AbortController()
        const cancel = () => abort.abort()
        res.once('close', cancel)
        try {
          const result = await execute(
            data,
            {
              key: csrf,
              valid: () => signedIn() && !res.destroyed,
              signal: external
                ? AbortSignal.any([abort.signal, sessions.get(token).readers.signal])
                : abort.signal,
            },
            integrations,
          )
          if (!signedIn()) return signIn()
          return json(res, 200, result)
        } catch (error) {
          if (!signedIn()) return signIn()
          return json(res, 400, {
            error: error?.expose
              ? error.message
              : importing
                ? 'Could not confirm this import. Check Chat memory before trying again.'
                : 'Could not verify the request. Check History and the provider before trying again.',
          })
        } finally {
          res.off('close', cancel)
        }
      } else if (path === '/api/gmail-draft') {
        try {
          const result = await runtime.gmailDraft(
            data,
            { key: csrf, valid: () => signedIn() && !res.destroyed },
            integrations,
          )
          if (!signedIn()) return signIn()
          return json(res, 200, result)
        } catch (error) {
          if (!signedIn()) return signIn()
          return json(res, 400, {
            error: error?.expose
              ? error.message
              : 'Could not verify the draft. Check its status before retrying.',
          })
        }
      } else if (path === '/api/integrations') {
        if (data?.action === 'openSetup') {
          if (external || pairing || !openComposio || !signedIn() || Object.keys(data).length !== 1)
            return deny()
          openComposio()
          return json(res, 200, { requested: true })
        }
        const abort = new AbortController()
        const cancel = () => abort.abort()
        res.once('close', cancel)
        try {
          // Content reads may span several requests. Logout must also stop
          // work already in progress, before any more excerpts are fetched.
          const reader =
            data.action === 'read'
              ? {
                  valid: () => signedIn() && !res.destroyed,
                  signal: external
                    ? AbortSignal.any([abort.signal, sessions.get(token).readers.signal])
                    : abort.signal,
                }
              : undefined
          const result = await integrations.action(data, reader)
          if (!signedIn()) return deny()
          return json(res, 200, result)
        } catch (error) {
          if (!signedIn()) return deny()
          return json(res, 400, { error: error?.expose ? error.message : 'Could not connect to Composio.' })
        } finally {
          res.off('close', cancel)
        }
      } else if (path === '/api/subscriptions') {
        try {
          if (path === '/api/subscriptions' && external && ['connect', 'cancelSignIn'].includes(data?.action))
            return deny()
          // Paired sessions cannot mutate subscriptions. Releasing a hold
          // never dispatches a task or changes model or billing settings.
          if (path === '/api/subscriptions' && data?.action === 'releaseQuota') {
            if (
              pairing ||
              !signedIn() ||
              Object.keys(data).length !== 3 ||
              typeof data.provider !== 'string' ||
              !Number.isSafeInteger(data.since)
            )
              return deny()
            const info = subscriptionsResponse(await subscriptions.status())
            if (!signedIn()) return signIn()
            runtime.releaseAllowance(data.provider, data.since)
            return json(res, 200, {
              ...info,
              message: 'Available for future tasks. Paused requests still need Resume.',
            })
          }
          const result = subscriptionsResponse(await subscriptions.action(data))
          if (!signedIn()) return signIn()
          return json(res, 200, result)
        } catch (error) {
          const message =
            error?.expose === true && typeof error.message === 'string'
              ? error.message
              : 'Could not update this connection. Please try again.'
          return json(res, 400, { error: message })
        }
      } else if (path === '/api/action') {
        try {
          return json(res, 200, (await runtime.action(data)) ?? {})
        } catch (error) {
          if (error?.expose === true && typeof error.message === 'string')
            return json(res, 400, { error: error.message })
          return json(res, 400, {
            error: 'Could not save this change. Check the name, members and model order.',
          })
        }
      } else if (path === pushPath + 'preferences') {
        if (owner && owner.endpoint !== data.endpoint) return deny()
        const settings =
          data.settings === undefined
            ? push.preferences(data.endpoint)
            : push.configure(data.endpoint, data.settings)
        return json(res, 200, settings)
      } else if (path === pushPath + 'check') {
        if (owner && owner.endpoint !== data.endpoint) return deny()
        const fields = ['endpoint', 'revision', 'threadId', 'auth']
        if (
          req.url !== path ||
          !push?.check ||
          Object.keys(data).length !== fields.length ||
          !fields.every((key) => typeof data[key] === 'string' && data[key].length > 0) ||
          data.endpoint.length > 4096 ||
          data.auth.length > 128 ||
          data.revision.length > 128
        )
          return deny()
        const label = runtime.alertBot?.(data.threadId)
        if (!label || !signedIn() || res.destroyed) return deny()
        const result = await push.check({ ...data, label })
        if (!signedIn()) return signIn()
        return json(res, 200, result)
      } else if (path === pushPath + 'test' && pairing) {
        const result = await push.test()
        return result.sent
          ? json(res, 200, { ok: true })
          : json(res, 503, { error: 'Check task alerts on this device.' })
      } else if (path === pushPath + 'subscribe') {
        const { p256dh, auth } = data.keys ?? data
        const prior = owner && sessions.owner(data.endpoint)
        if (prior && prior !== owner) return deny()
        await push.subscribe({ endpoint: data.endpoint, keys: { p256dh, auth } }, { paired: !!pairing })
        if (owner) {
          if (!signedIn()) return signIn()
          const old = owner.endpoint
          owner.endpoint = data.endpoint
          if (old && old !== data.endpoint) push.unsubscribe(old)
        }
        if (pairing || owner) changed?.()
      } else if (path === pushPath + 'unsubscribe') {
        if (owner && owner.endpoint !== data.endpoint) return deny()
        await push.unsubscribe(data.endpoint)
        if (owner) delete owner.endpoint
        if (pairing || owner) changed?.()
      } else return json(res, 404, { error: 'Unknown action.' })
      return json(res, 200, { ok: true })
    } catch (err) {
      if (!res.headersSent)
        json(res, err?.code === 'ENOENT' ? 404 : 400, { error: 'Request could not be completed.' })
      else res.end()
    }
  })
  return server
}
