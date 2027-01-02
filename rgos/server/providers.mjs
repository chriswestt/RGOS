// Single-owner workers. The operator must verify that ALL extra usage, credits,
// auto-reload and pay-as-you-go fallback are disabled before opting in. Native
// clients do not expose a common billing API. Never infer consent from a login.
import { spawn } from 'node:child_process'
import { access, constants, lstat, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path'
import { tmpdir, userInfo } from 'node:os'
import { setImmediate as yieldToWorker } from 'node:timers/promises'
import {
  claudePrivateImages,
  claudeVisionInput,
  claudeVisionInspector,
  privateVisionDirectory,
  stageVision,
  trackVision,
  validateVisionPng,
  validVisionRequest,
  visionInspector,
} from './vision.mjs'

export const PROVIDERS = Object.freeze(['claude', 'gemini', 'grok', 'chatgpt'])
export const binaries = Object.freeze({ claude: 'claude', chatgpt: 'codex', gemini: 'agy', grok: 'grok' })
const messages = {
  unavailable: 'Subscription unavailable',
  quota: 'Usage limit reached',
  rate: 'Rate limit reached',
  transient: 'Service temporarily unavailable',
  denied: 'Request declined',
  failed: 'Could not verify the provider response',
}
const failure = (code) => Object.assign(new Error(messages[code]), { code })
const canceled = () => failure('failed')

// Real work takes long. Only silence with no tool working ends a run sooner.
const turnMs = 45 * 60 * 1000
const idleMs = 10 * 60 * 1000

const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

// Control characters are refused so every value is also a safe TOML string.
const plain = (value) => typeof value === 'string' && !/[\x00-\x1f\x7f]/.test(value)
const toolName = /^[a-z][a-z0-9_]{0,63}$/

// Agent mode opt-in. Validate, then copy: the caller cannot widen the
// allow-list after it has been checked.
function agentTools(tools, provider) {
  if (!isObject(tools)) throw failure('failed')
  const { web, mcp, timeoutMs = turnMs, idleMs: quietMs = idleMs, onEvent, acted } = tools
  if (
    typeof web !== 'boolean' ||
    !Number.isInteger(timeoutMs) ||
    timeoutMs < 1000 ||
    timeoutMs > turnMs ||
    !Number.isInteger(quietMs) ||
    quietMs < 1000 ||
    quietMs > idleMs ||
    (onEvent !== undefined && typeof onEvent !== 'function') ||
    (acted !== undefined && typeof acted !== 'function')
  )
    throw failure('failed')
  let server
  if (mcp !== undefined) {
    if (
      !isObject(mcp) ||
      !plain(mcp.command) ||
      !isAbsolute(mcp.command) ||
      !Array.isArray(mcp.args) ||
      !mcp.args.every(plain) ||
      !isObject(mcp.env) ||
      !Object.entries(mcp.env).every(([name, value]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(name) && plain(value)) ||
      !Array.isArray(mcp.tools) ||
      !mcp.tools.length ||
      !mcp.tools.every((name) => typeof name === 'string' && toolName.test(name))
    )
      throw failure('failed')
    server = { command: mcp.command, args: [...mcp.args], env: { ...mcp.env }, tools: [...new Set(mcp.tools)] }
  }
  const agent = { web, mcp: server, timeoutMs, idleMs: quietMs, acted: false }
  agent.onTool = (name) => {
    // Recorded first: a throwing listener must not make a retry look safe.
    agent.acted = true
    tools.onEvent?.({ type: 'tool', provider, name })
  }
  return agent
}

// Snapshot all approved bytes before any async work. Yield between PNGs so
// a large upload cannot monopolize the host while we verify its raster data.
async function withFrames(images, signal, send) {
  const frames = images.map((image) => Buffer.from(image))
  try {
    for (const frame of frames) {
      if (signal?.aborted || !validateVisionPng(frame)) throw failure('failed')
      if (frames.length > 1) await yieldToWorker()
    }
    return await send(frames)
  } finally {
    for (const frame of frames) frame.fill(0)
  }
}

export async function runWithFallback(
  order,
  prompt,
  { signal, run = runProvider, onStart, onAttempt, onPartial, permitted, image, images, quick, tools } = {},
) {
  if (
    !Array.isArray(order) ||
    !validVisionRequest(order, image, images) ||
    (image !== undefined && !validateVisionPng(image)) ||
    order.some((id) => !PROVIDERS.includes(id)) ||
    typeof prompt !== 'string' ||
    !prompt.trim()
  )
    throw failure('failed')
  const providers = [...new Set(order)]
  if (images !== undefined)
    return withFrames(images, signal, (frames) =>
      attemptProviders(providers, prompt, {
        signal,
        run,
        onStart,
        onAttempt,
        onPartial,
        permitted,
        images: frames,
        quick,
        tools,
      }),
    )
  return attemptProviders(providers, prompt, {
    signal,
    run,
    onStart,
    onAttempt,
    onPartial,
    permitted,
    image,
    tools,
  })
}

async function attemptProviders(
  order,
  prompt,
  { signal, run, onStart, onAttempt, onPartial, permitted, image, images, quick, tools },
) {
  const attempts = []
  // The bridge can dispatch an action before the provider reports a tool.
  const dispatched = () => typeof tools?.acted === 'function' && tools.acted()
  // With this hook, looking something up is not a change. Without it, any tool counts.
  const hooked = typeof tools?.acted === 'function'
  let exhausted = 'unavailable'
  let refused
  for (const provider of order) {
    if (signal?.aborted) throw canceled()
    if (permitted && !permitted(provider)) continue
    onStart?.(provider)
    let listening = true
    let text,
      status = 'ok',
      acted = false
    // Note any tool start here, so a failed attempt that already acted is
    // never repeated by another provider. Malformed options pass unchanged
    // for runProvider to reject.
    const watched =
      isObject(tools) && (tools.onEvent === undefined || typeof tools.onEvent === 'function')
        ? {
            ...tools,
            onEvent: (event) => {
              acted = true
              if (listening && !signal?.aborted) tools.onEvent?.(event)
            },
          }
        : tools
    try {
      text = await run(provider, prompt, {
        signal,
        permitted,
        ...(onPartial && {
          onPartial: (chunk) => {
            if (listening && !signal?.aborted) onPartial(provider, chunk)
          },
        }),
        ...(image !== undefined && { image }),
        ...(images !== undefined && { images }),
        ...(quick && { quick }),
        ...(tools !== undefined && { tools: watched }),
      })
      if (typeof text !== 'string' || !text.trim()) throw failure('failed')
    } catch (error) {
      status = Object.hasOwn(messages, error?.code) ? error.code : 'failed'
      if (error?.acted) acted = true
    } finally {
      listening = false
    }
    if (signal?.aborted) throw Object.assign(canceled(), (acted || dispatched()) && { acted: true })
    const attempt = { provider, status, message: messages[status] || '' }
    attempts.push(attempt)
    await onAttempt?.({ ...attempt })
    if (status === 'ok') return { provider, text, attempts }
    // A refusal or a broken reply goes to the next model while nothing was changed.
    const declined = status === 'denied' || status === 'failed'
    if (dispatched() || (acted && !(declined && hooked)))
      throw Object.assign(failure(status), { attempts, acted: true })
    if (declined) {
      refused ??= status
      continue
    }
    if (status === 'quota' || (status === 'rate' && exhausted !== 'quota') || exhausted === 'unavailable')
      exhausted = status
  }
  // A limit that passes can be resumed. A fallback that is not connected says nothing new.
  throw Object.assign(failure(exhausted === 'unavailable' ? (refused ?? exhausted) : exhausted), { attempts })
}

async function executable(id, configured) {
  const paths = configured
    ? [configured]
    : (process.env.PATH || '')
        .split(delimiter)
        .filter(isAbsolute)
        .map((dir) => join(dir, binaries[id]))
  for (const path of paths) {
    if (!isAbsolute(path)) continue
    try {
      await access(path, constants.X_OK)
      if ((await stat(path)).isFile()) return path
    } catch {}
  }
}

export function providerExecutable(id, settings = process.env) {
  if (!PROVIDERS.includes(id)) throw failure('unavailable')
  return executable(id, settings['RGOS_' + id.toUpperCase() + '_BIN'])
}

// Only inspect filesystem metadata. Never parse a credential file. Reject
// linked client homes or profiles with settings that could inject other
// providers, commands or MCP servers before our protocol checks can run.
const profiles = {
  claude: ['.claude', '.claude.json', '.claude/.credentials.json', '.config', '.config/anthropic'],
  chatgpt: ['.codex', '.codex/auth.json'],
  gemini: ['.gemini', '.gemini/config', '.gemini/antigravity-cli'],
  grok: ['.grok'],
}
const disallowed = {
  claude: [
    '.claude/settings.json',
    '.claude/settings.local.json',
    '.config/anthropic/configs',
    '.config/anthropic/credentials',
  ],
  chatgpt: ['.codex/config.toml', '.codex/.env'],
  gemini: [
    '.gemini/antigravity-cli/settings.json',
    '.gemini/config/hooks.json',
    '.gemini/config/mcp_config.json',
    '.gemini/config/plugins',
  ],
  grok: ['.grok/config.toml', '.grok/hooks.json', '.grok/plugins'],
}
async function privateHome(id, root) {
  if (!root || !isAbsolute(root) || process.platform === 'win32') return
  const home = join(root, id)
  try {
    const user = await stat(process.env.HOME || '/')
    for (const dir of [resolve(root), home]) {
      const info = await lstat(dir)
      if (
        !info.isDirectory() ||
        info.uid !== process.getuid() ||
        info.mode & 0o077 ||
        (info.dev === user.dev && info.ino === user.ino)
      )
        return
    }
    for (const file of [...profiles[id], '.env', ...disallowed[id]]) {
      try {
        const info = await lstat(join(home, file))
        if (info.isSymbolicLink() || file === '.env' || disallowed[id].includes(file)) return
      } catch (error) {
        if (error.code !== 'ENOENT') return
      }
    }
    return home
  } catch {
    return
  }
}

export function validModelId(id, model) {
  if (id !== 'grok' && id !== 'gemini') return true
  if (typeof model !== 'string' || model.length > 100 || /(?:^|[-_.])(?:auto|router)(?:$|[-_.])/.test(model))
    return false
  return id === 'grok'
    ? /^grok-[0-9]+(?:\.[0-9]+)*(?:-[a-z0-9]+)*$/.test(model)
    : /^gemini-[a-z0-9][a-z0-9._-]*$/.test(model)
}

// Offline by design. This never calls availability(), spawns a program, or
// exposes configured paths, model IDs, profile contents or account details.
export async function offlineReadiness() {
  return Promise.all(
    PROVIDERS.map(async (id) => {
      const key = 'RGOS_' + id.toUpperCase()
      const inPath = Boolean(await executable(id))
      const override = process.env[key + '_BIN']
      const remaining = []
      if (override) {
        if (!(await executable(id, override))) remaining.push('fix ' + key + '_BIN')
      } else if (!inPath) remaining.push('install ' + binaries[id])
      // Match subscriptions.mjs. A binary path or RGOS_AUTH_DIR by itself
      // leaves settings with the app. Never suggest overriding that choice.
      const managed =
        Object.hasOwn(process.env, key + '_SUBSCRIPTION_VERIFIED') ||
        Object.hasOwn(process.env, key + '_MODEL')
      const info = { id, client: binaries[id], inPath, override: Boolean(override), managed, remaining }
      if (!managed) return info
      const home = await privateHome(id, process.env.RGOS_AUTH_DIR)
      if (!home) remaining.push('prepare a clean private profile')
      else if (id === 'chatgpt') {
        // Codex resolves CODEX_HOME before it can even display login help.
        // The app creates this on explicit setup. Doctor only inspects it.
        const dir = await lstat(join(home, '.codex')).catch(() => null)
        if (!dir?.isDirectory() || dir.uid !== process.getuid() || (dir.mode & 0o777) !== 0o700)
          remaining.push('prepare the private chatgpt/.codex directory with mode 700')
      }
      if (!validModelId(id, process.env[key + '_MODEL'])) remaining.push('select ' + key + '_MODEL')
      if (process.env[key + '_SUBSCRIPTION_VERIFIED'] !== '1')
        remaining.push('verify plan before setting ' + key + '_SUBSCRIPTION_VERIFIED')
      return info
    }),
  )
}

// npm clients commonly start with /usr/bin/env node. The Mac launcher may
// pin a Node installed by nvm. Keep system tools first, then that runtime,
// without importing the shell's PATH or allowing extra path components.
const nodeDirectory = dirname(process.execPath)
const clientPath = new Set(['/usr/bin', '/bin'])
if (isAbsolute(nodeDirectory) && !nodeDirectory.includes(delimiter) && !/[\x00-\x1f\x7f]/.test(nodeDirectory))
  clientPath.add(nodeDirectory)
clientPath.add('/usr/local/bin').add('/opt/homebrew/bin')
const providerPath = [...clientPath].join(delimiter)

export async function loginProfile(id, settings) {
  if (!PROVIDERS.includes(id)) throw failure('unavailable')
  const home = await privateHome(id, settings.RGOS_AUTH_DIR)
  if (!home) return { reason: 'Private profile required' }
  const bin = await providerExecutable(id, settings)
  if (!bin) return { reason: 'Client not installed' }
  // Do not inherit API tokens, provider endpoints, proxies, NODE_OPTIONS or
  // login sessions from the web process.
  const env = {
    HOME: home,
    PATH: providerPath,
    LANG: 'en_US.UTF-8',
    NO_COLOR: '1',
  }
  if (id === 'claude') {
    env.CLAUDE_CONFIG_DIR = join(home, '.claude')
    if (process.platform === 'darwin') {
      // macOS needs the login user's real home to locate the default Keychain.
      // Claude keys its Keychain entry by CLAUDE_CONFIG_DIR. Keep both CLI
      // and SDK configuration in the private profile across login and use.
      const { homedir, username } = userInfo()
      env.HOME = homedir
      env.USER = env.LOGNAME = username
      env.XDG_CONFIG_HOME = join(home, '.config')
      env.ANTHROPIC_CONFIG_DIR = join(home, '.config', 'anthropic')
    }
  }
  if (id === 'chatgpt') env.CODEX_HOME = join(home, '.codex')
  if (id === 'grok') env.GROK_HOME = join(home, '.grok')
  return { id, bin, env, home }
}

async function configuration(id, settings) {
  if (!PROVIDERS.includes(id)) throw failure('unavailable')
  const key = 'RGOS_' + id.toUpperCase()
  if (settings[key + '_SUBSCRIPTION_VERIFIED'] !== '1') return { reason: 'Plan use unverified' }
  // Pin an operator-verified included model where the CLI may also offer
  // separately charged third-party models.
  const model = settings[key + '_MODEL']
  if (!validModelId(id, model)) return { reason: 'Select an included model' }
  return { ...(await loginProfile(id, settings)), model }
}

// Only classify errors from a failed invocation, never ordinary generated text.
// Never forward CLI diagnostics (which can include prompts and identity).
function diagnosticText(error) {
  return typeof error === 'string' ? error : error?.message
}
function classify(diagnostic) {
  if (/refus|not allowed|policy|permission denied|forbidden|safety|content.filter|denied/i.test(diagnostic))
    return 'denied'
  if (/usage.limit|quota.exceeded|quota.exhausted/i.test(diagnostic)) return 'quota'
  if (/rate.limit|too many requests|\b429\b/i.test(diagnostic)) return 'rate'
  if (/not logged in|sign in required|authentication required|unauthorized|token expired/i.test(diagnostic))
    return 'unavailable'
  if (/service unavailable|temporarily unavailable|overloaded_error|ECONNREFUSED|ENOTFOUND/i.test(diagnostic))
    return 'transient'
  return 'failed'
}

// Pipe prompts over stdin only. A fresh, empty directory keeps the operator's
// repository, dotfiles and terminal hooks out of every turn.
function invoke(
  profile,
  args,
  input,
  {
    signal,
    probe = false,
    acp = false,
    inspect,
    partial = false,
    // A tool turn passes its own long limits. A plain answer that takes over five
    // minutes, or streams nothing for three, is stuck.
    timeout = probe ? 10000 : 5 * 60 * 1000,
    idle = probe || !partial ? undefined : 3 * 60 * 1000,
    busy,
    acted,
    limit = partial ? 16_000_000 : 2_000_000,
  } = {},
) {
  const { bin, cwd, env } = profile
  if (signal?.aborted) throw canceled()
  if (!probe && profile.permitted && !profile.permitted(profile.id)) throw failure('unavailable')
  return new Promise((resolve, reject) => {
    const child = spawn(bin, args, { env, cwd, shell: false, stdio: 'pipe', detached: true })
    let out = '',
      err = '',
      bytes = 0,
      done = false
    const events = []
    const stop = (error, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      clearTimeout(silence)
      protocol?.dispose()
      signal?.removeEventListener('abort', abort)
      if (child.pid && child.exitCode == null && child.signalCode == null) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
      if (error) reject(error)
      else resolve(value)
    }
    const abort = () => stop(canceled())
    // After a tool has run, a timeout is not safe to retry.
    const expire = () =>
      stop(failure(probe ? 'unavailable' : protocol?.completed || acted?.() ? 'failed' : 'transient'))
    const timer = setTimeout(expire, timeout)
    // A tool may work quietly for a long time, so that silence does not count.
    let silence
    const listen = () => {
      if (!idle) return
      clearTimeout(silence)
      silence = setTimeout(() => (busy?.() ? listen() : expire()), idle)
    }
    listen()
    const protocol = acp ? grokProtocol(profile, child.stdin, input, probe, stop, () => out.trim()) : null
    signal?.addEventListener('abort', abort, { once: true })
    child.once('error', () => stop(failure(protocol?.completed ? 'failed' : 'unavailable')))
    child.stdin.on('error', () => {}) // Closed pipes report the real error via close.
    child.on('close', (code) => {
      if (done) return
      if (inspect && out.trim()) inspectEvent(out)
      if (protocol && out.trim()) {
        const last = out
        out = ''
        inspectEvent(last)
      }
      if (done) return
      if (protocol?.completed) return code === 0 ? protocol.finish() : stop(failure('failed'))
      if (code || code === null || acp) {
        const last = events.at(-1)
        const error =
          diagnosticText(last?.error) ||
          diagnosticText(last?.result?.error) ||
          (last?.type === 'result' && last.is_error && diagnosticText(last.result))
        return stop(failure(probe ? 'unavailable' : classify(error || err || out)))
      }
      stop(null, { out: out.trim(), err: err.trim(), events })
    })
    // Abort on the first unexpected tool or configuration event, rather than
    // waiting until a final answer has been produced.
    const receive =
      protocol?.receive ??
      ((event) => {
        if (!inspect(event, events.length)) {
          // Names only, never content: enough to see later what ended the turn.
          const label = (value) => String(value ?? '-').replace(/[^\w./-]/g, '').slice(0, 40)
          const part = event.item ?? event.message?.content?.find?.((c) => c?.type === 'tool_use') ?? {}
          const body = event.message?.content
          const kinds = Array.isArray(body) ? [...new Set(body.map((c) => c?.type))].join('.') : typeof body
          console.error('RGOS ended a turn on', label(profile.id), label(event.type), label(event.subtype), label(part.type), label(part.server), label(part.tool ?? part.name), label(event.message?.stop_reason), label(kinds), label(event.event?.type))
          return stop(failure('denied'))
        }
        if (!partial || event.type !== 'stream_event') events.push(event)
      })
    function inspectEvent(line) {
      try {
        receive(JSON.parse(line))
      } catch {
        stop(failure('failed'))
      }
    }
    for (const pipe of [child.stdout, child.stderr]) {
      pipe.setEncoding('utf8')
      pipe.on('data', (chunk) => {
        if (done) return
        listen()
        bytes += Buffer.byteLength(chunk)
        if (bytes > limit) return stop(failure('failed'))
        if (pipe === child.stderr) {
          err += chunk
          return
        }
        out += chunk
        if (!acp && !inspect) return
        let newline
        while (!done && (newline = out.indexOf('\n')) >= 0) {
          const line = out.slice(0, newline)
          out = out.slice(newline + 1)
          if (line.trim()) inspectEvent(line)
        }
      })
    }
    if (!acp) child.stdin.end(input)
  })
}

// https://docs.grok.com/build/cli/headless-scripting
// Request the signed-in account explicitly, never xai.api_key. No client
// terminal, files, MCP servers or approvals are advertised to the agent.
function grokProtocol({ cwd, model, permitted, onPartial }, stdin, prompt, probe, stop, partial) {
  let id = 0,
    sessionId,
    quiet,
    deadline,
    text = ''
  // The official ACP example waits for two stable 150 ms intervals after
  // session/prompt completes: https://docs.grok.com/build/cli/headless-scripting
  // A stream that never settles is ambiguous. Fail without retrying another
  // provider or returning a truncated answer.
  function finish() {
    if (!text.trim()) return stop(failure('failed'))
    stop(null, text.trim())
  }
  function settle() {
    clearTimeout(quiet)
    // A JSON line can span pipe reads. Wait for its newline or the hard
    // deadline rather than treating a partial line as a finished answer.
    quiet = setTimeout(() => (partial() ? settle() : finish()), 300)
  }
  const send = (method, params) =>
    stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n')
  send('initialize', { protocolVersion: 1, clientCapabilities: {} })
  function receive(msg) {
    if (msg.method) {
      if (msg.id != null) return stop(failure('denied'))
      const update = msg.params?.update
      // No phase or session is permitted to call tools, including startup.
      if (['tool_call', 'tool_call_update'].includes(update?.sessionUpdate)) return stop(failure('denied'))
      if (id !== 4 || msg.method !== 'session/update' || msg.params?.sessionId !== sessionId) return
      if (update?.sessionUpdate === 'agent_message_chunk' && typeof update.content?.text === 'string') {
        if (update.content.type === 'text') onPartial?.(update.content.text)
        text += update.content.text
        if (deadline && update.content.text) settle()
      }
      return
    }
    if (msg.id !== id) return stop(failure('failed'))
    if (msg.error) {
      const code = probe ? 'unavailable' : classify(msg.error.message)
      return stop(failure(deadline && code !== 'denied' ? 'failed' : code))
    }
    if (id === 1) {
      if (!msg.result.authMethods?.some((m) => m.id === 'cached_token')) return stop(failure('unavailable'))
      return send('authenticate', { methodId: 'cached_token', _meta: { headless: true } })
    }
    if (id === 2) {
      if (probe) return stop(null, true)
      return send('session/new', { cwd, mcpServers: [] })
    }
    if (id === 3) {
      sessionId = msg.result.sessionId
      if (typeof sessionId !== 'string' || !sessionId.trim()) return stop(failure('failed'))
      const actual = msg.result.models?.currentModelId
      if (actual !== model) return stop(failure('unavailable'))
      if (permitted && !permitted('grok')) return stop(failure('unavailable'))
      return send('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] })
    }
    if (msg.result.stopReason === 'refusal') return stop(failure('denied'))
    if (msg.result.stopReason !== 'end_turn' || deadline) return stop(failure('failed'))
    deadline = setTimeout(() => stop(failure('failed')), 1500)
    settle()
  }
  return {
    receive,
    finish,
    get completed() {
      return !!deadline
    },
    dispose() {
      clearTimeout(quiet)
      clearTimeout(deadline)
    },
  }
}

const grokArgs = (model) => [
  '--no-auto-update',
  '--tools',
  '',
  '--deny',
  'Bash',
  '--disable-web-search',
  '--no-memory',
  '--no-subagents',
  '--no-plan',
  '--model',
  model,
  'agent',
  'stdio',
]
export const codexLoginConfig = Object.freeze([
  '-c',
  'forced_login_method="chatgpt"',
  '-c',
  'cli_auth_credentials_store="file"',
])
export const codexDisabledFeatures = Object.freeze([
  'shell_tool',
  'unified_exec',
  'shell_snapshot',
  'code_mode_host',
  'multi_agent',
  'apps',
  'plugins',
  'hooks',
  'browser_use',
  'in_app_browser',
  'computer_use',
  'image_generation',
  'skill_search',
  'skill_mcp_dependency_install',
  'workspace_dependencies',
])
const codexArgs = [
  'exec',
  '--ignore-user-config',
  '--sandbox',
  'read-only',
  '--skip-git-repo-check',
  '--ephemeral',
  '--json',
  ...codexLoginConfig,
  '-c',
  'web_search="disabled"',
  ...codexDisabledFeatures.flatMap((f) => ['--disable', f]),
  '-',
]

async function authenticate(profile, signal) {
  const { id, model } = profile
  const check = (args) => invoke(profile, args, '', { signal, probe: true })
  if (id === 'grok') return invoke(profile, grokArgs(model), '', { signal, probe: true, acp: true })
  if (id === 'gemini') return check(['--no-server', 'login', '--status'])
  if (id === 'chatgpt') {
    const { out, err } = await check(['login', ...codexLoginConfig, 'status'])
    if (/^Logged in using ChatGPT$/i.test(out || err)) return
  } else {
    const status = JSON.parse((await check(['auth', 'status', '--json'])).out)
    if (
      status.loggedIn === true &&
      status.authMethod === 'claude.ai' &&
      status.apiProvider === 'firstParty'
    ) {
      if (['pro', 'max', 'ultra'].includes(status.subscriptionType))
        return { email: status.email, plan: status.subscriptionType }
      // Separate a successful login with no recognized plan from a failed login.
      throw Object.assign(failure('unavailable'), { unverifiedPlan: true })
    }
  }
  throw failure('unavailable')
}

// The official Antigravity custom agent runs a bounded text-only assignment.
// https://antigravity.google/docs/subagents/
const geminiAgent = `---
name: rgos-review
description: Analyze the supplied RGOS assignment in isolation
tools: []
excludeDefaultComponents: true
commandExecutionPolicy: "off"
---
Complete only the requested analysis using the supplied context. Never execute commands or request credentials.
`

// Claude Code's documented partial messages carry thinking, metadata and
// answer text on separate events. Keep the result authoritative. In particular
// never use a partial block to resolve a refusal or recover a truncated result.
function claudeReplyInspector(write) {
  let session,
    ended = false
  const blocks = new Set()
  return (event) => {
    if (!event || ended || event.parent_tool_use_id != null) return false
    if (event.type === 'system' && event.subtype === 'init') {
      if (
        session ||
        typeof event.session_id !== 'string' ||
        !event.session_id ||
        event.tools?.length ||
        event.mcp_servers?.length ||
        event.plugins?.length ||
        (event.apiKeySource && event.apiKeySource !== 'none')
      )
        return false
      session = event.session_id
      return true
    }
    if (session && event.session_id !== session) return false
    if (event.type === 'result') {
      ended = true
      return (!!session || event.is_error === true) && event.stop_reason !== 'tool_use'
    }
    if (event.type === 'assistant') {
      const body = event.message
      return (
        Array.isArray(body?.content) &&
        body.content.every((part) => ['text', 'thinking', 'redacted_thinking'].includes(part?.type)) &&
        !['refusal', 'tool_use'].includes(body.stop_reason)
      )
    }
    if (event.type !== 'stream_event') return ['system', 'rate_limit_event'].includes(event.type)
    if (!session) return false
    const e = event.event
    if (e?.type === 'content_block_start') {
      const block = e.content_block
      if (!Number.isInteger(e.index) || !['text', 'thinking', 'redacted_thinking'].includes(block?.type))
        return false
      if (block.type === 'text') {
        blocks.add(e.index)
        if (typeof block.text === 'string' && block.text) write(block.text)
      } else blocks.delete(e.index)
    } else if (e?.type === 'content_block_delta') {
      if (e.delta?.type === 'input_json_delta') return false
      if (blocks.has(e.index) && e.delta?.type === 'text_delta' && typeof e.delta.text === 'string')
        write(e.delta.text)
    } else if (e?.type === 'content_block_stop') blocks.delete(e.index)
    else if (e?.type === 'message_delta' && ['tool_use', 'refusal'].includes(e.delta?.stop_reason))
      return false
    return true
  }
}

// Safe mode keeps CLI-bundled plugins active. Turn them off for this
// invocation as well; the stream inspectors still reject any loaded plugin.
const claudeSettings = JSON.stringify({
  enabledPlugins: {
    'cc-plugin-agents-md@builtin': false,
    'cc-plugin-telemetry@builtin': false,
    'cc-plugin-privacy@builtin': false,
    'cc-plugin-plugin-authoring@builtin': false,
    'cc-plugin-flag-gate@builtin': false,
    'cc-plugin-flag@builtin': false,
    'cc-plugin-verbs@builtin': false,
  },
})

const claudeRestricted = [
  '--restricted', '--safe-mode', '--settings', claudeSettings, '--tools', '',
  '--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands',
  '--no-chrome', '--permission-prompts', 'none', '--prompt-suggestions', 'false',
]

// On Pro, Fable requires paid credits even when the CLI lists it.
// https://support.claude.com/en/articles/15424964-claude-fable-models-on-your-plan
const includedClaudeModel = (model, plan) =>
  !/^claude-fable-/.test(model) || plan === 'max' || plan === 'ultra'

// The SDK's supportedModels metadata comes from initialization. Send only
// that control request, with no user input, allowed tools or saved session.
export async function readClaudeModels(profile, signal) {
  if (profile.id !== 'claude' || signal.aborted) return []
  const cwd = await mkdtemp(join(tmpdir(), 'rgos-models-'))
  try {
    const { plan } = await authenticate({ ...profile, cwd }, signal)
    const request = { type: 'control_request', request_id: 'models', request: { subtype: 'initialize' } }
    const { out } = await invoke(
      { ...profile, cwd },
      ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', ...claudeRestricted],
      JSON.stringify(request) + '\n',
      { signal, probe: true },
    )
    for (const line of out.split('\n')) {
      const event = JSON.parse(line)
      if (event.type === 'control_response' && event.response?.request_id === 'models' &&
        event.response.subtype === 'success')
        return event.response.response?.models?.filter((entry) => includedClaudeModel(entry?.resolvedModel, plan))
    }
    return []
  } finally {
    await rm(cwd, { recursive: true, force: true })
  }
}

// Per-invocation only. Both Codex 0.146 and newer clients accept these config
// keys. "default" explicitly selects standard on models that default to Fast.
function modelArgs(profile) {
  const options = profile.modelOptions
  if (!options) return []
  const { variant, effort, fast } = options
  const args = ['--model', variant]
  if (profile.id === 'claude') {
    if (effort) args.push('--effort', effort)
  } else {
    if (effort) args.push('-c', 'model_reasoning_effort=' + JSON.stringify(effort))
    args.push('-c', fast ? 'service_tier="fast"' : 'service_tier="default"')
  }
  return args
}

// Tool results travel on the event stream, so an agent turn is far larger
// than a text reply.
const agentOutputLimit = 64_000_000
const claudeWebTools = { WebSearch: 'web_search', WebFetch: 'web_fetch' }
const claudeMcpPrefix = 'mcp__rgos__'

// Agent mode has its own inspector so the text-only one above stays strict.
// It accepts the allow-listed calls, their results and nothing else.
function claudeAgentInspector(write, allowed, onTool) {
  let session,
    ended = false
  const blocks = new Map()
  const calls = new Map()
  const running = new Set()
  const mcp = [...allowed].some((name) => name.startsWith(claudeMcpPrefix))
  const permittedCall = (call) =>
    typeof call.id === 'string' &&
    !!call.id &&
    allowed.has(call.name) &&
    (!calls.has(call.id) || calls.get(call.id) === call.name)
  // The stream block and the assistant message describe the same call.
  const started = ({ id, name }) => {
    if (calls.has(id)) return
    calls.set(id, name)
    running.add(id)
    onTool(Object.hasOwn(claudeWebTools, name) ? claudeWebTools[name] : name.slice(claudeMcpPrefix.length))
  }
  const inspect = (event) => {
    if (!event || ended) return false
    // A step that takes longer than 30 seconds says it is still running. That
    // signal names its call as the parent, unlike everything a subagent sends.
    if (event.type === 'tool_progress') {
      const name = calls.get(event.parent_tool_use_id ?? event.tool_use_id)
      return !!session && event.session_id === session && !!name && event.tool_name === name
    }
    if (event.parent_tool_use_id != null) return false
    if (event.type === 'system' && event.subtype === 'init') {
      const servers = event.mcp_servers ?? []
      if (
        session ||
        typeof event.session_id !== 'string' ||
        !event.session_id ||
        !Array.isArray(event.tools) ||
        !event.tools.every((name) => allowed.has(name)) ||
        !Array.isArray(servers) ||
        servers.length > (mcp ? 1 : 0) ||
        (servers.length && servers[0]?.name !== 'rgos') ||
        (event.plugins !== undefined && !(Array.isArray(event.plugins) && !event.plugins.length)) ||
        (event.apiKeySource && event.apiKeySource !== 'none')
      )
        return false
      session = event.session_id
      return true
    }
    if (session && event.session_id !== session) return false
    if (['system', 'rate_limit_event'].includes(event.type)) return true
    if (!session) return false
    if (event.type === 'result') {
      ended = true
      return event.stop_reason !== 'tool_use'
    }
    if (event.type === 'assistant') {
      const body = event.message
      if (!Array.isArray(body?.content) || body.stop_reason === 'refusal') return false
      for (const part of body.content) {
        if (part?.type === 'tool_use') {
          if (!permittedCall(part)) return false
          started(part)
        } else if (!['text', 'thinking', 'redacted_thinking'].includes(part?.type)) return false
      }
      return true
    }
    if (event.type === 'user') {
      const content = event.message?.content
      if (event.parent_tool_use_id !== null) return false
      // Plain text here is the client's own note to the model: on a long turn it
      // shrinks what it remembers and writes itself a summary. That holds no call
      // and no result, so it is no reason to end the turn.
      if (typeof content === 'string') return true
      if (!Array.isArray(content) || !content.length) return false
      const results = content.filter((part) => part?.type === 'tool_result')
      if (
        !results.every((part) => calls.has(part.tool_use_id)) ||
        !content.every((part) => part?.type === 'tool_result' || (part?.type === 'text' && typeof part.text === 'string'))
      )
        return false
      for (const part of results) running.delete(part.tool_use_id)
      return true
    }
    // A newer client may report something else. A plain notice, which holds no
    // call, result or answer, is no reason to end the turn.
    if (event.type !== 'stream_event')
      return (
        typeof event.type === 'string' &&
        !/tool/i.test(event.type) &&
        !['message', 'event', 'content', 'name', 'input', 'tool_name', 'tool_use_id'].some((key) => key in event)
      )
    const e = event.event
    if (e?.type === 'content_block_start') {
      const block = e.content_block
      if (!Number.isInteger(e.index)) return false
      if (block?.type === 'tool_use') {
        if (!permittedCall(block)) return false
        started(block)
      } else if (!['text', 'thinking', 'redacted_thinking'].includes(block?.type)) return false
      blocks.set(e.index, block.type)
      if (block.type === 'text' && typeof block.text === 'string' && block.text) write(block.text)
    } else if (e?.type === 'content_block_delta') {
      if (e.delta?.type === 'input_json_delta') return blocks.get(e.index) === 'tool_use'
      if (blocks.get(e.index) === 'text' && e.delta?.type === 'text_delta' && typeof e.delta.text === 'string')
        write(e.delta.text)
    } else if (e?.type === 'content_block_stop') blocks.delete(e.index)
    else if (e?.type === 'message_delta' && e.delta?.stop_reason === 'refusal') return false
    return true
  }
  inspect.busy = () => running.size > 0
  return inspect
}

// Safe mode is left out here only: it also disables the RGOS MCP server.
async function claudeAgentTurn(profile, prompt, signal) {
  const agent = profile.tools
  const web = agent.web ? Object.keys(claudeWebTools) : []
  const allowed = [...web, ...(agent.mcp?.tools.map((name) => claudeMcpPrefix + name) ?? [])]
  let config
  if (agent.mcp) {
    // A private file, so the bridge token never shows in the process list.
    const { command, args, env } = agent.mcp
    config = join(profile.cwd, 'mcp.json')
    await writeFile(config, JSON.stringify({ mcpServers: { rgos: { command, args, env } } }), {
      mode: 0o600,
      flag: 'wx',
    })
  }
  const args = [
    '-p',
    ...modelArgs(profile),
    '--output-format',
    'stream-json',
    '--verbose',
    '--include-partial-messages',
    '--system-prompt-snapshot',
    'off',
    '--restricted',
    '--settings',
    claudeSettings,
    '--tools',
    web.join(','),
    '--strict-mcp-config',
    ...(config ? ['--mcp-config', config] : []),
    ...(allowed.length ? ['--allowedTools', allowed.join(',')] : []),
    '--no-session-persistence',
    '--disable-slash-commands',
    '--no-chrome',
    '--permission-prompts',
    'none',
    '--prompt-suggestions',
    'false',
  ]
  const inspect = claudeAgentInspector(profile.onPartial ?? (() => {}), new Set(allowed), agent.onTool)
  const { events } = await invoke(profile, args, prompt, {
    signal,
    inspect,
    partial: true,
    timeout: agent.timeoutMs,
    idle: agent.idleMs,
    busy: inspect.busy,
    acted: () => agent.acted,
    limit: agentOutputLimit,
  })
  const result = events.at(-1)
  if (result?.type !== 'result') throw failure('failed')
  return result
}

function codexAgentArgs({ web, mcp }) {
  const args = codexArgs
    .slice(0, -1)
    .map((arg) => (web && arg === 'web_search="disabled"' ? 'web_search="live"' : arg))
  if (mcp) {
    // JSON strings are valid TOML basic strings once control characters are
    // refused. The env values reach argv because --ignore-user-config leaves
    // no config file for them. Acceptable only because they are a per-turn
    // socket path and a per-turn random token. Never pass a lasting secret.
    const env = Object.entries(mcp.env).map(([name, value]) => name + '=' + JSON.stringify(value))
    for (const setting of [
      'command=' + JSON.stringify(mcp.command),
      'args=[' + mcp.args.map((arg) => JSON.stringify(arg)).join(',') + ']',
      'env={' + env.join(',') + '}',
      'default_tools_approval_mode="approve"',
      // A teammate asked for help may take as long as a whole turn.
      'tool_timeout_sec=' + turnMs / 1000,
      'startup_timeout_sec=20',
    ])
      args.push('-c', 'mcp_servers.rgos.' + setting)
  }
  return [...args, '-']
}

const mcpLookups = new Set(['list_mcp_resources', 'list_mcp_resource_templates', 'read_mcp_resource'])
function codexAgentInspector({ web, mcp, onTool }) {
  const seen = new Set()
  const running = new Set()
  const inspect = (event) => {
    const item = event.item
    // Its own to-do list is a note to itself, not an action.
    // An error item is a notice, such as a lost connection it is opening again.
    if (!item || ['agent_message', 'reasoning', 'todo_list', 'error'].includes(item.type)) return true
    // It may look for resources, which RGOS has none of, or misspell a tool. The
    // bridge turns that down by itself, and the turn goes on.
    if (item.type === 'mcp_tool_call' && (mcpLookups.has(item.tool) || (item.server === 'rgos' && mcp && !mcp.tools.includes(item.tool)))) return true
    let name
    if (item.type === 'web_search' && web) name = 'web_search'
    else if (item.type === 'mcp_tool_call' && item.server === 'rgos' && mcp?.tools.includes(item.tool))
      name = item.tool
    else return false
    if (typeof item.id !== 'string' || !item.id) return false
    if (['item.started', 'item.completed'].includes(event.type) && !seen.has(item.id)) {
      seen.add(item.id)
      onTool(name)
    }
    if (event.type === 'item.started') running.add(item.id)
    if (event.type === 'item.completed') running.delete(item.id)
    return true
  }
  inspect.busy = () => running.size > 0
  return inspect
}

async function ask(profile, prompt, signal) {
  if (profile.id === 'grok') return invoke(profile, grokArgs(profile.model), prompt, { signal, acp: true })
  if (profile.id === 'claude') {
    const frames = profile.images
    const args = [
      '-p',
      ...modelArgs(profile),
      ...(frames
        ? [
            '--input-format',
            'stream-json',
            '--output-format',
            'stream-json',
            '--verbose',
            '--system-prompt-snapshot',
            'off',
          ]
        : profile.onPartial
          ? [
              '--output-format',
              'stream-json',
              '--verbose',
              '--include-partial-messages',
              '--system-prompt-snapshot',
              'off',
            ]
          : ['--output-format', 'json']),
      ...claudeRestricted,
    ]
    let result
    if (profile.tools) result = await claudeAgentTurn(profile, prompt, signal)
    else if (frames) {
      const input = claudeVisionInput(frames, prompt)
      try {
        const { events } = await invoke(profile, args, input, { signal, inspect: claudeVisionInspector() })
        result = events.at(-1)
        if (result?.type !== 'result') throw failure('failed')
      } finally {
        input.fill(0)
      }
    } else if (profile.onPartial) {
      const { events } = await invoke(profile, args, prompt, {
        signal,
        inspect: claudeReplyInspector(profile.onPartial),
        partial: true,
      })
      result = events.at(-1)
      if (result?.type !== 'result') throw failure('failed')
    } else {
      result = JSON.parse((await invoke(profile, args, prompt, { signal })).out)
    }
    // In agent mode a denied call did not run and the model was told so.
    if (result.stop_reason === 'refusal' || (!profile.tools && result.permission_denials?.length))
      throw failure('denied')
    if (result.is_error) throw failure(classify(result.result))
    if (['max_tokens', 'model_context_window_exceeded'].includes(result.stop_reason)) throw failure('failed')
    if (result.type === 'result' && result.subtype === 'success') return result.result
  }
  if (profile.id === 'gemini') {
    const dir = join(profile.cwd, '.agents', 'agents')
    await mkdir(dir, { recursive: true })
    await writeFile(join(dir, 'rgos-review.md'), geminiAgent)
    const data = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n'
    const { events } = await invoke(
      profile,
      [
        '--no-server',
        '--settings',
        '{"useG1Credits":false}',
        '--agent',
        'rgos-review',
        '--model',
        profile.model,
        '--disable-slash-commands',
        '--input-format',
        'stream-json',
        '--output-format',
        'stream-json',
      ],
      data,
      {
        signal,
        inspect(event, index) {
          if (index === 0) {
            const init = event.init
            return (
              event.event === 'init' &&
              init?.agent === 'rgos-review' &&
              init.model === profile.model &&
              Array.isArray(init.tools) &&
              init.tools.length === 0 &&
              init.permission_mode === 'request-review'
            )
          }
          const step = event.step_update
          return (
            event.event !== 'init' && !step?.tool_info && !step?.subagent_info && step?.step_type !== 'tool'
          )
        },
      },
    )
    const result = events.at(-1)?.result
    if (result?.status === 'SUCCESS') return result.response
    throw failure(classify(diagnosticText(result?.error)))
  }
  if (profile.id === 'chatgpt') {
    const agent = profile.tools
    const base = agent ? codexAgentArgs(agent) : codexArgs
    const args = ['exec', ...modelArgs(profile), ...(profile.imageArgs ?? []), ...base.slice(1)]
    const inspect = agent
      ? codexAgentInspector(agent)
      : profile.imageArgs
        ? visionInspector()
        : (e) => !e.item || ['agent_message', 'reasoning'].includes(e.item.type)
    let afterThreadStart = false
    const { events } = await invoke(profile, args, prompt, {
      signal,
      ...(agent && {
        timeout: agent.timeoutMs,
        idle: agent.idleMs,
        busy: inspect.busy,
        acted: () => agent.acted,
        limit: agentOutputLimit,
      }),
      inspect(event, index) {
        // Codex 0.180 reports our disabled code runner as a startup error item.
        const disabledHost = afterThreadStart && event.type === 'item.completed' &&
          event.item?.type === 'error' && event.item.message ===
          'Code Mode is unavailable because code-mode host is disabled. Code mode will fail closed; enable `features.code_mode_host` and install `codex-code-mode-host`.'
        afterThreadStart = index === 0 && event.type === 'thread.started'
        return disabledHost || inspect(event, index)
      },
    })
    if (events.at(-1)?.type === 'turn.completed')
      return events.findLast((e) => e.type === 'item.completed' && e.item?.type === 'agent_message')?.item
        .text
  }
  throw failure('failed')
}

async function worker(id, prompt, signal, settings, permitted, images, directory, onPartial, quick, tools, modelOptions) {
  const profile = await configuration(id, settings)
  if (profile.reason) throw failure('unavailable')
  profile.cwd = await mkdtemp(join(tmpdir(), 'rgos-turn-'))
  const tracking = images && directory && id === 'chatgpt' ? trackVision(directory) : undefined
  try {
    let account
    try {
      account = await authenticate(profile, signal)
    } catch (err) {
      if (prompt === undefined && err?.unverifiedPlan) throw err
      throw failure(signal?.aborted ? 'failed' : err?.code === 'denied' ? 'denied' : 'unavailable')
    }
    // Some clients create settings as part of startup. Recheck before sending data.
    if ((await privateHome(id, settings.RGOS_AUTH_DIR)) !== profile.home) throw failure('unavailable')
    if (prompt === undefined) return id === 'claude' ? account : undefined
    if (id === 'claude' && !includedClaudeModel(modelOptions?.variant, account.plan)) throw failure('unavailable')
    profile.permitted = permitted
    profile.modelOptions = modelOptions
    // One small move at a time needs a prompt answer more than long thought.
    if (quick && !modelOptions?.effort && id === 'claude') profile.env.CLAUDE_CODE_EFFORT_LEVEL = 'low'
    if (!images && onPartial) profile.onPartial = onPartial
    if (tools) profile.tools = tools
    if (images !== undefined) {
      if (signal?.aborted) throw canceled()
      if (permitted && !permitted(id)) throw failure('unavailable')
      if (id === 'claude') {
        const dir = await privateVisionDirectory(profile.cwd, settings.RGOS_AUTH_DIR)
        Object.assign(profile.env, {
          TMPDIR: dir,
          CLAUDE_CODE_TMPDIR: dir,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_AUTOUPDATER: '1',
        })
        const version = await invoke(profile, ['--version'], '', { signal, probe: true })
        if (!claudePrivateImages(version.out)) throw failure('unavailable')
        if ((await privateHome(id, settings.RGOS_AUTH_DIR)) !== profile.home) throw failure('unavailable')
        profile.images = images
      } else {
        profile.imageArgs = await stageVision(profile.cwd, settings.RGOS_AUTH_DIR, images, signal, tracking)
        if (quick && !modelOptions?.effort) profile.imageArgs.push('-c', 'model_reasoning_effort="low"')
        profile.env.TMPDIR = profile.cwd
      }
    }
    const text = await ask(profile, prompt, signal)
    if (typeof text !== 'string' || !text.trim()) throw failure('failed')
    return text.trim()
  } finally {
    await rm(profile.cwd, { recursive: true, force: true })
    await tracking?.clear()
  }
}

export async function runProvider(
  id,
  prompt,
  { signal, permitted, image, images, directory, onPartial, quick, tools, modelOptions } = {},
  settings = process.env,
) {
  if (typeof prompt !== 'string' || !prompt.trim()) throw failure('failed')
  if (!validVisionRequest([id], image, images)) throw failure('failed')
  const frames = image !== undefined ? [image] : images
  // Grok and Gemini have no agent mode: they never see the option.
  let agent
  if (tools !== undefined && (id === 'claude' || id === 'chatgpt')) {
    if (frames) throw failure('failed')
    agent = agentTools(tools, id)
  }
  const send = (batch) =>
    worker(id, prompt, signal, settings, permitted, batch, directory, onPartial, quick, agent, modelOptions)
  try {
    return await (frames ? withFrames(frames, signal, send) : send())
  } catch (err) {
    const error = failure(Object.hasOwn(messages, err?.code) ? err.code : 'failed')
    throw Object.assign(error, agent?.acted && { acted: true })
  }
}

// Cache status probes briefly for polling clients. Every real turn re-checks.
const checks = new Map()
// A deliberate account recheck invalidates only the selected client. The
// following state refresh still uses the normal, sign-in-only probe.
export function clearSignInCheck(id) {
  checks.delete(id)
}
// Used only after the owner confirms that the selected subscription is eligible.
// Verify the proposed configuration without enabling it for other workers yet.
export function probeSignIn(id, settings, signal) {
  return worker(id, undefined, signal, settings)
}
export async function verifySignIn(id, settings, signal) {
  await probeSignIn(id, settings, signal)
  clearSignInCheck(id)
}

export async function availability(settingsFor = () => process.env) {
  return Object.fromEntries(
    await Promise.all(
      PROVIDERS.map(async (id) => {
        const settings = settingsFor(id)
        const profile = await configuration(id, settings)
        if (profile.reason) return [id, { ready: false, reason: profile.reason }]
        const key = JSON.stringify(profile)
        const last = checks.get(id)
        if (last?.key !== key || Date.now() >= last.until) {
          checks.set(id, {
            key,
            until: Date.now() + 30000,
            promise: probeSignIn(id, settings).then(
              () => ({ ready: true, reason: 'Signed in' }),
              () => ({ ready: false, reason: 'Verify subscription sign-in' }),
            ),
          })
        }
        return [id, await checks.get(id).promise]
      }),
    ),
  )
}
