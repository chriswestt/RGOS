// The bots' computer: shell commands and workspace files, served on a unix socket by its own unix user.
// Node built-ins only. The app passes just the keys requested for one command.
import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { chmodSync, constants, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm, stat, statfs as diskStats } from 'node:fs/promises'
import { connect, createServer as createNetServer } from 'node:net'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { userInfo } from 'node:os'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'

const MB = 1024 * 1024
const CHUNK = MB
const MAX_FILE = 100 * MB
// Streamed files. This file is installed on its own, so the sizes are written out
// here; a test holds them to server/attachment-size.mjs.
const FILE_MAX = 4 * 1024 * MB
// What an arriving file must leave free on the workspace disk.
const FREE_MIN = 3 * 1024 * MB
const DAY = 24 * 60 * 60 * 1000
const PART_NAME = /^\.rgos-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.part$/
const HEAD = 20_000
const TAIL = 40_000
const TOOLS = ['rg', 'ffmpeg', 'python3', 'node', 'git', 'jq']
const PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin'

class Refuse extends Error {
  constructor(message, status = 400) {
    super(message)
    this.status = status
  }
}

const within = (root, path) => path === root || path.startsWith(root.endsWith(sep) ? root : root + sep)

// Follow symlinks up to the nearest thing that exists, so a link cannot smuggle a path outside.
async function realTarget(path) {
  let base = path
  const rest = []
  for (;;) {
    try {
      await lstat(base)
      break
    } catch (error) {
      if (error.code !== 'ENOENT' || dirname(base) === base) throw error
      rest.unshift(basename(base))
      base = dirname(base)
    }
  }
  // Throws for a dangling link, which would otherwise be written through.
  return resolve(await realpath(base), ...rest)
}

async function confine(workspace, input, others = []) {
  if (typeof input !== 'string' || !input || input.includes('\0')) throw new Refuse('Give a valid path.')
  const root = await realpath(workspace)
  const path = await realTarget(resolve(root, input))
  for (const allowed of [root, ...others]) {
    if (within(await realpath(allowed), path)) return { root, path }
  }
  throw new Refuse('That path is outside the workspace.')
}

// Keeps the start and the end of a stream without ever holding all of it.
function collector() {
  let head = ''
  let tail = ''
  let total = 0
  return {
    add(text) {
      total += text.length
      const room = HEAD - head.length
      head += text.slice(0, room)
      tail += text.slice(room)
      if (tail.length > TAIL * 2) tail = tail.slice(-TAIL)
    },
    get cut() {
      return total > HEAD + TAIL
    },
    text() {
      if (!this.cut) return head + tail
      return `${head}\n[... ${total - HEAD - TAIL} characters cut ...]\n${tail.slice(-TAIL)}`
    },
  }
}

// The whole group, so that a command's own children die with it.
function killGroup(child) {
  if (!child.pid) return
  try {
    process.kill(-child.pid, 'SIGKILL')
  } catch {}
}

// Keep the service and the whole family of each live command. An orphan can
// have a new parent and a new process group, but it still has the same user.
export function leftoverPids(rows, uid, servicePid, livePids) {
  const parents = new Map(rows.map(({ pid, ppid }) => [pid, ppid]))
  const live = new Set(livePids)
  const leftovers = []
  for (const { pid, uid: owner } of rows) {
    if (owner !== uid || pid === servicePid) continue
    let ancestor = pid
    const seen = new Set()
    while (ancestor && !live.has(ancestor) && !seen.has(ancestor)) {
      seen.add(ancestor)
      ancestor = parents.get(ancestor)
    }
    if (!live.has(ancestor)) leftovers.push(pid)
  }
  return leftovers
}

export function linuxProcesses() {
  if (process.platform !== 'linux') return []
  const rows = []
  for (const name of readdirSync('/proc')) {
    if (!/^\d+$/.test(name)) continue
    try {
      const status = readFileSync(`/proc/${name}/status`, 'utf8')
      if (/^State:\s+Z/m.test(status)) continue
      const uid = Number(/^Uid:\s+(\d+)/m.exec(status)[1])
      const ppid = Number(/^PPid:\s+(\d+)/m.exec(status)[1])
      rows.push({ pid: Number(name), ppid, uid })
    } catch (error) {
      // A process can exit between the directory listing and the read.
      if (!['ENOENT', 'ESRCH'].includes(error.code)) throw error
    }
  }
  return rows
}

// True when this process can connect to a listener on 127.0.0.1, which the unit forbids.
export async function loopbackReachable(timeoutMs = 1500) {
  const probe = createNetServer((socket) => socket.destroy())
  await new Promise((done, fail) => probe.once('error', fail).listen(0, '127.0.0.1', done))
  try {
    return await new Promise((done) => {
      const socket = connect({ host: '127.0.0.1', port: probe.address().port })
      const finish = (reached) => {
        socket.destroy()
        done(reached)
      }
      socket.setTimeout(timeoutMs, () => finish(false))
      socket.once('connect', () => finish(true)).once('error', () => finish(false))
    })
  } finally {
    probe.close()
  }
}

// Never sweep an interactive user's processes in tests or manual runs.
const dedicated = process.platform === 'linux' && process.getuid() !== 0 && userInfo().username === 'rgos-computer'

function integer(value, fallback, min, max, name) {
  if (value === undefined || value === null) return fallback
  if (!Number.isInteger(value) || value < min) throw new Refuse(`${name} must be a whole number of at least ${min}.`)
  return Math.min(value, max)
}

export function createComputer({
  workspace, tmp = '/tmp', maxRunning = 8, rg = true, processes = dedicated && linuxProcesses,
  freeMin = FREE_MIN, statfs = diskStats,
}) {
  if (lstatSync(resolve(workspace)).isSymbolicLink()) throw Error('The workspace cannot be a symbolic link.')
  const running = new Set()
  const waiting = []
  let commands = 0
  let active = 0
  let alone = false
  // Bytes promised to files still arriving, so two of them cannot take the same room.
  let incoming = 0

  const baseEnv = (home = workspace) => ({ PATH, HOME: home, LANG: 'C.UTF-8', TERM: 'dumb', WORKSPACE: workspace })

  async function clearLeftovers() {
    // Only when nothing else runs: a command still working may rely on a
    // background helper whose parent has already exited.
    if (!processes || running.size) return
    // Take the snapshot and send the signals before another command can start.
    for (let pass = 0; pass < 20; pass++) {
      const live = Array.from(running, (child) => child.pid)
      const pids = leftoverPids(processes(), process.getuid(), process.pid, live)
      if (!pids.length) return
      for (const pid of pids) {
        try {
          process.kill(pid, 'SIGKILL')
        } catch (error) {
          if (error.code !== 'ESRCH') throw error
        }
      }
      await sleep(10)
    }
    throw new Refuse('The computer could not stop the previous jobs.', 503)
  }

  // Once an exclusive call joins the line, later calls cannot jump ahead.
  // Searches and health checks start processes too, but use no command slots.
  function advance() {
    while (!alone && waiting.length) {
      const next = waiting[0]
      if (next.exclusive && active) return
      if (!next.helper && commands >= maxRunning) return
      waiting.shift().start()
    }
  }

  async function schedule({ exclusive = false, helper = false, timeoutMs, signal }, work) {
    if (signal.aborted) throw new Refuse('The request was cancelled.')
    if (!exclusive && !helper && !alone && !waiting.length && commands >= maxRunning)
      throw new Refuse('The computer is busy. Try again shortly.', 429)
    const { promise, resolve, reject } = Promise.withResolvers()
    const entry = { exclusive, helper, start }
    const timer = setTimeout(cancel, timeoutMs)
    signal.addEventListener('abort', cancel, { once: true })
    function finishWaiting() {
      clearTimeout(timer)
      signal.removeEventListener('abort', cancel)
    }
    function cancel() {
      finishWaiting()
      waiting.splice(waiting.indexOf(entry), 1)
      reject(new Refuse(signal.aborted ? 'The request was cancelled.' : 'The command could not start in time.', 429))
      advance()
    }
    function start() {
      finishWaiting()
      active++
      if (!helper) commands++
      alone = exclusive
      resolve()
    }
    waiting.push(entry)
    advance()
    await promise
    try {
      if (exclusive) await clearLeftovers()
      if (signal.aborted) throw new Refuse('The request was cancelled.')
      return await work()
    } finally {
      active--
      if (!helper) commands--
      alone = false
      advance()
    }
  }

  function execute(command, { cwd, env, stdin = '', timeoutMs, signal }) {
    return new Promise((done, fail) => {
      if (signal.aborted) throw new Refuse('The request was cancelled.')
      const started = Date.now()
      const child = spawn('/bin/bash', ['--noprofile', '--norc', '-c', command], {
        cwd, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
      })
      const out = collector()
      const err = collector()
      let timedOut = false
      let drain
      running.add(child)
      const stop = () => killGroup(child)
      const timer = setTimeout(() => {
        timedOut = true
        stop()
      }, timeoutMs)
      signal.addEventListener('abort', stop, { once: true })
      const finish = () => {
        clearTimeout(timer)
        clearTimeout(drain)
        signal.removeEventListener('abort', stop)
        running.delete(child)
      }
      child.stdout.setEncoding('utf8').on('data', (text) => out.add(text))
      child.stderr.setEncoding('utf8').on('data', (text) => err.add(text))
      child.stdin.on('error', () => {})
      child.stdin.end(stdin)
      child.once('error', (error) => {
        finish()
        fail(error)
      })
      child.once('exit', () => {
        // Background jobs must not outlive their command. One that left the group may still
        // hold the pipes open, so stop listening to it after a moment.
        stop()
        drain = setTimeout(() => {
          child.stdout.destroy()
          child.stderr.destroy()
        }, 500)
      })
      child.once('close', (code, killedBy) => {
        finish()
        done({
          code,
          signal: killedBy,
          stdout: out.text(),
          stderr: err.text(),
          truncated: out.cut || err.cut,
          timedOut,
          ms: Date.now() - started,
        })
      })
    })
  }

  async function run(body, signal) {
    const { command, stdin, env = {}, exclusive = false } = body
    if (typeof command !== 'string' || !command || command.length > 20_000 || command.includes('\0'))
      throw new Refuse('The command must be text of 1 to 20000 characters.')
    if (stdin !== undefined && typeof stdin !== 'string') throw new Refuse('stdin must be text.')
    if (typeof exclusive !== 'boolean') throw new Refuse('exclusive must be true or false.')
    if (!env || typeof env !== 'object' || Array.isArray(env)) throw new Refuse('env must be an object.')
    const entries = Object.entries(env)
    if (entries.length > 40) throw new Refuse('env can hold at most 40 entries.')
    for (const [name, value] of entries) {
      // Vault key names, never a variable the shell itself depends on.
      if (!/^[A-Za-z_][A-Za-z0-9_]{0,95}$/.test(name) || /^(PATH|HOME|IFS|ENV|BASH_ENV|SHELLOPTS|LD_.*|LISTEN_.*)$/i.test(name))
        throw new Refuse('env names must be letters, digits and _, and not a shell setting.')
      if (typeof value !== 'string' || value.length > 8192 || value.includes('\0'))
        throw new Refuse(`The env value ${name} must be text of at most 8192 characters.`)
    }
    const timeoutMs = integer(body.timeoutMs, 120_000, 1, 2_400_000, 'timeoutMs')
    const deadline = performance.now() + timeoutMs
    return schedule({ exclusive, timeoutMs, signal }, async () => {
      const { path: cwd } = await confine(workspace, body.cwd || '.', [tmp])
      if (!(await stat(cwd)).isDirectory()) throw new Refuse('cwd is not a folder.')
      const home = exclusive ? await mkdtemp(join(tmp, 'rgos-home-')) : workspace
      try {
        if (exclusive && performance.now() >= deadline) throw new Refuse('The command could not start in time.', 429)
        return await execute(command, { cwd, env: { ...baseEnv(home), ...env }, stdin, timeoutMs, signal })
      } finally {
        try {
          await clearLeftovers()
        } finally {
          if (exclusive) await rm(home, { recursive: true, force: true })
        }
      }
    })
  }

  async function read(body) {
    const offset = integer(body.offset, 1, 1, Number.MAX_SAFE_INTEGER, 'offset')
    const limit = integer(body.limit, 400, 1, 2000, 'limit')
    const { root, path } = await confine(workspace, body.path)
    // Opened without waiting and checked on the open file itself, so a path
    // swapped for a pipe in between can neither hang this nor be read.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    let data
    try {
      const info = await file.stat()
      if (!info.isFile()) throw new Refuse('That is not a file.')
      if (info.size > 5 * MB) throw new Refuse('That file is over 5 MB. Use a command to read part of it.')
      data = await file.readFile()
    } finally {
      await file.close()
    }
    if (data.includes(0)) throw new Refuse('That is a binary file, not text.')
    const all = data.toString('utf8').split('\n')
    if (all.at(-1) === '') all.pop()
    return {
      path: relative(root, path),
      text: all.slice(offset - 1, offset - 1 + limit).join('\n'),
      lines: all.length,
      truncated: offset - 1 + limit < all.length,
    }
  }

  async function write(body) {
    const { content, append } = body
    if (typeof content !== 'string') throw new Refuse('content must be text.')
    const bytes = Buffer.byteLength(content)
    if (bytes > MB) throw new Refuse('content is over 1 MB.')
    return { path: await save(body.path, content, append), bytes }
  }

  // Binary files arrive in pieces, so one request stays small.
  async function put(body) {
    const { base64, append } = body
    if (typeof base64 !== 'string') throw new Refuse('base64 must be text.')
    // Measured before decoding, and checked strictly because Buffer skips what it cannot read.
    const tooBig = 'The chunk is over 1 MB.'
    if (base64.length > Math.ceil(CHUNK / 3) * 4) throw new Refuse(tooBig)
    if (base64.length % 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(base64)) throw new Refuse('base64 is not valid.')
    const data = Buffer.from(base64, 'base64')
    if (data.length > CHUNK) throw new Refuse(tooBig)
    return { path: await save(body.path, data, append, MAX_FILE), bytes: data.length }
  }

  async function save(input, content, append, maxSize = Infinity) {
    const { root, path } = await confine(workspace, input)
    const info = await stat(path).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (info && !info.isFile()) throw new Refuse('That path is not a file.')
    await mkdir(dirname(path), { recursive: true })
    // Without waiting, for the same reason as reading. A pipe with no reader fails here.
    const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_NONBLOCK | (append ? constants.O_APPEND : 0)
    const file = await open(path, flags, 0o666).catch((error) => {
      if (error.code === 'ENXIO') throw new Refuse('That path is not a file.')
      throw error
    })
    try {
      const held = await file.stat()
      if (!held.isFile()) throw new Refuse('That path is not a file.')
      if ((append ? held.size : 0) + Buffer.byteLength(content) > maxSize)
        throw new Refuse('That file would be over 100 MB.')
      if (!append) await file.truncate(0)
      await file.writeFile(content)
    } finally {
      await file.close()
    }
    return relative(root, path)
  }

  async function take(body) {
    const offset = integer(body.offset, 0, 0, Number.MAX_SAFE_INTEGER, 'offset')
    const length = integer(body.length, CHUNK, 1, CHUNK, 'length')
    const { path } = await confine(workspace, body.path)
    // Opened and checked the same way as reading.
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile()) throw new Refuse('That is not a file.')
      const data = Buffer.alloc(Math.max(0, Math.min(length, info.size - offset)))
      let got = 0
      while (got < data.length) {
        const { bytesRead } = await file.read(data, got, data.length - got, offset + got)
        if (!bytesRead) break
        got += bytesRead
      }
      return { base64: data.toString('base64', 0, got), size: info.size, done: offset + got >= info.size }
    } finally {
      await file.close()
    }
  }

  // One whole file as raw bytes. It arrives in a .part file beside its place and
  // is renamed only when every byte is there and its SHA-256 agrees.
  async function putStream(req, res, query, expects) {
    const size = Number(query.get('size') || NaN)
    if (!Number.isSafeInteger(size) || size < 0) throw new Refuse('size must be a whole number of at least 0.')
    if (size > FILE_MAX) throw new Refuse('That file would be over 4 GB.', 413)
    const input = query.get('path')
    // The same path rules as put.
    const target = async () => {
      const found = await confine(workspace, input)
      const info = await stat(found.path).catch((error) => {
        if (error.code !== 'ENOENT') throw error
      })
      if (info && !info.isFile()) throw new Refuse('That path is not a file.')
      return found
    }
    const { root, path } = await target()
    const disk = await statfs(root)
    if (disk.bavail * disk.bsize - incoming - size < freeMin)
      throw new Refuse('The computer’s disk is nearly full. Delete some big files on it first.', 507)
    incoming += size
    let left = size
    const part = join(dirname(path), `.rgos-${randomUUID()}.part`)
    let file
    try {
      await mkdir(dirname(path), { recursive: true })
      file = await open(part, 'wx', 0o666)
      // Only now is the caller told to send, so a refusal costs no bytes.
      if (expects) res.writeContinue()
      const hash = createHash('sha256')
      let got = 0
      for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        got += chunk.length
        if (got > size) throw new Refuse('More arrived than was announced.')
        hash.update(chunk)
        await file.writeFile(chunk)
        incoming -= chunk.length
        left -= chunk.length
      }
      const sha256 = hash.digest('hex')
      if (!req.complete || got !== size || req.trailers['x-rgos-sha256'] !== sha256)
        throw new Refuse('The file arrived damaged. Try again.', 422)
      await file.sync()
      await file.close()
      // A command may have moved a folder while the file was arriving.
      if ((await target()).path !== path) throw new Refuse('That path changed while the file was arriving.')
      await rename(part, path)
      return { path: relative(root, path), bytes: got, sha256 }
    } finally {
      incoming -= left
      await file?.close().catch(() => {})
      await rm(part, { force: true })
    }
  }

  // One whole file as raw bytes, its SHA-256 after the last of them.
  async function takeStream(body, res, signal) {
    const { path } = await confine(workspace, body.path)
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK)
    try {
      const info = await file.stat()
      if (!info.isFile()) throw new Refuse('That is not a file.')
      if (info.size > FILE_MAX) throw new Refuse('That file is over 4 GB.', 413)
      res.writeHead(200, { 'Content-Type': 'application/octet-stream', 'x-rgos-size': info.size, Trailer: 'x-rgos-sha256' })
      const hash = createHash('sha256')
      let at = 0
      while (at < info.size) {
        const data = Buffer.allocUnsafe(Math.min(CHUNK, info.size - at))
        const { bytesRead } = await file.read(data, 0, data.length, at)
        if (!bytesRead) break
        const piece = data.subarray(0, bytesRead)
        hash.update(piece)
        at += bytesRead
        if (!res.write(piece)) await once(res, 'drain', { signal })
      }
      // A file being rewritten would otherwise arrive stitched from two versions.
      const now = await file.stat()
      if (at !== info.size || now.size !== info.size || now.mtimeMs !== info.mtimeMs) return res.destroy()
      res.addTrailers({ 'x-rgos-sha256': hash.digest('hex') })
      res.end()
    } finally {
      await file.close()
    }
  }

  // Removes one copy the app put in the inbox, when the app asks: never anything
  // else, and not one whose size is no longer what the app put there.
  async function clear(body) {
    const size = integer(body.size, undefined, 0, Number.MAX_SAFE_INTEGER, 'size')
    const { path: input } = body
    if (typeof input !== 'string' || !input || input.includes('\0')) throw new Refuse('Give a valid path.')
    const root = await realpath(workspace)
    const asked = resolve(root, input)
    // The folder is followed to where it really is; the file itself never is.
    const folder = await realpath(dirname(asked)).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!folder) return { removed: false, gone: true }
    const path = join(folder, basename(asked))
    if (!within(join(root, 'inbox'), folder)) throw new Refuse('Only a copy in the inbox can be cleared.')
    const info = await lstat(path).catch((error) => {
      if (error.code !== 'ENOENT') throw error
    })
    if (!info) return { removed: false, gone: true }
    if (!info.isFile() || (size !== undefined && info.size !== size)) return { removed: false }
    await rm(path, { force: true })
    return { removed: true }
  }

  // Half files left by a service that was stopped mid-way. Only its own names.
  async function sweepParts(now = Date.now()) {
    const inbox = join(await realpath(workspace), 'inbox')
    if (!(await lstat(inbox).catch(() => {}))?.isDirectory()) return 0
    const inside = (folder) => readdir(folder, { withFileTypes: true }).catch(() => [])
    let removed = 0
    // inbox/<chat>/<message>/<file>, which is where the app puts them.
    for (const chat of await inside(inbox)) {
      if (!chat.isDirectory()) continue
      for (const message of await inside(join(inbox, chat.name))) {
        if (!message.isDirectory()) continue
        const folder = join(inbox, chat.name, message.name)
        for (const entry of await inside(folder)) {
          if (!entry.isFile() || !PART_NAME.test(entry.name)) continue
          const full = join(folder, entry.name)
          const info = await lstat(full).catch(() => {})
          if (info?.isFile() && now - info.mtimeMs > DAY) {
            await rm(full, { force: true })
            removed++
          }
        }
      }
    }
    return removed
  }

  async function list(body) {
    const depth = integer(body.depth, 1, 1, 3, 'depth')
    const { root, path } = await confine(workspace, body.path || '.')
    if (!(await stat(path)).isDirectory()) throw new Refuse('That is not a folder.')
    const entries = []
    let truncated = false
    // Level by level, so the cap never hides the top of the tree behind one deep folder.
    let folders = [path]
    for (let level = 1; level <= depth && !truncated; level++) {
      const next = []
      for (const folder of folders) {
        const names = await readdir(folder).catch((error) => {
          if (folder === path) throw error
          return []
        })
        for (const name of names.sort()) {
          const full = join(folder, name)
          let info = await lstat(full).catch(() => {})
          const link = info?.isSymbolicLink()
          if (link) {
            const target = await realpath(full).catch(() => {})
            info = target && within(root, target) ? await stat(target).catch(() => {}) : undefined
          }
          if (!info || !(info.isFile() || info.isDirectory())) continue
          if (entries.length === 500) {
            truncated = true
            break
          }
          const dir = info.isDirectory()
          entries.push({ path: relative(root, full), type: dir ? 'dir' : 'file', size: dir ? 0 : info.size })
          // Links are listed but not entered, which rules out loops.
          if (dir && !link) next.push(full)
        }
        if (truncated) break
      }
      folders = next
    }
    return { entries, truncated }
  }

  async function search(body, signal) {
    const { query, regex = false } = body
    if (typeof query !== 'string' || !query || query.length > 1000 || /[\0\n]/.test(query))
      throw new Refuse('The query must be one line of 1 to 1000 characters.')
    const max = integer(body.max, 100, 1, 100, 'max')
    const { root, path } = await confine(workspace, body.path || '.')
    await stat(path)

    const find = (program, args) =>
      new Promise((done, fail) => {
        if (signal.aborted) throw new Refuse('The request was cancelled.')
        const child = spawn(program, args, { cwd: root, env: baseEnv(), detached: true })
        const matches = []
        let pending = ''
        let errors = ''
        let truncated = false
        running.add(child)
        const stop = () => killGroup(child)
        const timer = setTimeout(() => {
          truncated = true
          stop()
        }, 30_000)
        signal.addEventListener('abort', stop, { once: true })
        const finish = () => {
          clearTimeout(timer)
          signal.removeEventListener('abort', stop)
          running.delete(child)
        }
        child.stdin.end()
        child.stdout.setEncoding('utf8').on('data', (chunk) => {
          const lines = (pending + chunk).split('\n')
          // A minified file can be one enormous line; its start is all we show.
          pending = lines.pop().slice(0, 8000)
          for (const line of lines) {
            const hit = /^([^\0]*)\0(\d+):(.*)$/.exec(line)
            if (!hit) continue
            if (matches.length === max) {
              truncated = true
              return stop()
            }
            matches.push({ path: relative(root, hit[1]), line: Number(hit[2]), text: hit[3].slice(0, 300) })
          }
        })
        child.stderr.setEncoding('utf8').on('data', (chunk) => {
          if (errors.length < 2000) errors += chunk
        })
        child.once('error', (error) => {
          finish()
          fail(error)
        })
        child.once('close', (code) => {
          finish()
          if (code === 2 && !matches.length && errors.trim()) fail(new Refuse('That search pattern is not valid.'))
          else done({ matches, truncated })
        })
      })

    // --null puts an unambiguous break after the file name, which may itself contain a colon.
    if (rg) {
      const args = ['--no-config', '--null', '--line-number', '--with-filename', '--no-heading', '--color=never']
      args.push('--hidden', '--no-ignore', '--no-messages', '--max-columns=2000', '--max-columns-preview')
      if (!regex) args.push('--fixed-strings')
      try {
        return await find('rg', [...args, '-e', query, '--', path])
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
      }
    }
    const args = ['-rnHIs', '--null', '--devices=skip', regex ? '-E' : '-F', '-e', query, '--', path]
    return find('grep', args)
  }

  // Check the same shell and fixed PATH that commands get.
  async function health(body, signal) {
    const script = `for tool in ${TOOLS.join(' ')}; do command -v "$tool" >/dev/null && echo "found:$tool"; done`
    const { stdout } = await execute(script, { env: baseEnv(), timeoutMs: 10_000, signal })
    const found = new Set(stdout.split('\n'))
    return { ok: true, workspace, tools: Object.fromEntries(TOOLS.map((tool) => [tool, found.has(`found:${tool}`)])) }
  }

  const routes = { '/run': run, '/read': read, '/write': write, '/put': put, '/take': take, '/list': list, '/search': search, '/health': health, '/streams': () => ({ streams: true }), '/clear': clear }

  async function parse(req) {
    const chunks = []
    let bytes = 0
    // Too much is still read to the end, so the caller gets the reply instead of a broken pipe.
    for await (const chunk of req) {
      if ((bytes += chunk.length) <= 2 * MB) chunks.push(chunk)
    }
    if (bytes > 2 * MB) throw new Refuse('The request is over 2 MB.')
    let body
    try {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    } catch {
      throw new Refuse('The request is not valid JSON.')
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Refuse('The request must be a JSON object.')
    return body
  }

  function explain(error) {
    if (error instanceof Refuse) return error
    if (error.code === 'ENOENT') return new Refuse('That file or folder does not exist.')
    if (error.code === 'EACCES' || error.code === 'EPERM') return new Refuse('Permission was denied for that path.')
    if (['ENOTDIR', 'EISDIR', 'ELOOP', 'ENAMETOOLONG'].includes(error.code)) return new Refuse('That path cannot be used.')
    if (error.code === 'ENOSPC') return new Refuse('The computer is out of disk space.')
    // Only the code: messages can carry command text or keys.
    console.error('Computer request failed.', error.code || error.name)
    return new Refuse('The computer could not do that.', 500)
  }

  async function handle(req, res, expects) {
    const gone = new AbortController()
    res.once('close', () => {
      if (!res.writableFinished) gone.abort()
    })
    let status = 200
    let reply
    try {
      const url = new URL(req.url, 'http://computer')
      const sending = url.pathname === '/put-stream'
      if (expects && !sending) res.writeContinue()
      const route = Object.hasOwn(routes, req.url) ? routes[req.url] : undefined
      if (!sending && !route && req.url !== '/take-stream') throw new Refuse('There is no such action.', 404)
      if (req.method !== 'POST') throw new Refuse('Use POST.', 405)
      if (sending) reply = await putStream(req, res, url.searchParams, expects)
      else {
        const body = await parse(req)
        if (req.url === '/take-stream') return await takeStream(body, res, gone.signal)
        const call = () => route(body, gone.signal)
        if (route === health || route === search) {
          const timeoutMs = route === health ? 10_000 : 30_000
          reply = await schedule({ helper: true, signal: gone.signal, timeoutMs }, call)
        } else reply = await call()
      }
    } catch (error) {
      // Bytes have gone out already: breaking off is the only way left to say no.
      if (res.headersSent || req.aborted) return res.destroy()
      const refusal = explain(error)
      status = refusal.status
      reply = { error: refusal.message }
      // What is still on its way is read and dropped. A caller waiting to be told to send never does.
      if (expects) res.shouldKeepAlive = false
      req.resume()
    }
    if (res.destroyed) return
    res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(reply))
  }
  const server = createServer((req, res) => handle(req, res, false))
  server.on('checkContinue', (req, res) => handle(req, res, true))
  // A 4 GB file on a slow disk takes longer than the five minutes Node allows a request.
  server.requestTimeout = 0
  const sweep = () => sweepParts().catch((error) => console.error('Inbox cleanup failed.', error.code || error.name))
  let sweeping
  server.once('listening', () => {
    sweep()
    sweeping = setInterval(sweep, DAY / 4).unref()
  })
  server.once('close', () => clearInterval(sweeping))
  server.sweepParts = sweepParts
  // Detached children survive this process unless they are killed on the way out.
  server.killAll = () => running.forEach(killGroup)
  return server
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const socket = process.env.RGOS_COMPUTER_SOCKET_PATH || '/run/rgos-computer/exec.sock'
  const workspace = resolve(process.env.RGOS_WORKSPACE || '/var/lib/rgos-computer/workspace')
  mkdirSync(workspace, { recursive: true })
  // Checked on every start, not only at installation: without this block a
  // command could talk to the RGOS app, which trusts callers on this server.
  if (dedicated && (await loopbackReachable())) {
    console.error('Commands could reach services on this server. The bot computer will not start.')
    process.exit(78)
  }
  const server = createComputer({ workspace })
  if (process.env.LISTEN_FDS === '1' && process.env.LISTEN_PID === String(process.pid)) {
    server.listen({ fd: 3 })
  } else {
    rmSync(socket, { force: true })
    // Closed to others from the moment it appears; restored so bots' files keep the usual mode.
    const mask = process.umask(0o117)
    server.listen(socket, () => {
      process.umask(mask)
      chmodSync(socket, 0o660)
    })
  }
  for (const name of ['SIGTERM', 'SIGINT']) {
    process.once(name, () => {
      server.killAll()
      process.exit(0)
    })
  }
}
