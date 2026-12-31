import { useState, useEffect, useRef } from 'react'
import { LockKeyhole, Trash2 } from 'lucide-react'
import { Panel } from './panels'
import { request, failure } from './client'
import './memory-import.css'

type Entry = { id: string; label: string; server: string }

// Run before the browser mutates the textarea or the draft book sees input.
export function vaultPaste(paste: string, prefix: string) {
  const raw = paste.trim()
  if (!raw) return
  const named =
    /^(?:[\w.-]+[ _-])?(?:password|passwd|passcode|token|secret|api[ _-]?key|access[ _-]?token|client[ _-]?secret|authorization)\s*(?::|=|\bis\b)\s*(?:Bearer\s+)?(.+)$/i.exec(
      raw,
    )
  if (named) return named[1]
  if (
    /(?:^|[^a-zA-Z0-9_-])[a-zA-Z0-9_-]{64}(?:$|[^a-zA-Z0-9_-])/.test(raw) ||
    /^(?:sk[-_]|gh[pousr]_|github_pat_|xox[baprs]-|AIza|AKIA|rgwh_)[\w.-]{10,}$/.test(raw) ||
    /(?:password|passcode|secret|token|api[ _-]?key|\/vault)\s*[:=]?\s*$/i.test(prefix)
  )
    return raw.length === 64 ? raw : paste
  if (
    /\b(?:password|token|secret|api[ _-]?key)\s*[:=]\s*\S+|\b(?:sk-|ghp_|github_pat_|Bearer\s+)\S{12,}|-----BEGIN [^-]*PRIVATE KEY-----/i.test(
      raw,
    )
  )
    return paste
}

export function SharedVault({
  csrf,
  initial,
  close,
  enabled,
}: {
  csrf: string
  initial: string
  close: () => void
  enabled: boolean
}) {
  const generation = useRef(0)
  const [entries, list] = useState<Entry[]>([])
  const [label, name] = useState('')
  const [hetzner, connect] = useState(false)
  const [server, select] = useState('')
  const [busy, lock] = useState(false)
  const [notice, notify] = useState('')
  const [problem, warn] = useState('')
  const [removing, remove] = useState('')
  const secret = useRef<HTMLInputElement>(null)
  const multiline = /[\r\n]/.test(initial)
  useEffect(() => {
    if (!enabled) return
    const current = ++generation.current
    const ctrl = new AbortController()
    request<Entry[]>('/api/vault', { action: 'list' }, csrf, ctrl.signal)
      .then((rows) => {
        if (!ctrl.signal.aborted && current === generation.current) list(rows)
      })
      .catch(() => {
        if (!ctrl.signal.aborted && current === generation.current) warn('Could not open the vault.')
      })
    return () => ctrl.abort()
  }, [csrf, enabled])
  async function change(id?: string) {
    if (busy) return
    generation.current++
    lock(true)
    warn('')
    notify('')
    try {
      const rows = await request<Entry[]>(
        '/api/vault',
        id
          ? { action: 'remove', id }
          : {
              action: 'save',
              label: label.trim(),
              value: secret.current?.value,
              server: hetzner ? server.trim() : '',
            },
        csrf,
      )
      list(rows)
      remove('')
      if (!id) {
        if (secret.current) {
          secret.current.value = ''
          secret.current.defaultValue = ''
        }
        name('')
        select('')
        connect(false)
      }
      notify(
        id
          ? 'Removed from this vault. The provider credential is unchanged.'
          : 'Saved for all agents. No chat message was created.',
      )
    } catch (error) {
      warn(failure(error))
    } finally {
      lock(false)
    }
  }
  return (
    <Panel
      title="Shared vault"
      description="All current and future agents can see entry names and use connected actions. Secret values stay out of chat."
      close={close}
      locked={busy}
    >
      <div className="mi-panel">
        {!enabled ? (
          <p role="alert">
            Vault unavailable. Your paste was kept out of chat. Unlock the Mac Keychain and restart RGOS, or
            configure the worker’s vault key.
          </p>
        ) : (
          <>
            {notice && <p role="status">{notice}</p>}
            {problem && <p role="alert">{problem}</p>}
            {entries.length > 0 && (
              <section>
                <h3>Saved on this installation</h3>
                {entries.map((item) => (
                  <div className="mi-actions" key={item.id}>
                    <span style={{ flex: 1 }}>
                      {item.label} · {item.server ? 'Hetzner status' : 'Stored only'}
                    </span>
                    {removing === item.id ? (
                      <>
                        <button className="pill" disabled={busy} onClick={() => remove('')}>
                          Cancel
                        </button>
                        <button className="pill" disabled={busy} onClick={() => void change(item.id)}>
                          Confirm removal
                        </button>
                      </>
                    ) : (
                      <button
                        className="pill"
                        aria-label={'Remove ' + item.label}
                        disabled={busy}
                        onClick={() => remove(item.id)}
                      >
                        <Trash2 size={15} />
                      </button>
                    )}
                  </div>
                ))}
              </section>
            )}
            <label>
              Entry name
              <input
                className="rp-input"
                value={label}
                onChange={(e) => name(e.target.value)}
                autoComplete="off"
                placeholder="Service or account nickname"
                maxLength={40}
              />
            </label>
            {multiline && (
              <p role="alert">
                Paste just the single-line secret in the field below. The original text was kept out of chat.
              </p>
            )}
            <label>
              API key or password
              <input
                className="rp-input"
                autoComplete="new-password"
                spellCheck={false}
                type="password"
                ref={secret}
                defaultValue={multiline ? '' : initial}
              />
            </label>
            <label className="mi-actions">
              <input type="checkbox" checked={hetzner} onChange={(e) => connect(e.target.checked)} />
              Connect Hetzner server status
            </label>
            {hetzner ? (
              <>
                <label>
                  Hetzner server ID
                  <input
                    inputMode="numeric"
                    className="rp-input"
                    value={server}
                    onChange={(e) => select(e.target.value)}
                    placeholder="Numeric ID from the server overview"
                  />
                </label>
                <p className="rp-detail">
                  Use a Read token. Saving verifies it with Hetzner. Agents can check this server’s power
                  state.
                </p>
              </>
            ) : (
              <p className="rp-detail">
                Only the name is visible to agents. This value is stored without a connected action.
              </p>
            )}
            <p className="rp-detail">
              Keep a recovery copy in your password manager. Chat backups exclude vault entries.
            </p>
            <button
              className="pill primary"
              disabled={busy || !label.trim() || (hetzner && !server.trim())}
              onClick={() => void change()}
            >
              <LockKeyhole size={16} />
              {busy ? 'Working…' : 'Save to vault'}
            </button>
          </>
        )}
      </div>
    </Panel>
  )
}
