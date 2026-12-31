import { spawn } from 'node:child_process'
import { lstat, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir, userInfo } from 'node:os'
import { isAbsolute, join } from 'node:path'

// https://code.claude.com/docs/en/agent-sdk/skills#discover-available-commands
// https://code.claude.com/docs/en/commands#available-commands
// An unknown slash command can become a model prompt. Only use the built-in,
// argument-free command on the tested CLI line. Never fall back to a prompt,
// interactive session, /cost estimate, or private OAuth endpoint.
const args = [
  '--print',
  '--restricted',
  '--safe-mode',
  '--tools',
  '',
  '--strict-mcp-config',
  '--no-session-persistence',
  '--no-chrome',
  '--permission-prompts',
  'none',
  '--prompt-suggestions',
  'false',
  '--system-prompt-snapshot',
  'off',
  '--output-format',
  'stream-json',
  '--verbose',
  '--max-turns',
  '0',
  '/usage',
]

const windows = new Map([
  ['Current session', '5 hours'],
  ['Current week (all models)', 'Weekly'],
  ['Current week (Sonnet)', 'Weekly · Sonnet'],
  ['Current week (Opus)', 'Weekly · Opus'],
  ['Current week (Fable)', 'Weekly · Fable'],
])

// CLI presentation, not a stable API. Ask for UTC and only project a reset
// when the date, zone and optional year resolve within the reported window.
const months = 'Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec'.split(' ')
function reset(text, minutes, now) {
  const parts =
    /^([A-Z][a-z]{2}) (\d{1,2})(?:, (\d{4}))?(?: at|,) (\d{1,2})(?::([0-5]\d))?\s*(am|pm) \((?:UTC|Etc\/UTC|GMT)\)$/i.exec(
      text,
    )
  if (!parts) return
  const [, name, day, explicitYear, hour, minute = '0', period] = parts
  const month = months.indexOf(name)
  if (month < 0 || +hour < 1 || +hour > 12 || +day < 1 || +day > 31) return
  const year = new Date(now).getUTCFullYear()
  const hours = (+hour % 12) + (period.toLowerCase() === 'pm' ? 12 : 0)
  for (const y of [year, year + 1]) {
    if (explicitYear && +explicitYear !== y) continue
    const at = Date.UTC(y, month, +day, hours, +minute)
    if (new Date(at).getUTCMonth() === month && at > now && at <= now + minutes * 60000) return at
  }
}

// Field layout observed in Claude Code 2.1.358. Example of signed-in display
// text: https://github.com/anthropics/claude-code/issues/13585
function parse(output, version) {
  const events = output
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line))
  const [init, reply, result, ...extra] = events.filter(
    (e) => e.type !== 'system' || e.subtype !== 'ui_invalidate',
  )
  if (
    extra.length ||
    init?.type !== 'system' ||
    init.subtype !== 'init' ||
    !init.session_id ||
    events.some((e) => e.session_id !== init.session_id) ||
    init.claude_code_version !== version ||
    init.apiKeySource !== 'none' ||
    init.served_by_anthropic !== true ||
    init.tools?.length !== 0 ||
    init.mcp_servers?.length !== 0 ||
    !Array.isArray(init.slash_commands) ||
    !init.slash_commands.includes('usage')
  )
    return []
  const message = reply?.message
  if (
    reply?.type !== 'assistant' ||
    reply.local_command_run?.command !== 'usage' ||
    reply.local_command_run.args !== '' ||
    reply.parent_tool_use_id !== null ||
    message?.model !== '<synthetic>' ||
    message.role !== 'assistant' ||
    message.content?.length !== 1 ||
    message.content[0].type !== 'text' ||
    message.content[0].text !== result?.result ||
    result?.type !== 'result' ||
    result.subtype !== 'success' ||
    result.is_error !== false ||
    result.local_command !== 'usage' ||
    result.num_turns !== 0 ||
    result.duration_api_ms !== 0 ||
    result.total_cost_usd !== 0 ||
    Object.keys(result.modelUsage).length ||
    result.permission_denials?.length !== 0 ||
    ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].some(
      (k) => result.usage?.[k] !== 0,
    )
  )
    return []
  const now = Date.now()
  const found = new Map()
  for (const line of result.result.split('\n')) {
    const match = /^([^:]{1,40}):\s*(\d{1,3}(?:\.\d+)?)% used(?:\s+·\s+resets (.{1,100}))?$/.exec(line.trim())
    if (!match) continue
    const label = windows.get(match[1])
    if (!label || +match[2] > 100) continue
    if (found.has(label)) return []
    const windowMinutes = label === '5 hours' ? 300 : 10080
    const resetsAt = reset(match[3], windowMinutes, now)
    found.set(label, { label, usedPercent: +match[2], windowMinutes, ...(resetsAt && { resetsAt }) })
  }
  return [...found.values()]
}

function run(bin, argv, env, cwd, signal) {
  if (signal.aborted) return
  return new Promise((resolve) => {
    const child = spawn(bin, argv, {
      env,
      cwd,
      detached: true,
      shell: false,
      stdio: ['ignore', 'pipe', 'ignore'],
    })
    let bytes = 0,
      out = '',
      done = false
    function fail() {
      if (done) return
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
      finish()
    }
    function finish(value) {
      if (done) return
      done = true
      signal.removeEventListener('abort', fail)
      resolve(value)
    }
    child.once('error', fail)
    child.once('close', (code) => finish(code === 0 ? out : undefined))
    child.stdout.once('error', fail)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (done) return
      bytes += Buffer.byteLength(chunk)
      if (bytes > 256 * 1024) return fail()
      out += chunk
    })
    signal.addEventListener('abort', fail, { once: true })
  })
}

// loginProfile has verified the private config paths. Preserve its Keychain
// identity on macOS but never forward shell settings or API credentials.
export async function readClaudeUsage(profile, signal) {
  const { id, bin, env: source, home } = profile ?? {}
  if (
    signal?.aborted ||
    id !== 'claude' ||
    typeof bin !== 'string' ||
    !isAbsolute(bin) ||
    typeof home !== 'string' ||
    !isAbsolute(home) ||
    source?.CLAUDE_CONFIG_DIR !== join(home, '.claude')
  )
    return []
  let cwd
  try {
    const deadline = AbortSignal.timeout(10000)
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline
    const folder = await lstat(home)
    const config = await lstat(source.CLAUDE_CONFIG_DIR)
    if (
      !folder.isDirectory() ||
      folder.uid !== process.getuid() ||
      folder.mode & 0o077 ||
      !config.isDirectory() ||
      config.uid !== process.getuid() ||
      config.mode & 0o022
    )
      return []
    const env = {
      PATH: source.PATH,
      HOME: home,
      CLAUDE_CONFIG_DIR: source.CLAUDE_CONFIG_DIR,
      LANG: 'en_US.UTF-8',
      NO_COLOR: '1',
      TZ: 'UTC',
      DISABLE_AUTOUPDATER: '1',
      // The broader DISABLE_NONESSENTIAL_TRAFFIC switch also disables
      // the client's own subscription usage lookup.
      DISABLE_TELEMETRY: '1',
    }
    if (source.HOME !== home) {
      if (process.platform !== 'darwin') return []
      const { homedir, username } = userInfo()
      if (
        source.HOME !== homedir ||
        source.XDG_CONFIG_HOME !== join(home, '.config') ||
        source.ANTHROPIC_CONFIG_DIR !== join(home, '.config', 'anthropic')
      )
        return []
      Object.assign(env, {
        HOME: homedir,
        USER: username,
        LOGNAME: username,
        XDG_CONFIG_HOME: source.XDG_CONFIG_HOME,
        ANTHROPIC_CONFIG_DIR: source.ANTHROPIC_CONFIG_DIR,
      })
    }
    cwd = await mkdtemp(join(tmpdir(), 'rgos-claude-usage-'))
    env.TMPDIR = env.CLAUDE_CODE_TMPDIR = cwd
    const version = /^(2\.1\.(\d{3,5})) \(Claude Code\)$/.exec(
      (await run(bin, ['--version'], env, cwd, stop))?.trim(),
    )
    if (!version || +version[2] < 358) return []
    const output = await run(bin, args, env, cwd, stop)
    return output && !stop.aborted ? parse(output, version[1]) : []
  } catch {
    return []
  } finally {
    if (cwd) await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}
