import { createPlanUsage } from './plan-usage.mjs'
import { createModelCatalog, validModelOptions } from './model-catalog.mjs'
import { loginClaude } from './claude-login.mjs'
import { loginChatGPT } from './chatgpt-login.mjs'
import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  PROVIDERS,
  availability,
  binaries,
  clearSignInCheck,
  codexLoginConfig,
  loginProfile,
  providerExecutable,
  runProvider,
  runWithFallback,
  validModelId,
  verifySignIn,
} from './providers.mjs'

const clients = {
  claude: {
    args: ['auth', 'login', '--claudeai'],
    url: 'https://code.claude.com/docs/en/setup',
  },
  gemini: {
    args: ['--no-server', 'login'],
    url: 'https://antigravity.google/docs/install/?tab=cli',
  },
  grok: {
    args: ['login', '--device-auth'],
    url: 'https://docs.grok.com/build/overview',
  },
  chatgpt: {
    args: ['login', ...codexLoginConfig],
    url: 'https://developers.openai.com/codex/cli/',
  },
}
const issue = (message) => Object.assign(Error(message), { expose: true })
const prefix = (id) => 'RGOS_' + id.toUpperCase()
const needsModel = (id) => id === 'gemini' || id === 'grok'

function privateDirectory(path, create = false) {
  if (create) {
    try {
      mkdirSync(path, { mode: 0o700 })
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
    }
  }
  const info = lstatSync(path)
  if (!info.isDirectory() || info.uid !== process.getuid() || info.mode & 0o077)
    throw issue('RGOS needs a private data directory and profiles owned by this user with mode 700.')
}

function readSelections(directory, path) {
  const saved = {}
  try {
    privateDirectory(directory)
    const file = lstatSync(path)
    if (!file.isFile() || file.uid !== process.getuid() || file.mode & 0o077 || file.size > 4096) return {}
    const data = JSON.parse(readFileSync(path, 'utf8'))
    for (const id of PROVIDERS) {
      const entry = data?.[id]
      if (entry?.enabled === true && validModelId(id, entry.model))
        saved[id] = { enabled: true, model: needsModel(id) ? entry.model : '' }
      else if (entry?.enabled === false && Object.hasOwn(browserClients, id)) saved[id] = { enabled: false }
    }
  } catch {
    return {}
  } // Missing, damaged or unsafe settings never enable an account.
  return saved
}

function saveSelections(directory, path, next) {
  privateDirectory(directory)
  const tmp = join(directory, '.subscriptions-' + randomUUID())
  try {
    writeFileSync(tmp, JSON.stringify(next), {
      flag: 'wx',
      mode: 0o600,
      flush: true,
    })
    renameSync(tmp, path)
  } catch {
    try {
      unlinkSync(tmp)
    } catch {}
    throw issue('RGOS could not save your settings. Check disk space and permissions.')
  }
}

// Terminal expects one shell line. Values are derived exclusively from fixed CLI
// arguments and host paths. No request text, model, token or shell startup file
// is interpolated into AppleScript. The manual alternative uses the same line.
function quote(value) {
  if (/[\x00-\x1f\x7f]/.test(value)) throw issue('Choose a plain path for the app and client.')
  return "'" + value.replaceAll("'", "'\\''") + "'"
}
function signInCommand({ id, bin, env, home }, method) {
  const loginArgs =
    id === 'chatgpt' && method === 'device'
      ? ['login', '--device-auth', ...codexLoginConfig]
      : clients[id].args
  const args = [...Object.entries(env).map(([k, v]) => k + '=' + v), 'TERM=xterm-256color', bin, ...loginArgs]
  return '(umask 077 && cd ' + quote(home) + ' && /usr/bin/env -i ' + args.map(quote).join(' ') + ')'
}

const terminalScript = `on run argv
  set loginCommand to item 1 of argv
  tell application id "com.apple.Terminal"
    do script loginCommand
    activate
  end tell
end run`
async function launchTerminal(command) {
  await promisify(execFile)('/usr/bin/osascript', ['-e', terminalScript, command], {
    shell: false,
    timeout: 15000,
    env: { PATH: '/usr/bin:/bin' },
  })
}

// The callback and credentials belong to the official client. Only the
// private host can request this flow. No URL, code or access token goes
// through RGOS HTTP, a webview or a shell.
async function openBrowser(raw) {
  const url = new URL(raw)
  if (
    url.origin !== 'https://auth.openai.com' ||
    url.pathname !== '/oauth/authorize' ||
    url.username ||
    url.password ||
    url.hash
  )
    throw issue('Codex did not provide a valid OpenAI sign-in page.')
  try {
    await promisify(execFile)('/usr/bin/open', [url.href], {
      timeout: 10000,
      shell: false,
      env: { PATH: '/usr/bin:/bin' },
    })
  } catch {
    throw issue('Could not open the default browser on this Mac. Check your default browser and try again.')
  }
}

const browserClients = { claude: loginClaude, chatgpt: loginChatGPT }
const planError =
  'Claude Code signed in but could not verify Pro, Max or Ultra access. Check the account and plan in Claude Code.'
const busyPhase = (state) => state && ['checking', 'browser', 'verifying'].includes(state.phase)

export function createSubscriptions({
  directory,
  remote = false,
  host = process.env,
  platform = process.platform,
  launch = launchTerminal,
  signInClients = browserClients,
  open = openBrowser,
  onAccountChange = () => {},
  onModelsChange = () => {},
}) {
  directory = resolve(directory)
  const file = join(directory, 'subscriptions.json')
  const root = join(directory, 'profiles')
  const canLaunch = platform === 'darwin' && !remote
  let saved = readSelections(directory, file)
  let changing = false
  let flow
  let closed = false
  function stop() {
    if (!busyPhase(flow)) return
    flow.phase = 'cancelled'
    clearTimeout(flow.timer)
    flow.controller.abort()
  }
  function progress() {
    if (!flow) return
    const { ticket, provider, phase, error } = flow
    return { ticket, provider, phase, error }
  }

  // Host-managed selections always win. Local settings are private to this
  // application instance, never exported into process.env or a second worker.
  function managed(id) {
    const key = prefix(id)
    return Object.hasOwn(host, key + '_SUBSCRIPTION_VERIFIED') || Object.hasOwn(host, key + '_MODEL')
  }
  function settingsFor(id, selection = saved[id]) {
    if (managed(id)) return host
    const key = prefix(id)
    return {
      RGOS_AUTH_DIR: root,
      [key + '_BIN']: host[key + '_BIN'],
      [key + '_SUBSCRIPTION_VERIFIED']: selection?.enabled === true ? '1' : '0',
      [key + '_MODEL']: selection?.model,
    }
  }

  const plans = createPlanUsage({ settingsFor })
  const catalog = createModelCatalog(settingsFor, onModelsChange)

  async function readiness({ models = false, waitFor } = {}) {
    const providers = await availability(settingsFor)
    if (!models) return providers
    await Promise.all(PROVIDERS.map(async (id) => {
      if (!providers[id].ready) return catalog.clear(id)
      const variants = await catalog.read(id, waitFor === id)
      if (variants.length) providers[id] = { ...providers[id], models: variants }
    }))
    return providers
  }

  async function status() {
    return {
      canLaunch,
      ...(flow && { signIn: progress() }),
      providers: await Promise.all(
        PROVIDERS.map(async (id) => {
          const key = prefix(id),
            settings = settingsFor(id)
          const model = settings[key + '_MODEL']
          return {
            id,
            client: binaries[id],
            installed: Boolean(await providerExecutable(id, settings)),
            managed: managed(id),
            enabled: settings[key + '_SUBSCRIPTION_VERIFIED'] === '1',
            needsModel: needsModel(id),
            model: needsModel(id) && validModelId(id, model) ? model : '',
            installUrl: clients[id].url,
          }
        }),
      ),
    }
  }

  function persist(id, selection) {
    const changed =
      (saved[id]?.enabled ?? false) !== (selection?.enabled ?? false) || saved[id]?.model !== selection?.model
    const next = { ...saved }
    if (selection) next[id] = selection
    // The official client retains its old login after disconnect. Keep a
    // disabled marker until a replacement is verified, even across restarts.
    else if (saved[id] && Object.hasOwn(browserClients, id)) next[id] = { enabled: false }
    else delete next[id]
    saveSelections(directory, file, next)
    saved = next
    plans.clear(id)
    catalog.clear(id)
    if (changed) onAccountChange(id)
  }

  async function browserSignIn(id, profile, fresh) {
    const ticket = randomUUID()
    const controller = new AbortController()
    const signal = controller.signal
    const current = { ticket, provider: id, phase: 'checking', controller }
    flow = current
    const active = () => !closed && flow === current && !signal.aborted
    const title = id === 'chatgpt' ? 'ChatGPT' : 'Claude Code'
    current.timer = setTimeout(
      () => {
        if (!active()) return
        current.phase = 'failed'
        current.error = title + ' sign-in timed out. Return to RGOS and try again.'
        controller.abort()
      },
      5 * 60 * 1000,
    )
    current.timer.unref?.()
    const selection = { enabled: true, model: '' }
    const verify = () => verifySignIn(id, settingsFor(id, selection), signal)
    try {
      // After disconnecting or a failed plan check the owner can ask for
      // fresh browser auth. Never log out or change another client profile.
      let needsLogin = fresh
      if (!fresh) {
        try {
          await verify()
        } catch (error) {
          if (error?.unverifiedPlan) throw issue(planError)
          needsLogin = true
        }
      }
      if (!active()) return
      if (needsLogin) {
        await signInClients[id](
          { ...profile, cwd: profile.home },
          {
            signal,
            open: async (url) => {
              if (!active() || id !== 'chatgpt') throw issue('Sign-in stopped.')
              await open(url)
            },
            waiting: () => {
              if (active()) current.phase = 'browser'
            },
          },
        )
        if (!active()) return
        current.phase = 'verifying'
        try {
          await verify()
        } catch (error) {
          if (error?.unverifiedPlan) throw issue(planError)
          throw issue(
            title +
              ' did not confirm a subscription sign-in in this RGOS profile. Finish the browser prompt with your subscription account and try again.',
          )
        }
      }
      if (!active()) return
      persist(id, selection)
      current.phase = 'connected'
    } catch (error) {
      if (!active()) return
      current.phase = 'failed'
      current.error =
        error?.expose === true
          ? error.message
          : title + ' did not finish signing in. Check your browser and try again.'
    } finally {
      clearTimeout(current.timer)
    }
  }

  async function change(request) {
    const { provider: id, action, confirmed, model, method = 'device' } = request ?? {}
    if (
      !PROVIDERS.includes(id) ||
      !['prepare', 'login', 'enable', 'disable', 'check', 'connect', 'cancelSignIn'].includes(action) ||
      (action === 'check' && Object.keys(request).length !== 2) ||
      (action === 'connect' &&
        (Object.keys(request).length !== (request.fresh ? 4 : 3) || confirmed !== true)) ||
      (Object.hasOwn(request, 'fresh') && (action !== 'connect' || request.fresh !== true)) ||
      (action === 'cancelSignIn' &&
        (Object.keys(request).length !== 3 || typeof request.ticket !== 'string')) ||
      (action !== 'cancelSignIn' && Object.hasOwn(request, 'ticket')) ||
      Object.keys(request).some(
        (k) => !['provider', 'action', 'confirmed', 'model', 'method', 'ticket', 'fresh'].includes(k),
      ) ||
      (Object.hasOwn(request, 'method') &&
        (id !== 'chatgpt' ||
          !['prepare', 'login'].includes(action) ||
          !['device', 'browser'].includes(method)))
    )
      throw issue('Choose a provider and a supported connection action.')
    if (managed(id))
      throw issue('This provider is managed by the host. Change its environment settings there.')
    if (closed) throw issue('The RGOS host is restarting.')
    if (action === 'cancelSignIn') {
      if (!canLaunch || flow?.provider !== id || flow.ticket !== request.ticket || !busyPhase(flow))
        throw issue('That sign-in has already ended. Reopen the connection to check its status.')
      stop()
      return { message: 'Sign-in cancelled. You can close the browser tab.' }
    }
    if (action === 'connect') {
      if (!canLaunch || !['chatgpt', 'claude'].includes(id))
        throw issue('Start sign-in on the Mac running RGOS.')
      if (saved[id]?.enabled)
        throw issue('This subscription is already enabled. Check the connection before signing in again.')
      if (busyPhase(flow) && flow.provider === id) return {}
    }
    if (busyPhase(flow) && action !== 'check' && (flow.provider === id || action === 'connect'))
      throw issue('Finish or cancel the current browser sign-in first.')
    if (action === 'login' && launch === launchTerminal && ['chatgpt', 'claude'].includes(id))
      throw issue('Update the RGOS window to use browser sign-in.')
    if (action === 'check') {
      plans.clear(id)
      catalog.clear(id)
      clearSignInCheck(id)
      return {}
    }
    if (action === 'disable') {
      if (flow?.provider === id) flow = undefined
      persist(id, null)
      return {
        message: 'Disabled for future tasks. The native sign-in stays on the host.',
      }
    }
    if (action === 'login' && !canLaunch) throw issue('Open the manual sign-in command on the RGOS host.')
    if (action === 'enable') {
      if (confirmed !== true) throw issue('Confirm plan access and disable paid overages before connecting.')
      if (!validModelId(id, model) || (!needsModel(id) && model !== undefined && model !== ''))
        throw issue('Choose a specific model ID included in this subscription.')
    }
    if (!(await providerExecutable(id, settingsFor(id))))
      throw issue('Install the official client on the RGOS host first.')
    privateDirectory(directory)
    privateDirectory(root, true)
    privateDirectory(join(root, id), true)
    const profile = await loginProfile(id, settingsFor(id))
    if (profile.reason) throw issue('RGOS needs a clean, private sign-in profile. Check PROVIDERS.md.')
    // Codex resolves an explicit CODEX_HOME before it can run even "login".
    // Reuse the exact path passed to the CLI after validating the parent.
    if (profile.env.CODEX_HOME) privateDirectory(profile.env.CODEX_HOME, true)
    if (action === 'connect') {
      if (closed) throw issue('The RGOS host is restarting.')
      void browserSignIn(id, profile, request.fresh === true || saved[id]?.enabled === false)
      return {}
    }
    if (action === 'enable') {
      const next = { enabled: true, model: needsModel(id) ? model : '' }
      try {
        await verifySignIn(id, settingsFor(id, next))
      } catch (error) {
        if (id === 'claude' && error?.unverifiedPlan)
          throw issue(
            'Claude signed in, but Claude Code could not confirm a Pro, Max or Ultra plan. Check your plan before retrying.',
          )
        throw issue('Sign-in could not be verified. Finish signing in with your subscription and try again.')
      }
      persist(id, next)
      return {
        message: 'Sign-in verified. This provider is enabled for future tasks.',
      }
    }
    if (saved[id]?.enabled) throw issue('Disable this connection before signing in with another account.')
    const command = signInCommand(profile, method)
    if (action === 'prepare')
      return {
        message: 'Run this command in a terminal on the RGOS host.',
        command,
      }
    try {
      await launch(command)
    } catch {
      throw issue('Terminal could not open. Use the manual sign-in command instead.')
    }
    return {
      message:
        id === 'chatgpt' && method === 'device'
          ? 'Enter the code from Terminal on the OpenAI page, then verify this connection.'
          : 'Finish signing in through Terminal, then verify this connection.',
    }
  }

  async function action(request) {
    if (changing) throw issue('Another connection is being updated. Try again shortly.')
    changing = true
    try {
      const result = await change(request)
      return { ...(await status()), ...result }
    } catch (error) {
      if (error?.expose === true) throw error
      throw issue(
        'Could not prepare this connection. Check the private data directory and client installation.',
      )
    } finally {
      changing = false
    }
  }
  return {
    status,
    action,
    usage: plans.usage,
    identity: plans.identity,
    close() {
      plans.close()
      catalog.close()
      closed = true
      stop()
    },
    availability: readiness,
    runWithFallback: (order, prompt, options) =>
      runWithFallback(order, prompt, {
        ...options,
        run: async (id, text, opts) => {
          // A fallback, assistant or later step gets its own provider defaults.
          const choice = id === options?.modelProvider ? options.modelOptions : undefined
          if (choice && !validModelOptions(await catalog.read(id, true), choice))
            throw Object.assign(Error(), { code: 'unavailable' })
          return runProvider(id, text, { ...opts, directory, modelOptions: choice }, settingsFor(id))
        },
      }),
  }
}
