// One explicit public HTTPS document. The renderer lives in a separate network namespace.
import { resolve4 } from 'node:dns/promises'
import { BlockList, isIPv4, isIP } from 'node:net'
import { networkInterfaces } from 'node:os'
import { get } from 'node:https'
import { request } from 'node:http'

const blocked = new BlockList()
for (const net of [
  '0.0.0.0/8',
  '10.0.0.0/8',
  '100.64.0.0/10',
  '127.0.0.0/8',
  '169.254.0.0/16',
  '172.16.0.0/12',
  '192.0.0.0/24',
  '192.0.2.0/24',
  '192.88.99.0/24',
  '192.168.0.0/16',
  '198.18.0.0/15',
  '198.51.100.0/24',
  '203.0.113.0/24',
  '224.0.0.0/3',
]) {
  const [address, bits] = net.split('/')
  blocked.addSubnet(address, Number(bits))
}
export function publicAddress(address) {
  return (
    isIPv4(address) &&
    !blocked.check(address) &&
    !Object.values(networkInterfaces())
      .flat()
      .some((item) => item?.address === address)
  )
}

export function publicPage(raw) {
  if (!raw || raw.length > 1024 || !/^https:\/\/[^/?#@\\\s]+(\/[^?#\\\s]*)?$/i.test(raw)) throw Error()
  const url = new URL(raw)
  if (
    url.port ||
    isIP(url.hostname) ||
    !/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(url.hostname) ||
    /\.(local|internal|home|localhost|invalid|test|onion|lan)$/i.test(url.hostname)
  )
    throw Error()
  return url
}

async function read(res, limit) {
  let bytes = 0
  const parts = []
  for await (const chunk of res) {
    if ((bytes += chunk.length) > limit) throw Error()
    parts.push(chunk)
  }
  return Buffer.concat(parts)
}
async function download(url, signal) {
  for (let count = 0; count < 4; count++) {
    const addresses = await resolve4(url.hostname)
    if (!addresses.length || !addresses.every(publicAddress)) throw Error()
    // Pin the connection to the validated answer. Keep the hostname for SNI and TLS.
    const res = await new Promise((resolve, reject) => {
      get(
        url,
        {
          agent: false,
          family: 4,
          signal,
          lookup: (_host, _opts, done) => done(null, addresses[0], 4),
          headers: { Accept: 'text/html', 'User-Agent': 'RGOS/1.0 (public page reader)' },
        },
        resolve,
      ).once('error', reject)
    })
    if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
      res.destroy()
      const next = publicPage(new URL(res.headers.location, url).href)
      if (next.origin !== url.origin) throw Error()
      url = next
      continue
    }
    if (
      res.statusCode !== 200 ||
      !/^text\/html(?:\s*;|$)/i.test(res.headers['content-type'] || '') ||
      res.headers['content-encoding'] ||
      res.headers['content-disposition']
    ) {
      res.destroy()
      throw Error()
    }
    return { url, html: await read(res, 1_000_000) }
  }
  throw Error()
}
async function render(socketPath, html, signal) {
  const res = await new Promise((resolve, reject) => {
    request({ socketPath, method: 'POST', path: '/', signal }, resolve).once('error', reject).end(html)
  })
  if (res.statusCode !== 200) {
    res.destroy()
    throw Error()
  }
  return JSON.parse(await read(res, 300000))
}

export function pageReader(socketPath, fetchPage = download, view = render) {
  if (!socketPath) return
  return async (task, abort) => {
    const signal = AbortSignal.any([abort, AbortSignal.timeout(24000)])
    try {
      const target = publicPage(task.trim().split(/\s+/, 2)[1])
      const follow = task.match(/^follow: ([^\n]{1,100})$/im)?.[1]?.trim()
      const visit = async (url) => {
        const result = await fetchPage(url, signal)
        const page = await view(socketPath, result.html, signal)
        if (!page.text) throw Error()
        return { ...page, url: result.url }
      }
      let page = await visit(target)
      if (follow) {
        const matches = page.links.filter(([name]) => name === follow)
        if (matches.length !== 1 || !matches[0][1]) throw Error()
        const next = publicPage(new URL(matches[0][1], page.url).href)
        if (next.origin !== target.origin) throw Error()
        page = await visit(next)
      }
      return JSON.stringify({ url: page.url.href, title: page.title, excerpt: page.text })
    } catch {
      return 'No page was read. Say so. Use a public HTTPS HTML page without a login, query or fragment. Scripts are disabled.'
    }
  }
}
