import { mkdirSync, existsSync } from 'node:fs'
import { createServer } from 'node:http'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { fileURLToPath } from 'node:url'
import { createVisuals } from './visuals.mjs'
import { createApp, validateAccess } from './http.mjs'
import { hostComputer, hostContext } from './computer.mjs'
import { createPostiz } from './postiz.mjs'
import { createComputerLink } from './noca.mjs'
import { openLibrary } from './library.mjs'
import { pageReader } from './browse.mjs'
import { createVault } from './vault.mjs'
import { createRuntime } from './runtime.mjs'
import { createBotComputer } from './bot-computer.mjs'
import { createBotBrowser } from './bot-browser.mjs'
import { veiler } from './veil.mjs'
import { createAvatar } from './avatar.mjs'
import { workspaceApps } from './composio-project.mjs'
import { createWorkService } from './work-service.mjs'
import { createSubscriptions } from './subscriptions.mjs'
import { sweepVision } from './vision.mjs'
import { createOCR } from './ocr.mjs'
import { createDictation } from './dictation.mjs'
import { createPhoneHost } from './phone-host.mjs'
import { createPush } from './push.mjs'
import { openStorage } from './storage.mjs'
import { createAttachments } from './attachments.mjs'
import { sweepStudioScratch } from './studio.mjs'

process.umask(0o077)
// Upgraded service definitions may still have obsolete credentials. Do not
// read them into a service or pass them through to children.
delete process.env.RGOS_OE_TEAM
delete process.env.RGOS_WORK_BOARD
let vaultKey = process.env.RGOS_VAULT_KEY
delete process.env.RGOS_VAULT_KEY
process.emit('rgos:vault', (key) => {
  vaultKey = key
})
const origin = process.env.RGOS_ORIGIN
const secret = process.env.RGOS_OWNER_KEY
const port = process.env.RGOS_PORT || '4317'
if (!/^\d{1,5}$/.test(port) || Number(port) > 65535) throw Error('Invalid RGOS_PORT.')
validateAccess({ origin, secret })
const dist = fileURLToPath(new URL('../dist/', import.meta.url))
if (!existsSync(join(dist, 'index.html'))) throw Error('Run npm run build in rgos first.')
const data = process.env.RGOS_DATA_DIR || join(homedir(), '.rgos', 'data')
const listeners = new Set()
const server = createServer()
// A part of a big file over a slow link can take longer than Node's five
// minutes. A connection that goes silent is dropped by the upload itself.
server.requestTimeout = 30 * 60 * 1000
let subscriptions, runtime, work, push, phone, storage, attachments, scheduler, computerLink

function onChange(event) {
  for (const fn of listeners) fn()
  if (event.type === 'run' && ['done', 'paused', 'error'].includes(event.status)) {
    Promise.resolve()
      .then(() => {
        const deliveries = []
        for (const alert of runtime.alertsFor(event)) {
          // A local alert failure must not interrupt independent Web Push deliveries.
          try {
            process.emit('rgos:task-alert', alert)
          } catch {
            console.warn('Mac alert unavailable.')
          }
          deliveries.push(push.notify(alert), phone?.notify(alert))
        }
        return Promise.all(deliveries)
      })
      .catch(() => console.warn('Push unavailable. Check device subscriptions.'))
  }
}
function shutdown() {
  clearInterval(scheduler)
  server.close()
  server.closeAllConnections()
  subscriptions?.close()
  phone?.close()
  attachments?.close()
  computerLink?.close()
  runtime?.close()
  work?.close()
  push?.close()
}

server.on('error', () => {
  console.error('RGOS could not bind to the local port. Check RGOS_PORT.')
  process.exitCode = 1
  shutdown()
})
// Bind first. Opening the chat store recovers interrupted jobs, which would
// otherwise pause active work if a second copy tried to use the same port.
server.listen(Number(port), '127.0.0.1', () => {
  mkdirSync(data, { recursive: true, mode: 0o700 })
  try {
    storage = openStorage({ directory: data })
    // Closing HTTP sockets does not cancel every writer. An already confirmed
    // sign-in, for example, can still finish its probe and save settings.
    // Keep exclusive ownership until this process exits.
    process.once('exit', () => storage.close())
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
    return shutdown()
  }
  try {
    sweepVision(data)
  } catch {
    console.warn('Could not inspect interrupted image reviews. Check private storage permissions.')
  }
  subscriptions = createSubscriptions({
    directory: data,
    remote: Boolean(origin),
    onAccountChange: (id) => runtime.subscriptionChanged(id),
    onModelsChange: () => onChange({ type: 'models' }),
  })
  const { availability, runWithFallback } = subscriptions
  push = createPush({ path: join(data, 'push.sqlite'), contact: process.env.RGOS_PUSH_CONTACT })
  attachments = createAttachments({ directory: data, storage })
  work = createWorkService({ path: join(data, 'tasks.sqlite') })
  const key =
    typeof vaultKey === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(vaultKey)
      ? Buffer.from(vaultKey, 'base64')
      : undefined
  const vault = createVault({ directory: data, key })
  vaultKey = undefined
  const integrations = workspaceApps({ vault })
  computerLink = createComputerLink({ directory: data, changed: () => onChange({ type: 'computer' }) })
  const computer = hostComputer({ directory: data, socket: process.env.RGOS_BROWSER_SOCKET })
  const aboutHost = hostContext(computer)
  const browse = pageReader(process.env.RGOS_BROWSER_SOCKET)
  // The bots' own computer and browser, separate services on this host.
  const botComputer = createBotComputer({ socketPath: process.env.RGOS_COMPUTER_SOCKET, vault })
  const webSocket = process.env.RGOS_WEB_SOCKET
  const botBrowser = webSocket
    ? (hooks) => createBotBrowser({ socketPath: webSocket, veil: veiler(vault), computer: botComputer, ...hooks })
    : undefined
  runtime = createRuntime({
    browse,
    botBrowser,
    library: openLibrary(process.env.RGOS_LIBRARY_FILE),
    vaultContext: async (job, signal) =>
      [vault && (await integrations.context(job, signal)), aboutHost(job)].filter(Boolean).join('\n') || undefined,
    containsSecret: vault?.containsSecret,
    absorb: vault?.absorb,
    postiz: vault && createPostiz({ vault }),
    work,
    path: join(data, 'chat.sqlite'),
    availability,
    runWithFallback,
    onChange,
    attachments,
    computerLink,
    botComputer,
    integrations,
    vault,
    // Bots work with tools unless this installation switches that off.
    agentTurns: process.env.RGOS_AGENT_TURNS !== 'off',
    agentSlots: /^[1-8]$/.test(process.env.RGOS_AGENT_SLOTS ?? '') ? Number(process.env.RGOS_AGENT_SLOTS) : undefined,
  })
  const protectedRuntime = storage.protect(runtime)
  const tick = () =>
    runtime
      .tick(protectedRuntime.action)
      .catch(() => console.warn('Could not run routines. Check local storage.'))
  scheduler = setInterval(tick, 30000)
  void tick()
  try {
    sweepStudioScratch(data)
  } catch {
    console.warn('Could not inspect interrupted Studio work. Check private storage permissions.')
  }
  const { image, status } = createVisuals({
    app: process.env.RGOS_IMAGES_APP,
    directory: data,
    ffmpegDirs: [],
  })
  const services = {
    browserEnabled: !!browse,
    vault,
    computerLink,
    macAlerts: process.listenerCount('rgos:task-alert') > 0,
    visuals: { image, status },
    dictation: createDictation(),
    ocr: createOCR({ binary: process.env.RGOS_OCR_BIN || null }),
    changed: () => onChange({ type: 'phone' }),
    dist,
    runtime: protectedRuntime,
    computer,
    subscriptions,
    integrations,
    openComposio: process.listenerCount('rgos:open-composio')
      ? () => process.emit('rgos:open-composio')
      : undefined,
    work,
    designAvatar: createAvatar({ runWithFallback: protectedRuntime.runEditor, runtime: protectedRuntime }),
    attachments,
    subscribe(fn) {
      listeners.add(fn)
      return () => listeners.delete(fn)
    },
  }
  if (!origin)
    phone = createPhoneHost({
      services,
      makePush: (origin) =>
        createPush({ path: join(data, 'phone-push.sqlite'), contact: origin, onExpired: services.changed }),
    })
  createApp({
    ...services,
    server,
    origin,
    secret,
    push,
    phone,
  })
  console.log('RGOS is ready at ' + (origin || 'http://127.0.0.1:' + server.address().port))
})
process.once('SIGTERM', shutdown)
process.once('SIGINT', shutdown)
