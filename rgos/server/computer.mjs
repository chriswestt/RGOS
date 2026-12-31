import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createBotComputers } from './bot-computers.mjs'

// Single-owner Orgo adapter. Provider records can contain a VNC
// password and internal addresses. Return only the public fields below.
const states = new Set([
  'creating',
  'running',
  'restarting',
  'updating',
  'suspending',
  'suspended',
  'resuming',
  'frozen',
  'stopped',
  'error',
  'deleted',
])
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const png = Buffer.from('89504e470d0a1a0a', 'hex')
const jpeg = Buffer.from('ffd8ff', 'hex')
const size = (n) => Number.isSafeInteger(n) && n > 0
const screenId = /^(?:default|screen-[1-9]\d{0,4})$/

// Never pass the X display name or the VNC and websocket ports to the app.
function displays(screens) {
  const output = new Map()
  for (const screen of screens) {
    const id = screen?.id
    if (typeof id !== 'string' || !screenId.test(id)) continue
    const { width, height } = screen
    output.set(id, size(width) && size(height) ? { id, width, height } : { id })
  }
  return [...output.values()]
}

async function readOrgo(fetchImpl, key, path, image = false, launch) {
  const response = await fetchImpl(`https://www.orgo.ai/api${path}`, {
    method: launch ? 'POST' : 'GET',
    ...(launch && { body: launch }),
    redirect: 'error',
    cache: 'no-store',
    signal: AbortSignal.timeout(8000),
    headers: {
      ...(launch && { 'Content-Type': 'application/json' }),
      Authorization: `Bearer ${key}`,
      Accept: image ? 'image/png, image/jpeg' : 'application/json',
    },
  })
  const mime = response.headers.get('content-type')?.split(';')[0].trim().toLowerCase()
  const allowed = image ? mime === 'image/png' || mime === 'image/jpeg' : mime === 'application/json'
  if (!response.ok || !allowed || !response.body) {
    await response.body?.cancel()
    throw Object.assign(Error('Computer unavailable'), { status: response.status })
  }
  const chunks = []
  let total = 0
  for await (const chunk of response.body) {
    total += chunk.byteLength
    if (total > (image ? 8 * 1024 * 1024 : 256 * 1024)) throw new Error('Response too large')
    chunks.push(chunk)
  }
  const bytes = Buffer.concat(chunks, total)
  if (!image) return JSON.parse(bytes.toString('utf8'))
  const signature = mime === 'image/png' ? png : jpeg
  if (!bytes.subarray(0, signature.length).equals(signature)) throw new Error('Invalid image')
  return bytes
}

// Check the entire label before truncating. Otherwise a credential near the
// end of a long label can still disclose its prefix in the desktop picker.
function computerLabel(record, key, limit) {
  if (typeof record.name !== 'string') return
  const label = record.name.replace(/[\p{Cc}\p{Cf}]/gu, '').trim()
  if (!label || /sk_|bearer|https?:|password|token/i.test(label)) return
  for (const secret of [key, record.vnc_password, record.desktop_api_token]) {
    if (typeof secret === 'string' && secret && label.includes(secret)) return
  }
  return label.slice(0, limit)
}

function summary(record) {
  if (
    typeof record?.id !== 'string' ||
    !uuid.test(record.id) ||
    !states.has(record.status) ||
    record.permissions?.canView === false ||
    record.lock
  )
    return null
  const info = { state: record.asleep && record.status === 'running' ? 'suspended' : record.status }
  const disk = record.disk_size_gb ?? record.instance_details?.disk_size_gb
  if (size(disk)) info.diskGB = disk
  if (size(record.ram)) info.ramGB = record.ram
  return info
}

export function createComputer({ key, id, fetchImpl = globalThis.fetch }) {
  const configured =
    typeof key === 'string' && key.length > 0 && !/\s/.test(key) && typeof id === 'string' && uuid.test(id)

  async function read(suffix, image = false) {
    if (!configured) throw new Error('Computer is not configured')
    return readOrgo(fetchImpl, key, `/computers/${id}${suffix}`, image)
  }

  async function details(bot = false) {
    const record = await read('')
    const info = summary(record)
    if (!info || record.id.toLowerCase() !== id.toLowerCase()) throw Error('Computer unavailable')
    if (bot) {
      if (['linux', 'windows', 'android', 'macos', 'ios'].includes(record.os)) info.os = record.os
      const label = computerLabel(record, key, 80)
      if (label) info.name = label
      info.canVisit =
        info.os === 'linux' && info.state === 'running' && record.permissions?.canWrite !== false
    }
    if (record.instance_details?.billing_mode === 'hourly') info.hourly = true
    if (typeof record.ends_at === 'string' && Number.isFinite(Date.parse(record.ends_at)))
      info.endsAt = new Date(record.ends_at).toISOString()
    return { configured: true, ...info }
  }

  async function status(bot = false) {
    if (!configured) return { configured: false, state: 'unconfigured' }
    try {
      const info = await details(bot)
      if (info.state === 'running') {
        // Screen listing is optional, e.g. not supported on Windows.
        const list = await read('/screens').catch((error) => {
          if (error.status === 403) info.previewDenied = true
        })
        if (Array.isArray(list?.screens)) {
          info.screens = list.screens.length
          const safe = displays(list.screens)
          if (safe.length) info.displays = safe
        }
      }
      return info
    } catch {
      return { configured: true, state: 'unavailable' }
    }
  }

  async function screenshot(screen = 'default') {
    try {
      if (typeof screen !== 'string' || !screenId.test(screen)) throw new Error()
      if ((await details()).state !== 'running') throw Object.assign(Error(), { status: 409 })
      if (screen !== 'default') {
        // Windows ignores the screen parameter. Never substitute a different
        // display if the requested one is gone or cannot be listed.
        const { screens } = await read('/screens')
        if (!Array.isArray(screens) || !displays(screens).some((s) => s.id === screen))
          throw Object.assign(Error(), { status: 404 })
      }
      // Binary capture skips provider storage, never follows a returned URL,
      // and returns 409 if the machine went to sleep during this request.
      const target = screen === 'default' ? '' : '&screen=' + screen
      return await read('/screenshot?response_format=binary&format=png' + target, true)
    } catch (error) {
      throw Object.assign(Error('Computer preview unavailable'), { status: error.status })
    }
  }

  async function displayPassword() {
    const record = await read('')
    const info = summary(record)
    if (
      info?.state !== 'running' ||
      record.asleep ||
      record.os !== 'linux' ||
      record.id.toLowerCase() !== id.toLowerCase() ||
      record.permissions?.canWrite === false
    )
      throw Error('Live display unavailable')
    const password = record.vnc_password || (await read('/vnc-password'))?.password
    if (
      typeof password !== 'string' ||
      !password ||
      password.length > 512 ||
      password === key ||
      /^sk_|[\p{Cc}]/u.test(password)
    )
      throw Error('Live display unavailable')
    return password
  }

  return { status, screenshot, details, displayPassword }
}

const invalid = (message) => Object.assign(Error(message), { expose: true })
const disconnected = () => ({ configured: false, state: 'unconfigured' })

// Use only on an explicit user request. An account-wide key with no workspaces
// can cause Orgo to create an empty workspace. A workspace-scoped key cannot.
// https://docs.orgo.ai/api-reference/workspaces/list
async function listComputers(fetchImpl, key) {
  const { workspaces } = await readOrgo(fetchImpl, key, '/workspaces')
  if (!Array.isArray(workspaces)) throw Error()
  const computers = []
  for (const workspace of workspaces) {
    if (!Array.isArray(workspace?.desktops) || workspace.permissions?.canView === false) continue
    for (const record of workspace.desktops) {
      const info = summary(record)
      if (!info || info.state === 'deleted') continue
      const name = computerLabel(record, key, 100)
      computers.push({ id: record.id, name: name || 'Orgo computer', ...info })
    }
  }
  return { computers }
}

// Prior builds wrote one row in a dedicated database. Inspect only the
// presence of that row, never its key or computer ID. Do not open an
// unfamiliar store or allow SQLite to create WAL companions on inspection.
function legacyStore(directory, removing) {
  const path = join(directory, 'computer.sqlite')
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file) return
  const parent = lstatSync(directory)
  if (
    !parent.isDirectory() ||
    parent.uid !== process.getuid() ||
    parent.mode & 0o077 ||
    !file.isFile() ||
    file.uid !== parent.uid ||
    file.nlink !== 1 ||
    file.mode & 0o077 ||
    ['-wal', '-shm', '-journal'].some((suffix) => lstatSync(path + suffix, { throwIfNoEntry: false }))
  )
    throw Error()
  const fingerprint = [file.dev, file.ino, file.size, file.mtimeMs, file.ctimeMs].join(':')
  if (removing && removing !== fingerprint) throw Error()
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const opened = fstatSync(fd)
    const header = Buffer.alloc(20)
    if (
      opened.ino !== file.ino ||
      opened.dev !== file.dev ||
      readSync(fd, header, 0, 20, 0) !== 20 ||
      header[18] !== 1 ||
      header[19] !== 1
    )
      throw Error()
  } finally {
    closeSync(fd)
  }
  const db = new DatabaseSync(path, { readOnly: !removing })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    const tables = db.prepare('SELECT type,name FROM sqlite_schema').all()
    if (
      tables.length !== 1 ||
      tables[0].type !== 'table' ||
      tables[0].name !== 'computer' ||
      db
        .prepare('PRAGMA table_info(computer)')
        .all()
        .map((column) => column.name)
        .join(',') !== 'row,id,key'
    )
      throw Error()
    if (!db.prepare('SELECT 1 FROM computer WHERE row=1').get()) return
    if (removing) {
      // Do not copy the old key into a disk-backed rollback journal.
      if (db.prepare('PRAGMA journal_mode=MEMORY').get().journal_mode !== 'memory') throw Error()
      db.exec('PRAGMA secure_delete=ON')
      if (db.prepare('DELETE FROM computer WHERE row=1').run().changes !== 1) throw Error()
    }
    return fingerprint
  } finally {
    db.close()
  }
}

// Connections supplied through the web UI live only for this worker's lifetime.
// Each connection owns an abort signal so disconnect also stops follow-up reads.
export function createComputerConnection({
  directory,
  key,
  id,
  fetchImpl = globalThis.fetch,
  hasBot,
  dialDisplay,
}) {
  const env = Boolean(key && id)
  let legacy,
    legacyUnavailable = false
  try {
    legacy = legacyStore(directory)
  } catch {
    legacyUnavailable = true
  }
  function transport(controller) {
    const { signal } = controller
    return (url, init) => {
      signal.throwIfAborted()
      return fetchImpl(url, { ...init, signal: AbortSignal.any([signal, init.signal]) })
    }
  }
  function connection(key, id, controller = new AbortController()) {
    return {
      controller,
      id,
      ...createComputer({ key, id, fetchImpl: transport(controller) }),
      preview: (screen, gate) => createComputer({ key, id, fetchImpl: transport(gate) }).screenshot(screen),
    }
  }
  let client = env ? connection(key, id) : undefined
  let viewer = new AbortController()
  function invalidatePreview() {
    viewer.abort()
    viewer = new AbortController()
  }
  const bots = createBotComputers({
    directory,
    hostKey: env ? key : undefined,
    hasBot,
    dialDisplay,
    create: connection,
    send: (secret, machine, controller, launch) =>
      readOrgo(transport(controller), secret, '/computers/' + machine + '/bash', false, launch),
    // Fixed Linux-only shapes. No modifiers, repeat count, typing or shell.
    // https://docs.orgo.ai/api-reference/computers/click
    // https://docs.orgo.ai/api-reference/computers/scroll
    pointer: (secret, machine, controller, { x, y }, input) =>
      readOrgo(
        transport(controller),
        secret,
        '/computers/' + machine + (input === 'click' ? '/click' : '/scroll'),
        false,
        JSON.stringify(input === 'click' ? { x, y } : { x, y, direction: input, amount: 3 }),
      ),
    invalidatePreview: (previous, next) => {
      if (client?.id && [previous, next].includes(client.id.toLowerCase())) invalidatePreview()
    },
  })
  let pending,
    closed = false
  let last = env ? { configured: true, state: 'unchecked' } : disconnected()
  // Restoring a chat archive loses assignment locks, while a host credential
  // can still exist in Keychain. Only an explicit host review may reuse it.
  function locked() {
    return env && client && bots.previewLocked(client.id)
  }
  function current() {
    return {
      ...(client && bots.reserved(client.id)
        ? { configured: true, state: 'unchecked', assigned: true }
        : locked()
          ? { configured: true, state: 'locked' }
          : last),
      ...(client && { managed: env ? 'env' : 'memory' }),
      ...(legacy && { legacy: true }),
      ...(legacyUnavailable && { legacyUnavailable: true }),
    }
  }

  async function status() {
    if (!client || bots.reserved(client.id) || locked()) return current()
    const original = client
    const result = await original.status()
    if (client === original) last = result
    return current()
  }

  async function screenshot(screen) {
    const original = client
    const gate = viewer
    if (!original || bots.reserved(original.id) || locked()) throw Error('Computer preview unavailable')
    const bytes = await original.preview(screen, gate)
    if (!bytes || original !== client || gate !== viewer || bots.reserved(original.id))
      throw Error('Computer preview unavailable')
    return bytes
  }

  function disconnect() {
    invalidatePreview()
    pending?.abort()
    pending = undefined
    client?.controller.abort()
    client = undefined
    last = disconnected()
  }

  async function action(data) {
    if (closed) throw invalid('The computer connection closed. Refresh and try again.')
    if (data?.action === 'allowSharedPreview') {
      if (
        !client ||
        !env ||
        bots.reserved(client.id) ||
        !locked() ||
        Object.keys(data).length !== 3 ||
        data.confirmed !== true ||
        typeof data.id !== 'string' ||
        data.id.toLowerCase() !== client.id.toLowerCase()
      )
        throw invalid('Check the shared Orgo computer ID on this host and confirm the preview again.')
      bots.allowPreview(client.id)
      return current()
    }
    if (data?.action === 'removeLegacy') {
      if (!legacy || Object.keys(data).length !== 1)
        throw invalid('No verified saved Orgo key is available to remove.')
      try {
        if (legacyStore(directory, legacy) !== legacy) throw Error()
        legacy = undefined
        return current()
      } catch {
        throw invalid(
          'Could not remove the saved Orgo key. Check the private computer settings file and restart RGOS.',
        )
      }
    }
    if (env) throw invalid('The RGOS host manages this computer connection.')
    if (data?.action === 'disconnect') {
      disconnect()
      return current()
    }
    if (!['list', 'connect'].includes(data?.action)) throw invalid('Choose a computer action.')
    const supplied = typeof data.key === 'string' ? data.key.trim() : ''
    if (!/^sk_[!-~]{1,2045}$/.test(supplied)) throw invalid('Enter an Orgo API key beginning with sk_.')
    if (data.action === 'connect' && (typeof data.id !== 'string' || !uuid.test(data.id)))
      throw invalid('Enter a valid Orgo computer ID.')
    pending?.abort()
    const attempt = new AbortController()
    pending = attempt
    try {
      if (data.action === 'list') {
        try {
          const result = await listComputers(transport(attempt), supplied)
          attempt.signal.throwIfAborted()
          return result
        } catch {
          throw invalid('Could not list computers. Check the Orgo key or enter the computer ID directly.')
        }
      }
      const next = connection(supplied, data.id, attempt)
      const result = await next.status()
      if (attempt.signal.aborted) throw invalid('The computer connection changed. Refresh and try again.')
      if (!result.configured || ['unavailable', 'deleted'].includes(result.state))
        throw invalid('Could not verify this computer. Check your Orgo key, computer ID and access.')
      client?.controller.abort()
      invalidatePreview()
      client = next
      last = result
      return current()
    } finally {
      if (pending === attempt) pending = undefined
    }
  }

  return {
    setup: () => ({ configured: !!client, assignedCount: bots.assignedCount() }),
    botStatus: bots.botStatus,
    botAction: bots.botAction,
    botControl: bots.botControl,
    openLive: bots.openLive,
    revokeReview: bots.revokeReview,
    botScreenshot: bots.botScreenshot,
    status,
    screenshot,
    action,
    close() {
      closed = true
      bots.close()
      disconnect()
    },
  }
}
