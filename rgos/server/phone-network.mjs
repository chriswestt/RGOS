// Serve is foreground-only and scoped to the lifetime of the protected listener.
// Never call up, login, set, reset, funnel or edit existing Serve configuration.
import { execFile, spawn } from 'node:child_process'
import { promisify } from 'node:util'

const paths = [
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  '/usr/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
]
const env = { TAILSCALE_BE_CLI: '1', PATH: '/usr/bin:/bin' }
const unavailable = { state: 'unavailable' }

export function phoneNetwork({ run = promisify(execFile), launch = spawn, fetch = globalThis.fetch } = {}) {
  async function inspect(bin, args) {
    const { stdout } = await run(bin, args, {
      env,
      timeout: 3500,
      killSignal: 'SIGKILL',
      maxBuffer: 262144,
      shell: false,
    })
    return JSON.parse(stdout)
  }
  async function discover() {
    for (const bin of paths) {
      let status
      try {
        status = await inspect(bin, ['status', '--json', '--peers=false'])
      } catch (error) {
        if (error.code === 'ENOENT') continue
        return unavailable
      }
      if (status?.BackendState === 'NeedsLogin') return { state: 'login' }
      if (status?.BackendState !== 'Running' || status.Self?.Online === false) return { state: 'offline' }
      const name =
        typeof status.Self?.DNSName === 'string' ? status.Self.DNSName.toLowerCase().replace(/\.$/, '') : ''
      if (!/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.){2}ts\.net$/.test(name)) return { state: 'dns' }
      if (!Array.isArray(status.CertDomains) || !status.CertDomains.includes(name)) return { state: 'https' }
      try {
        const config = await inspect(bin, ['serve', 'status', '--json'])
        if (
          config !== null &&
          (typeof config !== 'object' || Array.isArray(config) || Object.keys(config).length)
        )
          return { state: 'busy' }
      } catch {
        return unavailable
      }
      return { state: 'ready', bin, origin: 'https://' + name }
    }
    return { state: 'missing' }
  }
  function start({ bin, port, signal, onExit }) {
    signal.throwIfAborted()
    const child = launch(bin, ['serve', '--https=443', 'http://127.0.0.1:' + port], {
      env,
      stdio: 'ignore',
      shell: false,
    })
    const abort = () => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    }
    signal.addEventListener('abort', abort, { once: true })
    function exited() {
      signal.removeEventListener('abort', abort)
      if (!signal.aborted) onExit()
    }
    child.once('error', exited)
    child.once('exit', exited)
  }
  async function probe(origin, signal) {
    const response = await fetch(origin + '/api/pair', { signal, redirect: 'error', cache: 'no-store' })
    if (!response.ok || !response.headers.get('content-type')?.startsWith('application/json')) {
      await response.body?.cancel()
      throw Error()
    }
    return response.json()
  }
  return { discover, start, probe }
}
