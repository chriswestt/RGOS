// Dedicated listener for Composio. Never mount these routes on the RGOS
// chat server or use its owner credentials for an incoming delivery.
// https://docs.composio.dev/docs/setting-up-triggers/subscribing-to-events
import { createHmac, timingSafeEqual } from 'node:crypto'
import { createServer } from 'node:http'

const bodyLimit = 512 * 1024
const loopback = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const results = new Set([200, 202, 400, 409, 429, 503])
const single = (h, name) => (h[name]?.length === 1 ? h[name][0] : undefined)
const record = (v) => v !== null && typeof v === 'object' && !Array.isArray(v)
const fresh = (timestamp, now) => Math.abs(now() - Number(timestamp) * 1000) <= 300000

function signed(raw, id, timestamp, signature, secret) {
  // Composio uses the UTF-8 secret as supplied. During rotation, multiple
  // versioned signatures can share one header, separated by spaces.
  const expected = createHmac('sha256', secret)
    .update(id + '.' + timestamp + '.')
    .update(raw)
    .digest('base64')
  const bytes = Buffer.from(expected)
  return signature
    .split(' ')
    .some(
      (token) => /^v1,[A-Za-z0-9+/]{43}=$/.test(token) && timingSafeEqual(bytes, Buffer.from(token.slice(3))),
    )
}

function checkRequest(req) {
  const h = req.headersDistinct
  if (req.url !== '/composio/events') return 404
  if (req.method !== 'POST') return 405
  if (
    !single(h, 'host') ||
    h.authorization ||
    h['proxy-authorization'] ||
    h.cookie ||
    h.origin ||
    h.referer ||
    h['x-csrf-token'] ||
    Object.keys(h).some(
      (name) => name.startsWith('sec-fetch-') && (name !== 'sec-fetch-mode' || single(h, name) !== 'cors'),
    )
  )
    return 403
  if (
    h.trailer ||
    h['content-encoding'] ||
    !/^application\/json(?:\s*;\s*charset\s*=\s*(?:"utf-8"|utf-8))?$/i.test(single(h, 'content-type') || '')
  )
    return 415
  if (Number(req.headers['content-length']) > bodyLimit) return 413
}

async function receive(req, res, secret, deliver, now) {
  const h = req.headersDistinct
  const id = single(h, 'webhook-id')
  const timestamp = single(h, 'webhook-timestamp')
  const signature = single(h, 'webhook-signature')
  if (
    !id ||
    !/^[A-Za-z0-9._:-]{1,256}$/.test(id) ||
    !timestamp ||
    !/^(?:0|[1-9]\d{0,11})$/.test(timestamp) ||
    !signature ||
    !fresh(timestamp, now)
  )
    return 401
  const parts = []
  let length = 0
  for await (const part of req.iterator({ destroyOnReturn: false })) {
    length += part.length
    if (length > bodyLimit) return 413
    parts.push(part)
  }
  if (!req.complete || req.rawTrailers.length || !length || res.destroyed || res.writableEnded) return 400
  const raw = Buffer.concat(parts, length)
  if (!fresh(timestamp, now) || !signed(raw, id, timestamp, signature, secret)) return 401
  let payload
  try {
    payload = JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(raw))
  } catch {
    return 400
  }
  if (!record(payload) || typeof payload.type !== 'string' || !payload.type.startsWith('composio.'))
    return 400
  if (payload.type !== 'composio.trigger.message') return 200
  if (
    typeof payload.id !== 'string' ||
    !payload.id.trim() ||
    typeof payload.timestamp !== 'string' ||
    !Number.isFinite(Date.parse(payload.timestamp)) ||
    !record(payload.metadata) ||
    !record(payload.data)
  )
    return 400
  const status = await deliver(payload)
  return results.has(status) ? status : 503
}

export function createSignedReceiver({ secret, deliver, now = Date.now }) {
  if (
    typeof secret !== 'string' ||
    !secret.trim() ||
    typeof deliver !== 'function' ||
    typeof now !== 'function'
  )
    throw Error('Check the Composio signing credential and event handler.')
  let inFlight = 0
  const server = createServer(
    {
      maxHeaderSize: 8192,
      headersTimeout: 3000,
      requestTimeout: 3000,
      connectionsCheckingInterval: 500,
      keepAliveTimeout: 2000,
    },
    async (req, res) => {
      function reply(status) {
        if (res.destroyed || res.writableEnded) return
        if (!req.complete) {
          res.setHeader('Connection', 'close')
          req.resume()
        }
        res.writeHead(status, {
          'Content-Type': 'application/json',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        })
        res.end(status === 200 || status === 202 ? '{"ok":true}' : '{"ok":false}')
      }
      if (!loopback.has(server.address()?.address) || !loopback.has(req.socket.remoteAddress))
        return reply(403)
      const denial = checkRequest(req)
      if (denial) return reply(denial)
      if (inFlight >= 8) return reply(429)
      inFlight++
      // Composio expects a response within three seconds. A late callback
      // keeps its slot until settled so the forwarding work stays bounded.
      const timer = setTimeout(() => reply(503), 2800).unref()
      try {
        reply(await receive(req, res, secret, deliver, now))
      } catch {
        reply(503)
      } finally {
        clearTimeout(timer)
        inFlight--
      }
    },
  )
  server.maxConnections = 32
  return server
}
