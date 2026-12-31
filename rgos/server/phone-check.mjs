// This diagnostic never opens RGOS data, starts a server or changes networking.
import { spawnSync } from 'node:child_process'
import { statSync } from 'node:fs'
import { validateAccess } from './http.mjs'

const cliPaths = [
  '/opt/homebrew/bin/tailscale',
  '/usr/local/bin/tailscale',
  '/usr/bin/tailscale',
  '/Applications/Tailscale.app/Contents/MacOS/Tailscale',
]

function tailscale(run, hostname) {
  // Avoid shell aliases and npm's local bin directory. No RGOS settings,
  // credentials or account environment pass through to the optional CLI.
  let found = false
  for (const bin of cliPaths) {
    try {
      const result = run(bin, ['status', '--json', '--peers=false'], {
        shell: false,
        env: { TAILSCALE_BE_CLI: '1', PATH: '/usr/bin:/bin' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
        timeout: 2500,
        killSignal: 'SIGKILL',
        maxBuffer: 256 * 1024,
      })
      if (result.error?.code === 'ENOENT') continue
      found = true
      if (result.error || result.status !== 0) break
      // Never print CLI output or diagnostics. Even local status can include
      // login links, device names, addresses and identifying account details.
      const status = JSON.parse(result.stdout)
      switch (status.BackendState) {
        case 'NeedsLogin':
          return 'NeedsLogin. Sign in on the host and phone if you choose Tailscale.'
        case 'NeedsMachineAuth':
          return 'Device approval required. Check with the network administrator.'
        case 'Stopped':
          return 'Stopped. Connect the host before using Serve.'
        case 'Starting':
          return 'Starting. Check again after the host connects.'
        case 'Running': {
          if (hostname?.endsWith('.ts.net')) {
            const name = status.Self?.DNSName?.toLowerCase().replace(/\.$/, '')
            if (!name) return 'Running. Verify the full HTTPS device name.'
            if (name !== hostname)
              return 'Running. The configured origin differs from this device’s DNS name.'
            return 'Running. The origin hostname matches this device. Verify HTTPS and Serve separately.'
          }
          return 'Running. Verify HTTPS and Serve separately.'
        }
      }
      break
    } catch {
      found = true
      break
    }
  }
  // No command or failure mode is allowed to echo untrusted CLI information.
  return found
    ? 'Local status unavailable. Check the CLI and daemon.'
    : 'Optional CLI not found in standard locations. Another private HTTPS proxy also works.'
}

function webAppBuilt() {
  return ['index.html', 'sw.js', 'manifest.webmanifest'].every((name) => {
    const file = statSync(new URL('../dist/' + name, import.meta.url), { throwIfNoEntry: false })
    return file?.isFile() && file.size > 0
  })
}

function phoneOrigin(origin, secret) {
  if (!origin || !secret) return
  try {
    validateAccess({ origin, secret })
    const { hostname } = new URL(origin)
    if (/^(?:127\.|0\.0\.0\.0$|\[::(?:1)?\]$)|(?:^|\.)localhost\.?$/i.test(hostname)) return
    return hostname
  } catch {
    return
  }
}

function validContact(value) {
  if (/^mailto:[^\s@]+@[^\s@]+$/.test(value)) return true
  if (!/^https:\/\/[^\s]+$/.test(value)) return false
  const contact = URL.parse(value)
  return !!contact && !contact.username && !contact.password
}

export function checkPhone({ env = process.env, run = spawnSync, built = webAppBuilt } = {}) {
  const { RGOS_ORIGIN: origin, RGOS_OWNER_KEY: secret, RGOS_PUSH_CONTACT: contact } = env
  const hostname = phoneOrigin(origin, secret)
  const port = env.RGOS_PORT || '4317'
  const validPort = /^\d{1,5}$/.test(port) && Number(port) > 0 && Number(port) <= 65535
  const alerts = !!contact && validContact(contact)
  let app = false
  try {
    app = built()
  } catch {}
  const lines = [
    'RGOS phone check • Current shell, web build and local Tailscale status.',
    app ? 'Web app • Page, manifest and service worker found.' : 'Web app • Run npm run build in rgos.',
    hostname
      ? 'Owner mode • HTTPS origin and owner key format accepted.'
      : !origin && !secret
        ? 'Local mode • Never forward this server. Configure RGOS_ORIGIN and RGOS_OWNER_KEY together.'
        : 'Owner mode • Use an exact private HTTPS origin without a path and a random owner key of at least 32 characters.',
    validPort
      ? 'Port • Fixed loopback port configured.'
      : 'Port • Set RGOS_PORT to a fixed port from 1 to 65535.',
    alerts
      ? 'Alerts • Push contact format accepted.'
      : contact
        ? 'Alerts • Fix RGOS_PUSH_CONTACT or remove it before startup.'
        : 'Alerts • Optional. Set RGOS_PUSH_CONTACT to a real mailto: address or HTTPS contact URL.',
    'Tailscale • ' + tailscale(run, hostname),
    'See PHONE.md. Private access, HTTPS, phone sign-in and notification delivery still need verification.',
  ]
  return { canStartOwner: Boolean(app && hostname && validPort && (!contact || alerts)), lines }
}

if (import.meta.filename === process.argv[1]) {
  const { lines, canStartOwner } = checkPhone()
  console.log(lines.join('\n'))
  if (process.argv.includes('--require-owner') && !canStartOwner) process.exitCode = 1
}
