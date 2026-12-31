// Actual WebSocket and RFB sessions on both sides of the RGOS worker.
// HTTP uses loopback, with the same Host and Origin as a private HTTPS proxy.
// The upstream computer, API credentials, desktop and pixels are synthetic.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { request } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { setTimeout as wait } from 'node:timers/promises'
import { connect, RfbServerConnection, security } from 'rfb2'
import { createWebSocketStream, WebSocket, WebSocketServer } from 'ws'
import { createComputerConnection } from './computer.mjs'
import { createApp } from './http.mjs'

const botId = randomUUID(),
  other = randomUUID(),
  machine = randomUUID()
const apiKey = 'sk_private-fixture-key',
  password = 'vnc-fixture-only'
const host = {
  origin: 'https://private.example.test',
  secret: 'private-loopback-fixture-owner-only-' + randomUUID(),
}
const api = '/api/computer/bot'
const pixels = Buffer.from([128, 0, 64, 0, 0, 128, 192, 0])
const desktopName = 'sensitive-desktop-name',
  clipboard = 'private-clipboard-fixture'
const proof = (state, action, fields = {}) => ({
  botId,
  revision: state.revision,
  action,
  confirmed: true,
  ...fields,
})
const remoteControl = (state) => proof(state, 'control', { takeover: state.takeover })
const watch = (state) => proof(state, 'watch')

async function until(predicate) {
  for (let i = 0; i < 200; i++) {
    if (predicate()) return
    await wait(10)
  }
  assert.fail('Live display did not settle')
}
async function fixture(t, options = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'rgos-display-'))
  const upstream = new WebSocketServer({ host: '127.0.0.1', port: 0 })
  await once(upstream, 'listening')
  const calls = [],
    dials = [],
    inputs = [],
    connections = [],
    sockets = new Set()
  const source = {
    id: machine,
    os: 'linux',
    status: 'running',
    vnc_password: password,
    name: desktopName + ' ' + password,
    desktop_api_token: 'secret-desktop-field',
  }
  let hold
  upstream.on('connection', (socket) => {
    // Deliberately send the RFB greeting here. The 12 bytes can arrive in
    // the same TCP read as the HTTP upgrade on a fast desktop.
    const stream = createWebSocketStream(socket)
    stream.on('error', () => {})
    const desktop = new RfbServerConnection(stream, { name: desktopName, width: 2, height: 1, password })
    connections.push(desktop)
    desktop.on('error', () => {})
    desktop.on('pointer', (event) => inputs.push(['pointer', event]))
    desktop.on('key', (event) => inputs.push(['key', event]))
    desktop.on('clipboard', (text) => inputs.push(['clipboard', text]))
    desktop.on('updateRequest', () => {
      desktop.cutText(clipboard)
      desktop.sendUpdate([{ type: 'pixels', x: 0, y: 0, width: 2, height: 1, data: pixels }])
    })
  })
  const dialTarget = 'ws://127.0.0.1:' + upstream.address().port
  const computer = createComputerConnection({
    directory,
    key: apiKey,
    id: machine,
    hasBot: (id) => id === botId || id === other,
    async fetchImpl(url, init) {
      calls.push({ url, init })
      const base = 'https://www.orgo.ai/api/computers/' + machine
      if (init.method !== 'GET' || init.headers.Authorization !== 'Bearer ' + apiKey)
        throw Error('Unexpected call')
      if (url === base) {
        if (hold) {
          const pending = hold
          hold = undefined
          pending.signal = init.signal
          if (pending.cancelOnAbort)
            init.signal.addEventListener('abort', () => pending.release.reject(Error('Cancelled')), {
              once: true,
            })
          await pending.release.promise
        }
        return Response.json(source)
      }
      if (url === base + '/screens') return Response.json({ screens: [] })
      if (url === base + '/vnc-password') return Response.json({ password })
      throw Error('Unexpected path')
    },
    dialDisplay(id, value) {
      dials.push({ id, value })
      return new WebSocket(dialTarget)
    },
  })
  const server = createApp({
    computer,
    runtime: { snapshot: async () => ({}) },
    push: { publicKey: null, hasDevices: () => false },
    ...options,
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  const origin = options.origin ?? 'http://127.0.0.1:' + port
  const headers = { host: new URL(origin).host, origin }
  t.after(() => {
    for (const ws of sockets) ws.terminate()
    computer.close()
    for (const ws of upstream.clients) ws.terminate()
    upstream.close()
    server.close()
    server.closeAllConnections()
    rmSync(directory, { recursive: true, force: true })
  })
  function http(path, session = {}, data, expected = 200) {
    return new Promise((resolve, reject) => {
      const req = request(
        {
          hostname: '127.0.0.1',
          port,
          path,
          agent: false,
          method: data ? 'POST' : 'GET',
          headers: {
            ...headers,
            'content-type': 'application/json',
            cookie: session.cookie ?? '',
            'x-csrf-token': session.csrf ?? '',
          },
        },
        async (res) => {
          try {
            const chunks = []
            for await (const chunk of res) chunks.push(chunk)
            const raw = Buffer.concat(chunks).toString()
            for (const token of [apiKey, password, host.secret, desktopName, source.desktop_api_token])
              assert(!raw.includes(token), 'Sensitive desktop data in HTTP response')
            assert.equal(res.statusCode, expected, path)
            resolve({ data: JSON.parse(raw), cookie: res.headers['set-cookie']?.[0]?.split(';')[0] })
          } catch (error) {
            reject(error)
          }
        },
      )
      req.on('error', reject)
      req.end(data ? JSON.stringify(data) : undefined)
    })
  }
  async function login() {
    const auth = options.pairing
      ? await http('/api/pair', {}, { action: 'poll', ticket: 'valid' })
      : options.origin
        ? await http('/api/login', {}, { key: host.secret })
        : {}
    const { data } = await http('/api/state', auth)
    assert.equal(
      data.ownerComputer,
      options.origin && options.ownerComputer && !options.pairing ? true : undefined,
    )
    return { csrf: data.csrf, cookie: auth.cookie }
  }
  const status = async (session) => (await http(api + '?botId=' + botId, session)).data
  const action = async (session, input, code) => (await http(api, session, input, code)).data
  async function assign(session) {
    const current = await status(session)
    const result = await action(session, proof(current, 'assign', { id: machine }))
    assert.equal(result.state, 'running')
    return result
  }
  function open(session, data, { header = {}, path = '', binary = false } = {}) {
    const ws = new WebSocket('ws://127.0.0.1:' + port + api + '/live' + path, {
      headers: { ...headers, cookie: session.cookie ?? '', 'sec-fetch-site': 'same-origin', ...header },
      handshakeTimeout: 2000,
    })
    sockets.add(ws)
    const frames = []
    const closed = new Promise((resolve) =>
      ws.once('close', (_code, reason) => {
        sockets.delete(ws)
        if (reason.length) frames.push(reason)
        resolve()
      }),
    )
    ws.on('error', () => {})
    ws.on('message', (bytes) => frames.push(bytes))
    let upgraded = false
    ws.once('open', () => {
      upgraded = true
      ws.send(JSON.stringify({ csrf: session.csrf, ...data }), { binary })
    })
    return { ws, closed, frames, upgraded: () => upgraded }
  }
  async function reject(session, data, opts) {
    const before = [calls.length, dials.length]
    const connection = open(session, data, opts)
    await until(() => connection.ws.readyState === WebSocket.CLOSED)
    if (opts?.beforeUpgrade) assert.equal(connection.upgraded(), false, 'Unexpected WebSocket upgrade')
    assert.equal(connection.frames.length, 0, 'Denied clients must receive no frames or diagnostics')
    assert.deepEqual([calls.length, dials.length], before, 'Denied before contacting the desktop provider')
  }
  async function view(session, data, waitForPixels = true) {
    const { ws, frames, closed } = open(session, data)
    await once(ws, 'open')
    const stream = createWebSocketStream(ws)
    stream.on('error', () => {})
    const client = await connect({
      stream,
      security: [security.None],
      pixelFormat: 'bgrx',
      initialUpdate: false,
      autoUpdate: false,
      timeout: 3000,
    })
    client.on('error', () => {})
    assert.equal(client.name, 'RGOS')
    assert.deepEqual([client.width, client.height], [2, 1])
    if (!waitForPixels) return { client, ws, closed }
    const update = once(client, 'update', { signal: AbortSignal.timeout(2500) })
    client.requestUpdate(false)
    const [{ rects }] = await update
    assert.equal(rects.length, 1)
    assert.deepEqual(Buffer.from(rects[0].data), pixels)
    assert.deepEqual(dials.at(-1), { id: machine, value: password })
    const raw = Buffer.concat(frames)
    for (const token of [
      apiKey,
      password,
      host.secret,
      desktopName,
      clipboard,
      source.desktop_api_token,
      data.takeover,
    ].filter(Boolean))
      assert(!raw.includes(token), 'Sensitive data crossed the pixel relay')
    return { client, ws, closed }
  }
  async function disconnected(connection) {
    await until(() => connection.ws.readyState === WebSocket.CLOSED && upstream.clients.size === 0)
    await connection.closed
  }
  return {
    directory,
    delayRecord(cancelOnAbort = false) {
      hold = { cancelOnAbort, release: Promise.withResolvers() }
      return hold
    },
    source,
    inputs,
    dials,
    calls,
    connections,
    login,
    assign,
    http,
    action,
    status,
    view,
    reject,
    disconnected,
    open,
  }
}

test('live display requires exact local origin, route, CSRF, assigned bot, confirmation and current revision', async (t) => {
  const f = await fixture(t)
  const session = await f.login()
  const assigned = await f.assign(session)
  const data = watch(assigned)
  await f.reject(session, data, { beforeUpgrade: true, header: { origin: 'https://foreign.example.test' } })
  await f.reject(session, data, { beforeUpgrade: true, header: { host: 'foreign.example.test' } })
  await f.reject(session, data, { beforeUpgrade: true, header: { 'sec-fetch-site': 'cross-site' } })
  await f.reject(session, data, { beforeUpgrade: true, path: '?watch=1' })
  await f.reject(session, data, { binary: true })
  for (const changes of [
    { csrf: 'wrong' },
    { confirmed: false },
    { botId: other },
    { botId: randomUUID() },
    { revision: randomUUID() },
    { action: 'control', takeover: randomUUID() },
    { unknown: 'extra' },
    { action: 'resume' },
  ])
    await f.reject(session, { ...data, ...changes })
  assert.equal(f.connections.length, 0)
})

test('hosted owners must opt in and a paired phone cannot open live display', async (t) => {
  for (const options of [
    host,
    { ...host, ownerComputer: true, pairing: { paired: () => true, poll: (ticket) => ticket === 'valid' } },
  ]) {
    const f = await fixture(t, options)
    const session = await f.login()
    const current = await f.status(session)
    await f.action(session, proof(current, 'assign', { id: machine }), 403)
    await f.reject(session, watch(current), { beforeUpgrade: true })
  }
})

test('watch shows only pixels, blocks input and disconnects when the owner pauses', async (t) => {
  const f = await fixture(t)
  const session = await f.login()
  const assigned = await f.assign(session)
  for (const attempt of [(client) => client.pointerEvent(0, 0, 1), (client) => client.keyEvent(97, true)]) {
    const watching = await f.view(session, watch(assigned))
    watching.client.updateClipboard('never share this')
    attempt(watching.client)
    await f.disconnected(watching)
    assert.deepEqual(f.inputs, [])
  }
  const watching = await f.view(session, watch(assigned))
  await f.reject(session, watch(assigned))
  const paused = await f.action(session, proof(assigned, 'pause'))
  await f.disconnected(watching)
  assert.equal(paused.paused, true)
  assert.ok(paused.takeover)
  await f.reject(session, watch(assigned))
  await f.reject(session, watch(paused))
  assert.deepEqual(f.inputs, [])
})

test('takeover belongs to the confirming owner session for one pause and ends on hand-back or logout', async (t) => {
  const f = await fixture(t, { ...host, ownerComputer: true })
  const owner = await f.login(),
    second = await f.login()
  const assigned = await f.assign(owner)
  await f.reject({ csrf: owner.csrf }, watch(assigned), { beforeUpgrade: true })
  const paused = await f.action(owner, proof(assigned, 'pause'))
  const data = remoteControl(paused)
  assert.ok(data.takeover)
  for (const session of [owner, second]) assert.equal((await f.status(session)).takeover, undefined)
  await f.reject(second, data)
  await f.reject(owner, { ...data, takeover: randomUUID() })
  await f.reject(owner, proof(paused, 'control'))
  await f.reject(owner, { ...data, revision: assigned.revision })
  const control = await f.view(owner, data)
  await f.reject(owner, data)
  for (const session of [owner, second]) await f.action(session, proof(paused, 'resume'), 409)
  control.client.updateClipboard('owner clipboard')
  control.client.pointerEvent(1, 0, 1)
  control.client.pointerEvent(1, 0, 0)
  control.client.keyEvent(97, true)
  control.client.keyEvent(97, false)
  await until(() => f.inputs.length >= 4)
  assert.deepEqual(f.inputs, [
    ['pointer', { x: 1, y: 0, buttons: 1 }],
    ['pointer', { x: 1, y: 0, buttons: 0 }],
    ['key', { keysym: 97, down: true }],
    ['key', { keysym: 97, down: false }],
  ])
  control.ws.close()
  await f.disconnected(control)
  // The same tab may intentionally reopen control only while still paused.
  const reopened = await f.view(owner, data)
  reopened.ws.close()
  await f.disconnected(reopened)
  const active = await f.action(owner, proof(paused, 'resume'))
  await f.reject(owner, data)
  const next = await f.action(owner, proof(active, 'pause'))
  assert.notEqual(next.takeover, paused.takeover)
  await f.reject(owner, { ...remoteControl(next), takeover: paused.takeover })
  const final = await f.view(owner, remoteControl(next))
  await f.http('/api/logout', owner, {})
  await f.disconnected(final)
  await f.reject(owner, remoteControl(next), { beforeUpgrade: true })
  await f.reject(second, remoteControl(next))
  assert.equal((await f.status(second)).paused, true)
  const files = readdirSync(f.directory)
  assert(files.length > 0)
  for (const file of files) {
    const data = readFileSync(join(f.directory, file))
    for (const value of [apiKey, password, paused.takeover, next.takeover, owner.csrf, owner.cookie])
      assert(!data.includes(value), 'Temporary credentials must stay out of the assignment store')
  }
})

test('a delayed display credential is discarded if the owner pauses during connection', async (t) => {
  const f = await fixture(t)
  const owner = await f.login()
  const assigned = await f.assign(owner)
  const delay = f.delayRecord()
  const pending = f.open(owner, watch(assigned))
  await until(() => delay.signal)
  const paused = await f.action(owner, proof(assigned, 'pause'))
  assert.equal(paused.paused, true)
  assert.equal(delay.signal.aborted, true)
  delay.release.resolve()
  await f.disconnected(pending)
  assert.equal(pending.frames.length, 0)
  assert.equal(f.dials.length, 0)
})

for (const event of ['close', 'logout'])
  test('cancel a pending display password lookup on ' + event, async (t) => {
    const f = await fixture(t, { ...host, ownerComputer: true })
    const owner = await f.login()
    const assigned = await f.assign(owner)
    const paused = await f.action(owner, proof(assigned, 'pause'))
    const delay = f.delayRecord(true)
    const pending = f.open(owner, remoteControl(paused))
    await until(() => delay.signal)
    if (event === 'close') pending.ws.close()
    else await f.http('/api/logout', owner, {})
    await until(() => delay.signal.aborted)
    await f.disconnected(pending)
    assert.equal(pending.frames.length, 0)
    assert.equal(f.dials.length, 0)
    // The cancelled handshake must promptly release the viewer reservation.
    const resumed = await f.action(event === 'close' ? owner : await f.login(), proof(paused, 'resume'))
    assert.equal(resumed.paused, false)
  })

test('invalid upstream identities and secrets fail closed without sending provider errors', async (t) => {
  const f = await fixture(t)
  const owner = await f.login()
  const assigned = await f.assign(owner)
  const source = { ...f.source }
  for (const change of [
    { id: randomUUID() },
    { status: 'suspended' },
    { permissions: { canView: false } },
    { permissions: { canWrite: false } },
    { vnc_password: apiKey },
    { vnc_password: 'sk_unrelated-key' },
  ]) {
    Object.assign(f.source, source, { permissions: undefined }, change)
    const result = f.open(owner, watch(assigned))
    await f.disconnected(result)
    assert.equal(result.frames.length, 0)
    assert.equal(f.dials.length, 0)
  }
  Object.assign(f.source, source, { permissions: undefined, vnc_password: undefined })
  const live = await f.view(owner, watch(assigned))
  assert(f.calls.at(-1).url.endsWith('/vnc-password'))
  live.ws.close()
  await f.disconnected(live)
})

test('private control cannot send input before the first screen update', async (t) => {
  const f = await fixture(t)
  const owner = await f.login()
  const assigned = await f.assign(owner)
  const paused = await f.action(owner, proof(assigned, 'pause'))
  const unpainted = await f.view(owner, remoteControl(paused), false)
  unpainted.client.keyEvent(97, true)
  await f.disconnected(unpainted)
  assert.deepEqual(f.inputs, [])
  assert((await f.status(owner)).paused)
})
