import { spawn } from 'node:child_process'
import { isAbsolute, join } from 'node:path'

// Keep the provider's reset instant. An unused Antigravity bucket can carry
// the Unix epoch as a placeholder until its first window actually starts.
function reset(value) {
  if (value == null) return {}
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/.test(value)) return
  const resetsAt = Date.parse(value)
  if (
    !Number.isSafeInteger(resetsAt) ||
    resetsAt < 0 ||
    new Date(resetsAt).toISOString().slice(0, 19) !== value.slice(0, 19)
  )
    return
  return resetsAt === 0 ? {} : { resetsAt }
}

// https://antigravity.google/docs/cli/commands/usage/
// Only the Gemini model family is eligible. Never substitute other model
// groups, credit balances, token counters or a count with no denominator.
function gemini(data) {
  const groups = data?.command?.data?.groups
  if (
    data?.status !== 'SUCCESS' ||
    data.num_turns !== 0 ||
    data.command?.name !== 'usage' ||
    data.error ||
    !Array.isArray(groups)
  )
    return []
  const result = []
  for (const [id, label, windowMinutes] of [
    ['gemini-5h', '5 hours', 300],
    ['gemini-weekly', 'Weekly', 10080],
  ]) {
    const matches = groups.flatMap((group) =>
      Array.isArray(group?.buckets) ? group.buckets.filter((bucket) => bucket?.id === id) : [],
    )
    if (matches.length !== 1) continue
    const [bucket] = matches
    const fraction = bucket.remaining_fraction
    if (
      (bucket.disabled != null && bucket.disabled !== false) ||
      bucket.remaining_amount != null ||
      !Number.isFinite(fraction) ||
      fraction < 0 ||
      fraction > 1
    )
      continue
    const when = reset(bucket.reset_time)
    if (when) result.push({ label, usedPercent: 100 - 100 * fraction, windowMinutes, ...when })
  }
  return result
}

// https://forum.cursor.com/t/enable-grok-usage-json-for-plan-usage-limits-outside-the-interactive-tui/181335
// The weekly pool and legacy billing month have different boundaries.
function grok(data) {
  if (
    data?.status !== 'ok' ||
    data.partialFailure != null ||
    data.error ||
    !['weekly', 'monthly'].includes(data.period)
  )
    return []
  const { usedPercent } = data
  const when = reset(data.resetsAt)
  if (!when || !Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return []
  const period = data.period === 'weekly' ? { label: 'Weekly', windowMinutes: 10080 } : { label: 'Monthly' }
  return [{ ...period, usedPercent, ...when }]
}

function invoke(bin, args, env, signal, help = false) {
  signal.throwIfAborted()
  return new Promise((resolve) => {
    const child = spawn(bin, args, {
      cwd: env.HOME,
      env,
      shell: false,
      detached: true,
      // agy prints help to stderr. Never parse diagnostics as account data.
      stdio: ['ignore', 'pipe', help ? 'pipe' : 'ignore'],
    })
    let bytes = 0
    const chunks = []
    function finish(result = '') {
      signal.removeEventListener('abort', cancel)
      resolve(result)
    }
    function cancel() {
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
      child.stdout?.destroy()
      child.stderr?.destroy()
      finish()
    }
    for (const stream of [child.stdout, child.stderr]) {
      stream?.on('error', cancel)
      stream?.on('data', (chunk) => {
        bytes += chunk.length
        if (bytes > 128 * 1024) return cancel()
        chunks.push(chunk)
      })
    }
    child.once('error', cancel)
    child.once('close', (status) => finish(status === 0 ? Buffer.concat(chunks).toString('utf8') : ''))
    signal.addEventListener('abort', cancel, { once: true })
  })
}

export async function readOtherUsage(profile, signal) {
  const { id, bin, home, env } = profile ?? {}
  if (
    signal?.aborted ||
    !['gemini', 'grok'].includes(id) ||
    typeof bin !== 'string' ||
    !isAbsolute(bin) ||
    typeof home !== 'string' ||
    !isAbsolute(home) ||
    env?.HOME !== home
  )
    return []
  const google = id === 'gemini'
  const clean = { HOME: home, LANG: 'en_US.UTF-8', PATH: env.PATH, NO_COLOR: '1' }
  if (!google) {
    if (env.GROK_HOME !== join(home, '.grok')) return []
    clean.GROK_HOME = env.GROK_HOME
  }
  try {
    const timeout = AbortSignal.timeout(10000)
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout
    // Older CLIs may accept arbitrary positional text as an initial prompt.
    // Never send the word "usage" unless a plan-level command is advertised.
    const flag = google ? '--no-server' : '--no-auto-update'
    const help = await invoke(bin, [flag, '--help'], clean, stop, true)
    const supported = google
      ? /^\s*usage\s+Show account quota usage\b/m
      : /^\s*usage\s+Print your plan's usage limit\b/m
    if (!supported.test(help)) return []
    // No prompt flags, model, session ID, turn, or input. Grok uses the
    // official client's own background service for this isolated profile.
    const result = await invoke(bin, [flag, 'usage', '--json'], clean, stop)
    if (!result || stop.aborted) return []
    return (google ? gemini : grok)(JSON.parse(result))
  } catch {
    return []
  }
}
