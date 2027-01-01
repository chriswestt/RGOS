import { randomBytes, timingSafeEqual } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { credential } from './memory.mjs'
import { siteOf } from './toolbox.mjs'

export const shimPath = fileURLToPath(new URL('./mcp-shim.mjs', import.meta.url))

const maxLine = 2 * 1024 * 1024
const labels = {
  computer_run: 'Running a command',
  file_read: 'Reading a file',
  file_write: 'Writing a file',
  file_list: 'Looking through files',
  file_search: 'Searching files',
  transcribe: 'Listening to a recording',
  knowledge_search: 'Searching team knowledge',
  chat_search: 'Searching this chat',
  update_owner: 'Writing to you',
  team_list: 'Checking the team',
  team_status: 'Checking on the team',
  team_routines: 'Checking everyone’s routines',
  routine_switch: 'Switching a routine',
  routine_save: 'Saving a routine',
  bot_create: 'Creating a bot',
  bot_update: 'Updating a bot',
  bot_delete: 'Deleting a bot',
  ask_teammate: 'Asking a teammate',
  tasks_list: 'Checking tasks',
  task_create: 'Adding a task',
  task_update: 'Updating a task',
  apps_list: 'Checking connected apps',
  app_read: 'Reading an app',
  app_actions: 'Looking up app actions',
  app_act: 'Working in an app',
  postiz_overview: 'Checking Postiz',
  postiz_post: 'Working in Postiz',
  gmail_draft: 'Saving a Gmail draft',
  secrets_list: 'Checking the Vault',
  routines_list: 'Checking routines',
  routine_create: 'Setting up a routine',
  routine_pause: 'Updating a routine',
  web_read: 'Reading a page',
  request_approval: 'Asking for approval',
  browser_open: 'Opening a page',
  browser_look: 'Reading the page',
  browser_click: 'Clicking on the page',
  browser_type: 'Typing on the page',
  browser_press: 'Pressing a key',
  browser_choose: 'Choosing from a list',
  browser_upload: 'Uploading a file',
  browser_download: 'Downloading a file',
  browser_screenshot: 'Taking a picture of the page',
  browser_save_key: 'Saving a key from the page',
}

// What the bot is doing in its browser, in words. Never anything it types.
function browsing(name, args, ctx) {
  const plain = (text) => typeof text === 'string' && text && !credential(text) && (text.length > 40 ? text.slice(0, 39) + '…' : text)
  if (name === 'browser_open' && typeof args?.url === 'string') {
    const site = plain(siteOf(args.url))
    return site && `Opening ${site}`
  }
  if (name === 'browser_type' && args?.secret !== undefined) return 'Typing a saved login'
  if (name === 'browser_click') {
    const item = plain(ctx?.pageNames?.get(String(args?.ref).replace(/[[\]\s]/g, '')))
    return item && `Clicking “${item}”`
  }
}

// A step that takes minutes says which file it is on.
export function label(name, args, ctx) {
  const web = browsing(name, args, ctx)
  if (web) return web
  const file = name === 'transcribe' && typeof args?.path === 'string' && args.path.split('/').filter(Boolean).pop()
  if (file && !credential(file)) return `Listening to ${file.length > 60 ? file.slice(0, 59) + '…' : file}`
  return Object.hasOwn(labels, name) ? labels[name] : 'Working'
}

// Reporting is a side channel: a broken listener must not fail the tool.
function tell(listener, event) {
  try {
    Promise.resolve(listener?.(event)).catch(() => {})
  } catch {}
}

async function socketFolder() {
  const dir = await mkdtemp(join(tmpdir(), 'rgos-b-'))
  if (Buffer.byteLength(join(dir, 't.sock')) <= 100) return dir
  // Unix socket paths are limited to about 104 bytes, and TMPDIR can be long.
  await rm(dir, { recursive: true, force: true })
  return mkdtemp('/tmp/rgos-b-')
}

export async function openBridge({ toolbox, ctx, onAction, onProgress, shim = shimPath }) {
  // Fixed for the turn, so the CLI's allow-list and what can run never differ.
  const listed = toolbox.list(ctx)
  const kinds = new Map(listed.map((tool) => [tool.name, tool.kind]))
  const token = randomBytes(32).toString('hex')
  const expected = Buffer.from(token)
  const sockets = new Set()
  let closing

  const trusted = (value) => {
    if (typeof value !== 'string') return false
    const given = Buffer.from(value)
    return given.length === expected.length && timingSafeEqual(given, expected)
  }

  async function answer({ method, name, arguments: args }) {
    if (method === 'list') {
      return { result: listed.map(({ name, description, inputSchema }) => ({ name, description, inputSchema })) }
    }
    if (method !== 'call') return { error: 'Unknown request.' }
    if (!kinds.has(name)) return { error: 'That tool is not available.' }

    tell(onProgress, { tool: name, label: label(name, args, ctx) })
    let outcome
    try {
      outcome = await toolbox.call(ctx, name, args ?? {})
    } catch {
      // It only throws when the turn was stopped. The trail still shows the attempt.
      tell(onAction, { tool: name, kind: kinds.get(name), summary: 'Stopped before it finished', ok: false })
      return { error: 'The tool was stopped before it finished.' }
    }
    const ok = outcome?.ok === true
    tell(onAction, { tool: name, kind: outcome?.kind ?? kinds.get(name), summary: outcome?.summary ?? '', ok })
    return { result: { ok, content: String(outcome?.content ?? '') } }
  }

  function receive(socket, line) {
    let message
    try {
      message = JSON.parse(line)
    } catch {}
    if (!trusted(message?.token)) return socket.destroy()
    const send = (reply) => {
      if (!socket.destroyed) socket.write(`${JSON.stringify({ id: message.id, ...reply })}\n`)
    }
    // Not awaited: a slow tool must not hold up the other requests.
    answer(message).then(send).catch(() => send({ error: 'The tool failed.' }))
  }

  const server = createServer((socket) => {
    let parts = []
    let size = 0
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
    socket.on('error', () => {})
    socket.on('data', (chunk) => {
      let start = 0
      while (!socket.destroyed) {
        const end = chunk.indexOf(10, start)
        const part = chunk.subarray(start, end === -1 ? chunk.length : end)
        size += part.length
        if (size > maxLine) return socket.destroy()
        parts.push(part)
        if (end === -1) return
        const line = Buffer.concat(parts).toString('utf8')
        parts = []
        size = 0
        start = end + 1
        receive(socket, line)
      }
    })
  })

  const dir = await socketFolder()
  const path = join(dir, 't.sock')
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(path, resolve)
    })
  } catch (error) {
    await rm(dir, { recursive: true, force: true })
    throw error
  }
  server.on('error', () => {})

  return {
    mcp: {
      command: process.execPath,
      args: [shim],
      env: { RGOS_TOOLS_SOCKET: path, RGOS_TOOLS_TOKEN: token },
      tools: [...kinds.keys()],
    },
    close() {
      closing ??= (async () => {
        const stopped = new Promise((resolve) => server.close(resolve))
        for (const socket of sockets) socket.destroy()
        await stopped
        await rm(dir, { recursive: true, force: true })
      })().catch(() => {})
      return closing
    },
  }
}
