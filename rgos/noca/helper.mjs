// Runs in the owner's login session. It dials out to their own RGOS worker,
// waits for a command and passes it to the NOCA controller on this Mac.
import { execFile, spawn } from 'node:child_process'
import { readFileSync, realpathSync } from 'node:fs'
import { request as plain } from 'node:http'
import { request as secure } from 'node:https'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createController } from './controller.mjs'

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

export function post(url, path, body, key, timeout = 60000) {
  return new Promise((resolve, reject) => {
    const target = new URL(path, url)
    const payload = JSON.stringify(body)
    const req = (target.protocol === 'https:' ? secure : plain)(
      target,
      {
        method: 'POST',
        agent: false,
        timeout,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
          ...(key && { Authorization: 'Bearer ' + key }),
        },
      },
      async (res) => {
        try {
          let text = ''
          for await (const chunk of res.setEncoding('utf8')) text += chunk
          if (res.statusCode !== 200) throw Object.assign(Error('HTTP ' + res.statusCode), { status: res.statusCode })
          resolve(JSON.parse(text))
        } catch (error) {
          reject(error)
        }
      },
    )
    req.on('timeout', () => req.destroy(Error('Timed out')))
    req.on('error', reject)
    req.end(payload)
  })
}

export async function serve({ url, key, controller, notice, restart, signal, pause = sleep }) {
  let health = { ready: false, problem: 'starting' },
    checked = 0,
    nudged = Date.now(),
    gap = 60000,
    delay = 1000
  while (!signal?.aborted) {
    if (Date.now() - checked > (health.ready ? 30000 : 5000)) {
      health = await controller.health()
      checked = Date.now()
      // macOS applies a new Screen Recording permission only to a new process.
      // A locked screen looks the same, so slow down to every five minutes.
      if (health.ready) gap = 60000
      else if (Date.now() - nudged > gap) {
        nudged = Date.now()
        gap = Math.min(gap * 2, 300000)
        restart?.()
      }
    }
    try {
      const { command } = await post(url, '/api/computer-link/next', health, key)
      delay = 1000
      if (!command) continue
      let reply
      try {
        const work = {
          begin: async () => (notice?.start(command.name), controller.reset(), controller.settle()),
          end: async () => (notice?.stop(), {}),
          capture: () => controller.capture(command),
          settle: () => controller.settle(),
          act: () => controller.act(command),
        }[command.type]
        if (!work) throw Error('Unknown command')
        reply = { ok: true, ...(await work()) }
      } catch (error) {
        health = await controller.health()
        checked = Date.now()
        // A refused move is news for the bot. A failed screenshot ends the turn.
        reply =
          command.type === 'act' && health.ready
            ? { ok: true, error: String(error.message).slice(0, 200) }
            : { ok: false, code: health.ready ? 'failed' : 'permission' }
      }
      await post(url, '/api/computer-link/result', { id: command.id, ...reply }, key)
    } catch (error) {
      notice?.stop()
      if (error.status === 401) delay = 60000
      await pause(delay)
      delay = Math.min(delay * 2, 30000)
    }
  }
}

// A banner names the bot each time one takes over, and the Mac stays awake
// until it lets go. The name is passed as an argument, never as script text.
function macNotice() {
  let awake
  const stop = () => {
    awake?.kill()
    awake = undefined
  }
  return {
    start(name) {
      stop()
      awake = spawn('/usr/bin/caffeinate', ['-di', '-w', String(process.pid)], { stdio: 'ignore' })
      awake.on('error', () => {})
      const script =
        'on run argv\ndisplay notification "Move the mouse to take over, or press Stop in RGOS." with title (item 1 of argv) & " is using this Mac"\nend run'
      execFile('/usr/bin/osascript', ['-e', script, String(name || 'A bot').slice(0, 64)], () => {})
    },
    stop,
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const home = process.argv[2]
  const settings = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))
  const controller = createController({
    port: settings.port,
    token: readFileSync(join(home, 'token'), 'utf8').split('\t')[0].trim(),
    ca: readFileSync(join(home, 'cert.pem')),
  })
  await serve({
    url: settings.url,
    key: settings.key,
    controller,
    notice: macNotice(),
    // The app wrapper restarts the controller itself, once access is allowed.
    restart: settings.wrapped ? undefined : () =>
      execFile('/bin/launchctl', ['kickstart', '-k', `gui/${process.getuid()}/${settings.controllerLabel}`], () => {}),
  })
}
