import { isIPv4 } from 'node:net'

export function privateIp(value) {
  if (typeof value !== 'string' || !isIPv4(value)) return false
  const [a, b] = value.split('.').map(Number)
  return (
    a === 10 ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && b === 168) ||
    (a === 100 && b >= 64 && b <= 127)
  )
}

export function validUsername(value) {
  return (
    typeof value === 'string' &&
    /^[a-z][a-z0-9-]{0,22}$/.test(value) &&
    !value.endsWith('-') &&
    !['board', 'engine', 'gateway', 'tasks', 'knowledge'].includes(value)
  )
}

export function workerSite(domain, port, address) {
  return 'https://' + domain + ' {\n  import rgos_worker ' + port + ' ' + domain + ' ' + address + '\n}\n'
}
