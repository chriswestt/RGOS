import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { codexDisabledFeatures, codexLoginConfig } from './providers.mjs'

// Only Codex handles the callback, token exchange and private credential store.
// The URL is transient, confined to the trusted Mac opener. Never put client
// output, OAuth parameters or an opener failure in an error sent to the UI.
const failed = 'ChatGPT sign-in could not finish. Check your browser and try again.'
const canceled = 'ChatGPT sign-in was cancelled.'
const expired = 'ChatGPT sign-in timed out. Start sign-in again.'
const issue = (message) => Object.assign(Error(message), { expose: true })

function authorize(result) {
  const raw = result?.authUrl
  if (
    result?.type !== 'chatgpt' ||
    typeof result.loginId !== 'string' ||
    !/^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(result.loginId) ||
    typeof raw !== 'string' ||
    raw.length > 8192 ||
    !raw.startsWith('https://auth.openai.com/oauth/authorize?') ||
    /[^\x21-\x7e]|[#\\]/.test(raw)
  )
    return false
  const params = new URL(raw).searchParams
  return (
    new Set(params.keys()).size === params.size &&
    params.get('response_type') === 'code' &&
    !!params.get('client_id') &&
    /^http:\/\/localhost:145[57]\/auth\/callback$/.test(params.get('redirect_uri') ?? '') &&
    params.get('code_challenge_method') === 'S256' &&
    /^[\w-]{43}$/.test(params.get('code_challenge') ?? '') &&
    /^[\w-]{20,256}$/.test(params.get('state') ?? '')
  )
}

// https://developers.openai.com/codex/app-server#authentication
// Start a fresh, stdio-only server for this one login. No turn, model, tool,
// API key or account/read request is needed. The caller still verifies sign-in
// independently before enabling the subscription.
export async function loginChatGPT(profile, { signal, open, waiting }) {
  if (signal?.aborted) throw issue(canceled)
  const { id, bin, env, home } = profile
  if (
    id !== 'chatgpt' ||
    !isAbsolute(bin) ||
    !isAbsolute(home) ||
    env.HOME !== home ||
    env.CODEX_HOME !== join(home, '.codex')
  )
    throw issue(failed)
  const args = [
    'app-server',
    '--stdio',
    ...codexLoginConfig,
    '-c',
    'web_search="disabled"',
    ...codexDisabledFeatures.flatMap((feature) => ['--disable', feature]),
  ]
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawn(bin, args, {
        env: { HOME: home, CODEX_HOME: env.CODEX_HOME, PATH: env.PATH, LANG: 'en_US.UTF-8', NO_COLOR: '1' },
        cwd: home,
        shell: false,
        detached: true,
        stdio: ['pipe', 'pipe', 'ignore'],
      })
    } catch {
      return reject(issue(failed))
    }
    let step = 'init'
    let loginId
    let completed = false
    let buffer = ''
    let bytes = 0
    let timer = setTimeout(() => finish(expired), 20_000)
    const abort = () => finish(canceled)
    const fail = () => finish(failed)
    function finish(message) {
      if (step === 'done') return
      step = 'done'
      clearTimeout(timer)
      signal?.removeEventListener('abort', abort)
      // Closing this isolated process also drops its localhost callback,
      // including if the client stopped responding during initialization.
      if (child.pid && child.exitCode === null && child.signalCode === null) {
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
      if (message) reject(issue(message))
      else resolve()
    }
    function send(message) {
      child.stdin.write(JSON.stringify(message) + '\n')
    }
    async function launch(url) {
      try {
        await open(url)
        if (step !== 'opening') return
        step = 'waiting'
        clearTimeout(timer)
        timer = setTimeout(() => finish(expired), 5 * 60_000)
        waiting()
        if (completed) finish()
      } catch {
        fail()
      }
    }
    function receive(message) {
      if (message.id !== undefined) {
        if (message.error || message.method) return fail()
        if (message.id === 1 && step === 'init') {
          // Codex canonicalizes /var to /private/var on macOS.
          const reported = message.result?.codexHome
          if (reported !== env.CODEX_HOME && reported !== realpathSync.native(env.CODEX_HOME)) return fail()
          step = 'start'
          send({ method: 'initialized' })
          send({ method: 'account/login/start', id: 2, params: { type: 'chatgpt' } })
        } else if (message.id === 2 && step === 'start' && authorize(message.result)) {
          loginId = message.result.loginId
          step = 'opening'
          void launch(message.result.authUrl)
        } else fail()
      } else if (
        message.method === 'account/login/completed' &&
        loginId &&
        message.params?.loginId === loginId
      ) {
        if (message.params.success !== true || message.params.error) return fail()
        completed = true
        if (step === 'waiting') finish()
      }
    }
    child.once('error', fail)
    child.once('close', fail)
    child.stdin.on('error', fail)
    child.stdout.on('error', fail)
    child.stdout.setEncoding('utf8')
    child.stdout.on('data', (chunk) => {
      if (step === 'done') return
      bytes += Buffer.byteLength(chunk)
      if (bytes > 256 * 1024) return fail()
      buffer += chunk
      try {
        let newline
        while (step !== 'done' && (newline = buffer.indexOf('\n')) >= 0) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)
          if (line.trim()) receive(JSON.parse(line))
        }
      } catch {
        fail()
      }
    })
    signal?.addEventListener('abort', abort, { once: true })
    send({
      method: 'initialize',
      id: 1,
      params: { clientInfo: { name: 'rgos', title: 'RGOS', version: '1.0' } },
    })
  })
}
