import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { isAbsolute, join } from 'node:path'

const issue = (message) => Object.assign(Error(message), { expose: true })
const canceled = () => issue('Claude Code sign-in was cancelled.')
const failed = () => issue('Claude Code did not finish signing in. Check your browser and try again.')
const unavailable = () => issue('Could not start Claude Code. Check the installation and try again.')

// Only the unmodified CLI opens the browser and handles the redirect. No
// login links, pasted codes, account data or CLI messages leave this worker.
// The caller still needs an independent subscription check before enabling.
export async function loginClaude(profile, { signal, waiting }) {
  if (signal?.aborted) throw canceled()
  const { id, bin, env, home } = profile || {}
  if (
    id !== 'claude' ||
    typeof bin !== 'string' ||
    !isAbsolute(bin) ||
    typeof home !== 'string' ||
    !isAbsolute(home) ||
    env?.CLAUDE_CONFIG_DIR !== join(home, '.claude')
  )
    throw unavailable()
  const cwd = await mkdtemp(join(tmpdir(), 'rgos-claude-login-')).catch(() => {
    throw unavailable()
  })
  try {
    if (signal?.aborted) throw canceled()
    // loginProfile supplies the same isolated environment used by auth status.
    const args = ['--safe-mode', '--restricted', '--strict-mcp-config', 'auth', 'login', '--claudeai']
    let child
    try {
      child = spawn(bin, args, {
        cwd,
        env: { ...env, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1', DISABLE_AUTOUPDATER: '1' },
        shell: false,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      })
    } catch {
      throw unavailable()
    }
    await new Promise((resolve, reject) => {
      let failure
      const stop = () => {
        if (!child.pid || child.exitCode !== null || child.signalCode !== null) return
        try {
          process.kill(-child.pid, 'SIGKILL')
        } catch {
          child.kill('SIGKILL')
        }
      }
      const cancel = (reason) => {
        if (failure) return
        failure = reason
        stop()
        // A browser helper can inherit a pipe. It must never keep sign-in
        // pending after the client exits or cancellation is requested.
        child.stdout.destroy()
        child.stderr.destroy()
      }
      const abort = () => cancel(canceled())
      const timeout = setTimeout(
        () => cancel(issue('Claude Code sign-in timed out. Check your browser and try again.')),
        180_000,
      )
      process.once('exit', stop)
      signal?.addEventListener('abort', abort, { once: true })
      child.once('spawn', () => {
        if (!failure) {
          try {
            waiting()
          } catch {
            cancel(failed())
          }
        }
      })
      // Claude Code always prints a conditional "If the browser didn't open"
      // hint. Only explicit launch failures warrant interrupting the flow.
      const inspect = (chunk) => {
        if (
          /(?:failed|unable) to (?:open|launch) (?:the |a )?browser|could not open (?:the |a )?browser/i.test(
            chunk.toString('utf8', 0, 1024),
          )
        )
          cancel(issue('Claude Code could not open the browser. Check your default browser and try again.'))
      }
      for (const stream of [child.stdout, child.stderr]) {
        stream.on('data', inspect)
        stream.once('error', () => cancel(failed()))
      }
      child.once('error', () => cancel(unavailable()))
      child.once('close', (code) => {
        clearTimeout(timeout)
        process.off('exit', stop)
        signal?.removeEventListener('abort', abort)
        if (failure || code !== 0) reject(failure || failed())
        else resolve()
      })
    })
  } finally {
    await rm(cwd, { recursive: true, force: true }).catch(() => {})
  }
}
