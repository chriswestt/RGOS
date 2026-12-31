import { readFileSync, statfsSync, statSync } from 'node:fs'
import { availableParallelism, freemem, hostname, platform, totalmem, uptime } from 'node:os'

// Observe the machine actually running this worker. Never accept a client
// address, credential, machine ID, shell command or filesystem path.
function vendor() {
  try {
    return readFileSync('/sys/class/dmi/id/sys_vendor', 'utf8').trim()
  } catch {
    return ''
  }
}
function available() {
  if (platform() === 'linux') {
    try {
      const match = /^MemAvailable:\s+(\d+) kB/m.exec(readFileSync('/proc/meminfo', 'utf8'))
      if (match) return Number(match[1]) * 1024
    } catch {}
  }
  return freemem()
}
export function hostComputer({ directory, socket, provider = vendor() } = {}) {
  const hetzner = /^hetzner(?:\s|$)/i.test(provider)
  const name = hostname()
    .split('.')[0]
    .replace(/[^\w-]/g, '')
    .slice(0, 63)
  const info = {
    configured: true,
    assigned: true,
    state: 'running',
    host: hetzner ? 'Hetzner' : 'RGOS host',
    name: hetzner && name ? name : 'RGOS',
    os: { linux: 'Linux', darwin: 'macOS', win32: 'Windows' }[platform()] ?? 'Other',
    cores: availableParallelism(),
  }
  return () => {
    const metrics = {
      ...info,
      uptime: Math.floor(uptime()),
      memory: totalmem(),
      available: available(),
      browser: false,
    }
    try {
      const fs = statfsSync(directory)
      metrics.disk = fs.blocks * fs.bsize
      metrics.free = fs.bavail * fs.bsize
    } catch {}
    try {
      if (socket) metrics.browser = statSync(socket).isSocket()
    } catch {}
    return metrics
  }
}
