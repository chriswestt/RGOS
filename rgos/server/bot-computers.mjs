// Single-owner assignments. Session credentials and outstanding approvals
// never survive a worker restart. No assignment is inferred from a chat.
import { randomUUID } from 'node:crypto'
import { closeSync, constants, lstatSync, openSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { assignmentsSchema } from './bot-computers-schema.mjs'
import { createComputerControl } from './computer-control.mjs'
import { relayDisplay } from './live-display.mjs'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const validId = (id) => typeof id === 'string' && uuid.test(id)
const issue = (message, status = 400) => Object.assign(Error(message), { expose: true, status })
const stale = () => issue('The computer changed. Refresh and review it again.', 409)
const unavailable = () => issue('Check the private RGOS computer assignments file and restart the host.', 503)
const choices = [
  ['YouTube', 'https://www.youtube.com/'],
  ['YouTube Studio', 'https://studio.youtube.com/'],
  ['Google Drive', 'https://drive.google.com/'],
  ['Google Docs', 'https://docs.google.com/'],
  ['Gmail', 'https://mail.google.com/'],
  ['Canva', 'https://www.canva.com/'],
  ['GitHub', 'https://github.com/'],
  ['Notion', 'https://www.notion.so/'],
  ['Wikipedia', 'https://www.wikipedia.org/'],
]
const sites = Object.freeze(choices.map(([name, url]) => Object.freeze({ name, url })))

// Orgo has no navigate endpoint. Precompile one exact launcher per trusted
// origin. No command, argument, path, screen or query comes from a request.
// Chrome can exit 0 if another window handled the launch. A zero response
// reports only dispatch, never that the page loaded or login succeeded.
// https://docs.orgo.ai/api-reference/computers/bash
const launches = new Map(
  sites.map(({ url }) => {
    if (!/^https:\/\/[a-z.]+\/$/.test(url)) throw Error('Unexpected computer site')
    const command =
      "/usr/bin/nohup /usr/bin/google-chrome-stable --new-window '" +
      url +
      '\' </dev/null >/dev/null 2>&1 & browser=$!; /bin/sleep 1; kill -0 "$browser" 2>/dev/null || wait "$browser"'
    return [url, JSON.stringify({ command, timeout: 5 })]
  }),
)

// Create on first assignment only. Old shared preview users need no writes.
// The host holds the data directory's exclusive worker lock for our lifetime.
function openAssignments(directory, create) {
  const path = join(directory, 'bot-computers.sqlite')
  const file = lstatSync(path, { throwIfNoEntry: false })
  if (!file && !create) return
  const folder = lstatSync(directory)
  if (!folder.isDirectory() || folder.uid !== process.getuid() || folder.mode & 0o077) throw unavailable()
  for (const suffix of ['', '-journal', '-wal', '-shm']) {
    const item = lstatSync(path + suffix, { throwIfNoEntry: false })
    if (item && (!item.isFile() || item.uid !== folder.uid || item.nlink !== 1 || item.mode & 0o077))
      throw unavailable()
  }
  if (!file)
    closeSync(
      openSync(path, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY | constants.O_NOFOLLOW, 0o600),
    )
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    if (!file) db.exec(assignmentsSchema)
    // An earlier assignment can be paused without a known task. Never
    // infer which request to resume from a later message in the chat.
    if (!db.prepare("SELECT 1 FROM pragma_table_info('assignments') WHERE name='task'").get())
      db.exec('ALTER TABLE assignments ADD COLUMN task TEXT')
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

function exact(data, extra = []) {
  const fields = ['action', 'confirmed', 'revision', 'botId', ...extra]
  if (
    data.confirmed !== true ||
    Object.keys(data).length !== fields.length ||
    !fields.every((name) => Object.hasOwn(data, name))
  )
    throw issue('Review this computer action and confirm it.')
}

export function createBotComputers({
  directory,
  hostKey,
  hasBot,
  create,
  send,
  pointer,
  invalidatePreview,
  dialDisplay,
}) {
  let db,
    restored,
    broken = false,
    closed = false
  const entries = new Map()
  const owners = new Map()
  const launching = new Set()
  const control = createComputerControl({
    exact,
    launching,
    access(botId, revision, valid) {
      const entry = current(botId)
      if (entry.revision !== revision || !valid()) throw stale()
      const secret = credential(entry)
      if (!secret || entry.paused) throw issue('Screen access is paused or disconnected.', 409)
      return { entry, client: create(secret, entry.id, entry.controller) }
    },
    dispatch: (entry, point, input) => pointer(credential(entry), entry.id, entry.controller, point, input),
  })
  function replace(botId, next = {}) {
    const previous = entries.get(botId)
    if (previous) control.revoke(previous)
    if (previous?.id) owners.delete(previous.id)
    if (next.id) owners.set(next.id, botId)
    const entry = { botId, ...next, revision: randomUUID(), controller: new AbortController() }
    entries.set(botId, entry)
    previous?.controller.abort()
    if (previous?.id || entry.id) invalidatePreview(previous?.id, entry.id)
    return entry
  }
  try {
    db = openAssignments(directory, false)
    if (db) {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='restored_previews'").get())
        restored = db.prepare('SELECT 1 FROM restored_previews WHERE computer=?')
      for (const { bot, computer, source, paused, task } of db
        .prepare('SELECT bot,computer,source,paused,task FROM assignments')
        .iterate()) {
        if (
          !validId(bot) ||
          !validId(computer) ||
          owners.has(computer.toLowerCase()) ||
          entries.has(bot) ||
          !['host', 'session'].includes(source) ||
          ![0, 1].includes(paused) ||
          (task !== null && (!paused || !validId(task)))
        )
          throw unavailable()
        replace(bot, { id: computer.toLowerCase(), source, paused: !!paused, taskId: task ?? undefined })
      }
    }
  } catch {
    broken = true
  }

  function current(botId) {
    if (broken || closed) throw unavailable()
    if (!validId(botId) || !hasBot?.(botId)) throw issue('Choose an existing bot.', 404)
    return entries.get(botId) ?? replace(botId)
  }
  function check(entry, valid) {
    if (!valid() || current(entry.botId) !== entry) throw stale()
  }
  function credential(entry) {
    return entry.source === 'host' ? hostKey : entry.key
  }
  function save(entry, next) {
    try {
      db ??= openAssignments(directory, true)
      if (next.id)
        db.prepare(
          `INSERT INTO assignments(bot,computer,source,paused,task) VALUES(?,?,?,?,?)
        ON CONFLICT(bot) DO UPDATE SET computer=excluded.computer,source=excluded.source,
        paused=excluded.paused,task=excluded.task`,
        ).run(entry.botId, next.id, next.source, Number(next.paused), next.taskId ?? null)
      else db.prepare('DELETE FROM assignments WHERE bot=?').run(entry.botId)
    } catch {
      throw unavailable()
    }
    return replace(entry.botId, next)
  }
  function describe(entry, info) {
    const connected = !!credential(entry)
    const state = !entry.id
      ? 'unassigned'
      : entry.paused
        ? 'paused'
        : !connected
          ? 'disconnected'
          : (info?.state ?? 'unavailable')
    return {
      ...info,
      botId: entry.botId,
      id: entry.id,
      source: entry.source,
      revision: entry.revision,
      hostAvailable: !!hostKey,
      assigned: !!entry.id,
      connected,
      paused: !!entry.paused,
      taskId: entry.taskId,
      state,
      canVisit: state === 'running' && info?.canVisit === true,
      sites,
    }
  }
  async function status(entry, valid) {
    if (!entry.id || entry.paused || !credential(entry)) return describe(entry)
    const info = await create(credential(entry), entry.id, entry.controller).status(true)
    check(entry, valid)
    return describe(entry, info)
  }
  function exclusive(id, botId) {
    if (owners.has(id) && owners.get(id) !== botId)
      throw issue('That computer belongs to another bot. Unassign it there first.', 409)
  }
  async function openLive(data, socket, session) {
    const interactive = data.action === 'control'
    if (!interactive && data.action !== 'watch') throw stale()
    exact(data, interactive ? ['takeover'] : [])
    const entry = current(data.botId)
    const viewer = new AbortController()
    const leave = () => viewer.abort()
    const signal = AbortSignal.any([viewer.signal, entry.controller.signal, session.signal].filter(Boolean))
    const valid = () =>
      !closed &&
      session.valid() &&
      !signal.aborted &&
      entry.revision === data.revision &&
      Boolean(entry.paused) === interactive &&
      (!interactive || (entry.holder === session.scope && entry.proof && entry.proof === data.takeover))
    const key = credential(entry)
    if (!entry.id || !key || !valid() || entry.viewer) throw stale()
    entry.viewer = true
    socket.once('close', leave)
    socket.once('error', leave)
    try {
      const password = await create(key, entry.id, { signal }).displayPassword()
      if (!valid()) throw stale()
      await relayDisplay({
        socket,
        id: entry.id,
        password,
        interactive,
        valid,
        signal,
        dial: dialDisplay,
      })
    } finally {
      socket.off('close', leave)
      socket.off('error', leave)
      leave()
      entry.viewer = false
    }
  }
  async function botAction(data, valid = () => true, scope) {
    const { action, botId } = data
    const entry = current(botId)
    if (data.revision !== entry.revision || !valid()) throw stale()
    if (launching.has(botId)) throw issue('Wait for the current browser launch or action to finish.', 409)
    if (entry.paused && action !== 'resume') throw issue('Resume RGOS access to this computer first.', 409)
    if (entry.paused && entry.viewer) throw issue('End private control before handing back.', 409)
    if (action === 'assign') {
      const session = Object.hasOwn(data, 'key')
      exact(data, session ? ['id', 'key'] : ['id'])
      if (!validId(data.id)) throw issue('Enter an existing Orgo computer ID.')
      const id = data.id.toLowerCase()
      exclusive(id, botId)
      const key = session ? (typeof data.key === 'string' ? data.key.trim() : '') : hostKey
      if (!key || (session && !/^sk_[!-~]{1,2045}$/.test(key)))
        throw issue('Enter a restricted Orgo API key beginning with sk_.')
      const info = await create(key, id, entry.controller).status(true)
      check(entry, valid)
      if (launching.has(botId)) throw stale()
      exclusive(id, botId)
      if (!info.configured || ['deleted', 'unavailable'].includes(info.state))
        throw issue('Could not verify that computer. Check the key, ID and access.')
      const next = save(entry, {
        id,
        source: session ? 'session' : 'host',
        key: session ? key : undefined,
        paused: false,
      })
      return describe(next, info)
    }
    if (!entry.id) throw issue('Assign a computer to this bot first.')
    const { id, source, key } = entry
    if (action === 'visit') {
      exact(data, ['url'])
      const launch = launches.get(data.url)
      if (!launch) throw issue('Choose a listed site.')
      const secret = credential(entry)
      if (!secret) throw issue('Reconnect this computer first.')
      const info = await create(secret, id, entry.controller)
        .details(true)
        .catch(() => {
          throw issue('Check computer access and refresh before opening a site.')
        })
      check(entry, valid)
      if (launching.has(botId)) throw stale()
      if (!info.canVisit) throw issue('Use a running Linux computer with Control write access.')
      // Consume this exact approval BEFORE dispatch. An ambiguous timeout
      // must not make the same request replayable. Do not retry automatically.
      launching.add(botId)
      const next = replace(botId, { id, source, key, paused: false })
      try {
        const result = await send(secret, id, next.controller, launch)
        if (result?.success !== true || result.action !== 'bash' || result.exit_code !== 0) throw Error()
      } catch (error) {
        throw issue(
          error?.status === 403
            ? 'Orgo denied the launch. Check Control write access.'
            : 'Could not confirm the launch. Check the screen before trying again.',
        )
      } finally {
        launching.delete(botId)
      }
      check(next, valid)
      return describe(next, info)
    }
    const anchored = action === 'pause' && Object.hasOwn(data, 'taskId')
    exact(data, anchored ? ['taskId'] : [])
    if (anchored && !validId(data.taskId)) throw stale()
    if (action === 'unassign') return describe(save(entry, {}))
    if (action === 'pause' || (action === 'resume' && entry.paused)) {
      // The owner can always take over or hand back while Orgo is offline.
      const next = save(entry, {
        id,
        source,
        key,
        paused: action === 'pause',
        taskId: anchored ? data.taskId : undefined,
      })
      if (next.paused && scope && credential(next)) {
        // Only the tab that confirmed takeover receives this extra proof.
        // Neither the assignment database nor subsequent GETs contain it.
        next.holder = scope
        next.proof = randomUUID()
        return { ...describe(next), takeover: next.proof }
      }
      return status(next, valid)
    }
    throw issue('Choose an available computer action.')
  }

  return {
    botAction,
    openLive,
    botControl: control.botControl,
    revokeReview: control.revokeReview,
    async botStatus(botId, valid = () => true) {
      return status(current(botId), valid)
    },
    async botScreenshot(botId, revision, screen, valid = () => true) {
      const entry = current(botId)
      const secret = credential(entry)
      if (entry.revision !== revision || !valid()) throw stale()
      if (!secret || entry.paused) throw issue('Screen access is paused or disconnected.', 409)
      const bytes = await create(secret, entry.id, entry.controller).screenshot(screen)
      check(entry, valid)
      return bytes
    },
    assignedCount: () => (broken ? undefined : owners.size),
    previewLocked(id) {
      return !!restored && !restored.get(id)
    },
    allowPreview(id) {
      if (broken || closed || !restored || !validId(id) || owners.has(id.toLowerCase())) throw stale()
      db.prepare('INSERT INTO restored_previews(computer) VALUES(?)').run(id.toLowerCase())
    },
    reserved(id) {
      return broken || (validId(id) && owners.has(id.toLowerCase()))
    },
    close() {
      closed = true
      control.revoke()
      for (const entry of entries.values()) entry.controller.abort()
      entries.clear()
      owners.clear()
      if (db?.isOpen) db.close()
    },
  }
}
