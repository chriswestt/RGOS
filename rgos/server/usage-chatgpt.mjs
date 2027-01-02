import { spawn } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { codexDisabledFeatures, codexLoginConfig } from './providers.mjs'

// https://developers.openai.com/codex/app-server/ — account/rateLimits/read.
// Never infer a window from its position or treat a model-specific extra
// bucket, pooled credits, or an earned reset as the main Codex allowance.
function windows(result) {
  const buckets = result?.rateLimitsByLimitId
  const limits = buckets && Object.hasOwn(buckets, 'codex') ? buckets.codex : result?.rateLimits
  if (!limits || (limits.limitId != null && limits.limitId !== 'codex')) return []
  if (
    buckets &&
    Object.keys(buckets).length &&
    !Object.hasOwn(buckets, 'codex') &&
    limits.limitId !== 'codex'
  )
    return []
  const output = []
  for (const key of ['primary', 'secondary']) {
    const window = limits[key]
    if (!window) continue
    const { usedPercent, windowDurationMins: minutes, resetsAt } = window
    if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) continue
    if (minutes != null && (!Number.isSafeInteger(minutes) || minutes < 1)) continue
    if (resetsAt != null && (!Number.isSafeInteger(resetsAt) || resetsAt < 1 || resetsAt > 8640000000000))
      continue
    const label =
      minutes == null
        ? key === 'primary'
          ? 'Primary'
          : 'Secondary'
        : minutes === 10080
          ? 'Weekly'
          : minutes % 60 !== 0
            ? minutes + ' min'
            : minutes === 60
              ? '1 hour'
              : minutes / 60 + ' hours'
    output.push({
      label,
      usedPercent,
      ...(minutes != null && { windowMinutes: minutes }),
      ...(resetsAt != null && { resetsAt: resetsAt * 1000 }),
    })
  }
  return output
}

// The background usage probe only reads limits. The owner can separately ask
// the same isolated client for its signed-in account, without a token refresh.
export function readChatGPTUsage(profile, signal) {
  return readClient(profile, signal, 'account/rateLimits/read')
}
export function readChatGPTIdentity(profile, signal) {
  return readClient(profile, signal, 'account/read')
}
// An independent metadata-only probe. No account request, thread or turn.
export function readChatGPTModels(profile, signal) {
  return readClient(profile, signal, 'model/list')
}
async function readClient(profile, signal, method) {
  const empty = method === 'account/read' ? {} : []
  const { id, bin, env, home } = profile ?? {}
  if (
    signal?.aborted ||
    id !== 'chatgpt' ||
    typeof bin !== 'string' ||
    !isAbsolute(bin) ||
    typeof home !== 'string' ||
    !isAbsolute(home) ||
    env?.HOME !== home ||
    env.CODEX_HOME !== join(home, '.codex')
  )
    return empty

  let child, canonical
  try {
    const folder = lstatSync(env.CODEX_HOME)
    if (!folder.isDirectory() || folder.uid !== process.getuid() || folder.mode & 0o077) return empty
    canonical = realpathSync.native(env.CODEX_HOME)
    child = spawn(
      bin,
      [
        'app-server',
        '--stdio',
        ...codexLoginConfig,
        '-c',
        'web_search="disabled"',
        ...codexDisabledFeatures.flatMap((feature) => ['--disable', feature]),
      ],
      {
        cwd: home,
        detached: true,
        shell: false,
        stdio: ['pipe', 'pipe', 'ignore'],
        env: { HOME: home, CODEX_HOME: env.CODEX_HOME, PATH: env.PATH, LANG: 'en_US.UTF-8', NO_COLOR: '1' },
      },
    )
  } catch {
    return empty
  }
  return new Promise((resolve) => {
    let expected = 1
    let buffer = ''
    let bytes = 0
    const fail = () => finish(empty)
    const timer = setTimeout(fail, 10_000)
    function finish(output) {
      if (!expected) return
      expected = 0
      clearTimeout(timer)
      signal?.removeEventListener('abort', fail)
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
      resolve(output)
    }
    function send(message) {
      child.stdin.write(JSON.stringify(message) + '\n')
    }
    function receive(message) {
      if (message.id === undefined && typeof message.method === 'string') return
      if (message.id !== expected || message.method || message.error || !message.result) return fail()
      if (expected === 2) {
        if (method === 'model/list') return finish(message.result.data)
        if (method === 'account/rateLimits/read') return finish(windows(message.result))
        const account = message.result.account
        if (account?.type !== 'chatgpt') return fail()
        return finish({ email: account.email, plan: account.planType })
      }
      const reported = message.result.codexHome
      if (reported !== env.CODEX_HOME && reported !== canonical) return fail()
      expected = 2
      send({ method: 'initialized' })
      if (method === 'account/read') send({ method, id: 2, params: { refreshToken: false } })
      else if (method === 'model/list') send({ method, id: 2, params: { includeHidden: false, limit: 100 } })
      else send({ method, id: 2 })
    }
    child.once('error', fail)
    child.once('close', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (!expected) return
      bytes += Buffer.byteLength(chunk)
      if (bytes > 256 * 1024) return fail()
      buffer += chunk
      try {
        let end
        while (expected && (end = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, end)
          buffer = buffer.slice(end + 1)
          if (line.trim()) receive(JSON.parse(line))
        }
      } catch {
        fail()
      }
    })
    signal?.addEventListener('abort', fail, { once: true })
    send({
      method: 'initialize',
      id: 1,
      params: { clientInfo: { name: 'rgos', title: 'RGOS', version: '1.0' } },
    })
  })
}
