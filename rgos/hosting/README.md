# Private RGOS hosting on Linux

Use one dedicated host if you need your personal RGOS setup to keep working while your Mac is off. Your devices reach the same private HTTPS endpoint. Bots, group chats, approvals, tasks and history live on that worker. A separate installation has its own data and logins. Starting a new worker does not move or synchronize your existing setup.

A trusted server administrator can access the worker's data. Keep your owner key private. If you already run RGOS on a Mac, you can use its [private host options](../mac/README.md#keep-a-private-worker-available) and [pair your phone](../PHONE.md) instead.

For optional incoming events, [set up the signed Composio receiver](../WEBHOOKS.md#receive-events-through-composio) separately. Keep the app private.

## Exercise the worker locally

From the built checkout’s `rgos` folder, run `npm run check:load`. The check creates three disposable installations and four browser sessions per installation. It simulates 96 chat replies, reconnects all 12 event streams, signs out nine sessions and verifies the remaining sessions, independent histories and SQLite integrity. It cleans up temporary data when it finishes. It accepts no remote target, credentials or load parameters.

The printed percentiles describe the HTTP requests in this run. The exercise uses loopback HTTP, local storage and simulated model calls. It cannot measure your private network, TLS gateway, provider latency, hardware limits or production capacity. Rehearse the actual host with test data before relying on it.

### Rehearse an encrypted restore

Run `npm run check:recovery` inside `rgos`. The test creates a temporary profile with eight bots, 1,920 artificial notes and 100 generated attachments. It checks the files byte for byte and verifies which notes a second simulated provider receives after restoring. It checks exclusions and duplicate detection as well. Allow at least 2 GiB free on the temporary volume.

The test never opens your profile or signs in. Verify [your own backup](../BACKUPS.md) separately.

## Owner access

Use one installation per owner. [Review signed-in devices](../PHONE.md#signed-in-devices) before granting access from another browser. The worker caps owner logins at 32 and live update streams at 32 per login. At the login limit, sign out an older device first. After ten failed owner key checks in a one-minute window, additional attempts wait until that window ends. This cooldown applies to the entire private installation. Existing signed-in devices stay connected.

The server stores sessions in memory. The device list uses separate identifiers and coarse browser labels. Restarting the worker ends all sessions. The design follows the [OWASP session management guidance](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html) on server-side termination and [login throttling guidance](https://cheatsheetseries.owasp.org/cheatsheets/Authentication_Cheat_Sheet.html). Keep the private network and TLS restrictions in place.

## Prepare a new host

1. Use a dedicated Linux VM with systemd, Bash, Node.js 24 or newer at `/usr/bin/node` and Caddy 2 at `/usr/bin/caddy` with its own `caddy` user and group. Keep the host patched and its backups encrypted.
2. Provide a private route from your devices, a private DNS name and a certificate trusted by those devices. Restrict HTTPS on the private interface to your devices. Keep public IPv4 and IPv6 access to the app and all upstream ports closed. Retain a secure administrator recovery path.
3. Use the [build steps](../README.md) with locked dependencies. Keep `rgos/server/`, `rgos/dist/`, Linux production `rgos/node_modules/`, `rgos/hosting/` and sibling `web/rgos/` together under `/opt/rgos/releases/RELEASE/`. Point `/opt/rgos/current` at `/opt/rgos/releases/RELEASE/rgos`. Keep code root-owned and read-only for the service account. Keep credentials, profiles and databases outside releases.
4. Follow the [offline preparation guide](prepare.md) with your single private hostname and bind address. The example names below correspond to [plan.example.json](plan.example.json). Use a root shell on a fresh host.

```sh
cd /opt/rgos/current
umask 077
node hosting/prepare.mjs --config /root/plan.json --output /root/rgos-private
bash hosting/install.sh /root/rgos-private owner
```

The default check is read-only. Inspect the generated `sites.caddy`, port, private interface address and protected owner key before installing anything. Do not reuse a setup directory from a different worker.

## Optional features

Use a private editor to add settings to `workers/owner.env` inside the generated directory. Keep mode 0600. Use single-quoted text or unquoted numbers, one assignment per line. Recheck with the dry run above.

- For [private memory](engine.md), give each linked direct chat its own workspace and restricted key. Local chat recall works without a connection.
- For [connected apps](../CONNECTED-APPS.md), supply both `COMPOSIO_API_KEY` and `RGOS_COMPOSIO_USER_ID`. Use a dedicated project. A project key can reach other identities within the same project. The key accepts 1–2048 printable ASCII characters without spaces. The ID must be nonempty after trimming and at most 128 UTF-16 units. Omit control characters and single quotes.
- Check [Computer](../COMPUTERS.md) for the worker host’s resources. This requires no cloud account credentials.
- Agent turns are on by default. To switch them off, set `RGOS_AGENT_TURNS='off'`. Leave the setting out to turn them back on. Set `RGOS_AGENT_SLOTS=2` to allow two simultaneous agent turns (the default). Use a whole number from 1 to 8.
- After installing the [team computer](../computer/README.md), give the worker access to its socket and set `RGOS_COMPUTER_SOCKET='/run/rgos-computer/exec.sock'`. The path must be absolute and under `/run/`. Leave it out to keep the team computer disconnected.
- After installing the [bots' browser](../computer/README.md#the-bots-browser), set `RGOS_WEB_SOCKET='/run/rgos-web/web.sock'`. The same path rules apply. Leave it out to give bots no browser.
- For optional [phone notifications](../PHONE.md), use a valid `RGOS_PUSH_CONTACT` HTTPS or mailto address. Follow the permission and device setup steps separately.

## Install only after review

The next command creates one locked-down service account, state directory, gateway and worker units, copies the configuration and restricts the worker's listening port. It leaves services stopped. It refuses an existing installation. Inspect partial resources after any interruption.

```sh
bash hosting/install.sh --apply /root/rgos-private owner
```

The service reads the root-owned mode 0600 file `/etc/rgos/workers/owner.env` through [systemd LoadCredential](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#Credentials). Missing or invalid settings stop startup. The owner key stays out of process arguments.

Place the certificate chain and key at `/etc/rgos/tls/rgos.example.org/fullchain.pem` and `privkey.pem`, replacing the hostname with yours. Set root ownership, group `caddy`, directories 0750 and files 0640. Plan renewal. The [gateway](Caddyfile) uses [explicit TLS files](https://caddyserver.com/docs/caddyfile/directives/tls) and [private listener bindings](https://caddyserver.com/docs/caddyfile/directives/bind). Automatic issuance, public redirects and the Caddy administration endpoint are off. Check for conflicts with a default Caddy instance.

```sh
systemd-analyze verify /etc/systemd/system/rgos-worker@.service /etc/systemd/system/rgos-gateway.service
runuser -u caddy -- /usr/bin/caddy validate --config /etc/rgos/Caddyfile --adapter caddyfile
systemctl daemon-reload
systemctl start rgos-worker@owner
systemctl status rgos-worker@owner
ss -ltn
```

Confirm the worker listens only on IPv4 loopback at the expected port. Verify [socket binding restrictions](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html#SocketBindAllow=) on the target kernel. Inspect warnings before starting the gateway.

```sh
systemctl start rgos-gateway
systemctl status rgos-gateway
ss -ltn
curl --silent --show-error --output /dev/null --write-out '%{http_code}\n' https://rgos.example.org/api/state
```

Expect 401 while signed out. Test DNS and TLS from your device and check that the gateway is unreachable outside your private network. Stop the gateway if private content is visible without authentication. Use the key from `access/owner` to sign in privately. A worker restart ends browser sessions. Test a chat and the local task board. Enable automatic startup only after acceptance with `systemctl enable rgos-worker@owner rgos-gateway`.

## Computer and browser services

Install in this order: the [computer service](../computer/README.md#install), then the [browser service](../computer/README.md#the-bots-browser), then the app. Both need the group `rgos-owner`, so on a new host run the apply step above first, which creates it and leaves the app stopped. Then install the two services, add their sockets to `/etc/rgos/workers/owner.env` and start the app. On an upgrade, update the computer service, then the browser service, then the app.

## Sign in to a subscription

The Mac's profiles, Keychain and native helpers stay on the Mac. See the [Linux provider guide](../PROVIDERS.md) before enabling any provider. Install its official client under `/usr/bin` or `/usr/local/bin`. The hosted bootstrap clears inherited RGOS overrides.

1. On your private hostname, sign in as owner and select **Show command** for the provider. Prefer device sign-in when available.
2. In a trusted server session, use `sudo -u rgos-owner -H /bin/sh`. Check the account and profile path before running the displayed sign-in command. Complete the provider prompt privately, then exit the shell. A temporary interactive callback may require separate administrator-controlled sign-in under this service user.
3. Check plan limits and extra charges before **Verify and connect**. Use **Check sign-in** to recheck an enabled account after a restart. A subscription can have its own rules for unattended use.

## Upgrades and recovery

[Set up nightly encrypted backups](backups.md) for the default worker and test a [private restore](../BACKUPS.md) before relying on the timer. These archives cover local chat and task data. Maintain a separate recovery plan for the rest of the host.

- Check disk space, certificate expiry, backup age, service status and **Launch checks**. Start the private interface before the gateway. Restart the gateway after validating renewed certificates.
- Before an upgrade, finish active work and stop ingress and the worker. Protect the full `/var/lib/rgos-owner` directory, including SQLite sidecars and subscription profiles. Back up the private setup, `/etc/rgos`, units, overrides and any private Engine state with its original sealing keys. Keep the previous release.
- For a prior multi-user deployment, take the old services and routes offline separately. Preserve their data and credentials securely. This installer cannot convert that setup. Old sharing fields cause startup to fail. Use a single personal configuration and keep any old remote records separate. The local task board stays on your worker.
- For a configuration change, validate the protected directory again and replace the matching root-owned credential with mode 0600. Restart the worker when idle. Keep both copies of a rotated owner key consistent and revoke unused provider credentials separately.
- Rehearse restoration on an isolated host with outbound traffic blocked and synthetic credentials. Scheduled jobs can run on startup. Review pending tasks before reconnecting and avoid running two copies of the same jobs.

Run `node --test hosting/*.test.mjs` from `rgos/` as an unprivileged account. Tests use temporary files, installer dry runs and isolated loopback workers. They do not exercise privileged Linux installation, real service management, DNS, certificates, Caddy or a cloud host.

## Read-only agent tools

Direct chats and timed routines accept `/brief day` or `/brief week` followed by a reporting request. These commands summarize local activity by agent and provider, task stage counts and routine counts. They exclude conversation contents. Counts measure RGOS activity and cannot establish plan usage, billing or remaining quota.

### Private references

Build a separate, private full-text index from reviewed documents. Run `node hosting/build-library.mjs /private/path/library.sqlite < reviewed.json` from the RGOS directory. The destination must be new. Provide an object like this with actual immutable bot IDs from this installation.

```json
{
  "readers": [{"id":"bot-id","models":["claude","chatgpt"],"scopes":["personal"],"isolated":true}],
  "documents": [{"scope":"personal","source":"Brief","body":"Reviewed reference text."}]
}
```

Set `RGOS_LIBRARY_FILE` to the absolute path on the worker and restart it. Check the source count in Bot settings. Use a directory readable only by the worker and administrator. The index and original inputs are sensitive plaintext. Exclude credentials and keep all personal files outside Git. Back these files up separately.

Only direct requests with a permitted model list can retrieve matching text. Up to six excerpts can go to the answering provider. The optional isolated setting disables incoming and outgoing handoffs and restricts the bot to its direct chat. Use distinct scopes for confidential material. Treat answers and their downstream copies as sensitive even after replacing or removing the index. Rebuild after changing permissions or deleting a bot.

### Public pages on a dedicated Linux host

Use **Chat tools → Read a public page** in an empty direct chat or schedule a request like `/browse https://example.org/ What is this page for?`. An optional line `follow: Documentation` follows one exact, unique link label on the same origin. Use public pages only. The address and request are part of chat history. The selected provider receives the request and up to 12,000 characters of rendered text. Pages requiring sign-in or scripts, query strings, cross-origin redirects, and non-HTML downloads are unsupported.

The optional renderer runs separately. Review [the unit](rgos-browser.service) for the installation paths. Use an unprivileged dedicated rgos-browser account and an owner-only worker. Keep the worker data directory private. Install a pinned playwright-core release and its matching Chromium headless shell under root-owned `/opt/rgos/browser`. The tested version is 1.65.1. From that directory, after installing the browser's OS dependencies, run

```sh
npm install --ignore-scripts --save-exact playwright-core@1.65.1
PLAYWRIGHT_BROWSERS_PATH=/opt/rgos/browser/bin node node_modules/playwright-core/cli.js install --only-shell chromium
```

Copy [render-page.mjs](render-page.mjs) beside node_modules. On Ubuntu with restricted user namespaces, review [the executable-specific AppArmor rule](rgos-browser.apparmor) and install it under /etc/apparmor.d. Keep Chromium sandboxing and the private network namespace enabled. Install, verify and start the unit. Configure `RGOS_BROWSER_SOCKET=/run/rgos-browser/render.sock` on the worker and restart. Only enable the renderer for a trusted owner. The worker fetches public HTTPS pages using a checked IPv4 address and passes HTML over a local socket. The renderer has no external network, persistent browser session, or vault access. Keep browser releases patched and test after upgrades.
