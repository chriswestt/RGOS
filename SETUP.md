# Set up RGOS with a coding assistant

**For the person.** Open Claude Code (or another coding assistant that can run commands), paste `https://github.com/chriswestt/RGOS` and say **“Set up RGOS for me.”** The assistant follows this page with you, one step at a time. You sign in to your own accounts yourself. Nothing here is shared with anyone else’s RGOS.

**For the assistant.** You are setting up a private, single-owner copy of RGOS for the person you are talking to. Follow the stages in order. The linked guides are the source of truth for details.

## How to work

- Explain each step in one or two plain sentences before you run it. Do one step at a time and say what you saw.
- Ask before you install software, use `sudo` or change system settings. Ask each question on its own and offer a recommended answer.
- The person types every password, sign-in and owner key themselves, in their own browser or terminal. Never ask for one in chat, never print one and never store one in a file you create.
- Keep RGOS private. Never forward port 4317, never use Tailscale Funnel and never open a public port. Stop if a browser shows a certificate warning or chats that are not theirs.
- Run one worker per data folder. Before installing on a Mac, check for an existing copy:

```sh
curl -s -m 2 -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4317/manifest.webmanifest
ls -d ~/Desktop/RGOS.app ~/Applications/RGOS.app ~/.rgos/data 2>/dev/null
```

  `000` and no listing mean this Mac is clean. Anything else means RGOS is already here. Stop and ask whether to keep, update or replace it. See [updating the Mac app](rgos/mac/README.md#update-the-mac-app).
- Chats and notes live outside the checkout: `~/.rgos/data` on a Mac, `/var/lib/rgos-owner/data` on a Linux server. Never copy them into the checkout and never commit them.
- After each stage, run its check. If a check fails, stop, show the output and fix that before going on.
- At the end, say plainly what works, what you could not check and what the person still has to do.

## Stage 0 · Three questions

1. **Where should RGOS run?**
   - **This Mac (recommended first).** Ready in about ten minutes. Bots work while the Mac is awake.
   - **An always-on Linux server.** Bots keep working with the Mac off. Needs a Linux VM you control with root access. More steps.
2. **Which AI subscription will the bots use?** ChatGPT, Claude, Gemini or Grok. One is enough to start. RGOS uses the provider’s official client and the person’s own plan. There are no API keys to buy.
3. **Do you want it on your iPhone?** This needs the free [Tailscale](https://tailscale.com/download) app on the phone and on the host, signed in to the same Tailscale account, with **MagicDNS** and **HTTPS Certificates** turned on under **DNS** in the Tailscale admin console. The host’s Tailscale name appears in public certificate logs, so keep it plain.

## Stage 1 · Get the code and build it

For a Mac host, do this on the Mac. For a Linux server, skip to Stage 2B, which builds in a different folder.

1. Check the tools. `git --version` and `node --version` must work, and Node must be 24 or newer. If Node is missing or older, offer the [official installer](https://nodejs.org/en/download) and wait for a yes.
2. Clone and build. This installs locked dependencies and builds the app. It starts nothing and signs in to nothing.

```sh
git clone https://github.com/chriswestt/RGOS.git ~/RGOS
cd ~/RGOS
node rgos/setup.mjs
```

**Check.** The last line reads `RGOS built.` Optional full check, about three minutes on temporary data, 2 GiB free: `npm --prefix rgos run check:mvp`.

## Stage 2A · Run it on this Mac

1. Check the Mac tools for the app: `xcode-select -p` and `swift --version`. If they are missing, the person runs `xcode-select --install` and follows the macOS prompt.
2. Build the Mac app. The installer builds and signs it on this Mac. It never replaces an existing app and never starts RGOS.

```sh
cd ~/RGOS/rgos
./mac/install.command
```

3. Ask the person to double-click **RGOS.app** on the Desktop. The chat opens in its own window and **RGOS** appears in the menu bar. The app remembers where Node is, so reinstall it after a Node upgrade.

**Check.** `curl -s -o /dev/null -w '%{http_code}\n' http://127.0.0.1:4317/manifest.webmanifest` prints `200`, and **Settings → General → About** shows an **App version**.

No Swift tools? Double-click **Open RGOS.command** in `~/RGOS` instead. It opens RGOS in the browser. Keep its Terminal window open.

To keep bots available, show the person **RGOS → Private host** in the menu bar: open at login, restart after an unexpected exit and prevent idle sleep on power. [Details](rgos/mac/README.md#keep-a-private-worker-available).

## Stage 2B · Run it on a Linux server

Use this only if the person chose a server. Read [private hosting](rgos/hosting/README.md) and [preparing a worker](rgos/hosting/prepare.md) first and follow them exactly. The kit has automated dry-run tests. It has not been proven on every host, so verify each check on this one.

Say first whether you are running on the server or reaching it over `ssh`. Either way, never read `workers/owner.env` or `access/owner`. They hold the owner key.

1. **Host.** A dedicated Debian or Ubuntu VM with systemd. Work as root in a trusted session.
   - **Node 24+ as a system package at `/usr/bin/node`**, for example the NodeSource 24.x package. Do not use nvm or a tarball. The service cannot see a home folder.
   - **Caddy 2.7 or newer at `/usr/bin/caddy`** from the official Caddy package repository, with its `caddy` user. Check `caddy version`, then `systemctl disable --now caddy` so the packaged default site is not running.
   - **Tailscale**, installed from its official package.
2. **Private network.** Run `tailscale up`. The person opens the printed link and signs in. Turn on **MagicDNS** and **HTTPS Certificates** as in Stage 0. Note the private address and the full private name:

```sh
tailscale ip -4
tailscale status --json --peers=false | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).Self.DNSName.replace(/\.$/,"")))'
```

3. **Release.** Build in the layout the installer expects, with code owned by root and readable by the service.

```sh
umask 022
install -d -m 0755 /opt/rgos /opt/rgos/releases
git clone https://github.com/chriswestt/RGOS.git /opt/rgos/releases/first
cd /opt/rgos/releases/first && node rgos/setup.mjs
ln -s /opt/rgos/releases/first/rgos /opt/rgos/current
```

4. **Plan and dry run.** Copy `hosting/plan.example.json` to `/root/plan.json` and set `domain` to the private name, `privateIp` to the private address and `username` to `owner`. Then:

```sh
cd /opt/rgos/current
umask 077
node hosting/prepare.mjs --config /root/plan.json --output /root/rgos-private
bash hosting/install.sh /root/rgos-private owner
```

   The second command changes nothing. Show the person `/root/rgos-private/sites.caddy` and confirm the name, address and port. For iPhone alerts, add a contact address now without opening the file, then repeat the dry run:

```sh
printf "RGOS_PUSH_CONTACT='mailto:ADDRESS'\n" >> /root/rgos-private/workers/owner.env
```

   Only then install with `bash hosting/install.sh --apply /root/rgos-private owner`.
5. **Certificate.** Create `/etc/rgos/tls/NAME/` and run `tailscale cert --cert-file /etc/rgos/tls/NAME/fullchain.pem --key-file /etc/rgos/tls/NAME/privkey.pem NAME`. Set owner root, group `caddy`, folders 0750 and files 0640. These certificates last about 90 days. To renew, run the same command and `systemctl restart rgos-gateway`. Tell the person.
6. **Start and verify** with the commands under [Install only after review](rgos/hosting/README.md#install-only-after-review). The worker must listen only on loopback. `curl` to `https://NAME/api/state` must print `401` while signed out.
7. **Owner key.** The person reads the key in their own Terminal with `ssh root@SERVER cat /root/rgos-private/access/owner`, saves it in a password manager and pastes it on each device. It never goes through this chat.
8. **Sign in from the Mac.** With Tailscale on, the person opens `https://NAME` in Safari and pastes the owner key. In Safari choose **File → Add to Dock** to keep RGOS as a Mac app. The native RGOS.app from Stage 2A is only for a worker on that Mac.

**Check.** A chat opens after sign-in, the address is unreachable with Tailscale off, and `systemctl status rgos-worker@owner rgos-gateway` shows both active. Enable start at boot only after the person accepts the setup. Sessions end after seven days or a restart; signing in again is normal.

## Stage 3 · Connect one AI subscription

Every provider starts off. Read [subscriptions](rgos/PROVIDERS.md) for the provider the person chose and tell them its plan and billing note before they connect. RGOS cannot see their billing settings.

1. **Find the client.** Clients are `codex` (ChatGPT), `claude` (Claude), `agy` (Gemini) and `grok` (Grok). On a Mac run `npm --prefix ~/RGOS/rgos run doctor`. On a server run `npm --prefix /opt/rgos/current run doctor`. It starts nothing. If the chosen client is missing, give the link from the guide and let the person install it: on a Mac into `~/.local/bin`, Homebrew or `/usr/local/bin`; on a server into `/usr/bin` or `/usr/local/bin`. The provider row in RGOS is the final word. If it still says **Install**, the client is outside RGOS’s search path. Fix that and choose **Check again**.
2. **Open the screen.** The person opens **Settings → Connections → Subscriptions** in RGOS and reads the plan note.
3. **ChatGPT or Claude on a Mac.** They tick **My plan covers this use…**, choose **Connect ChatGPT** or **Connect Claude Code** and finish the provider’s own sign-in window.
4. **Gemini or Grok, or any provider on a server.** They choose **Open sign-in** (Mac) or **Show command** (server), and finish sign-in. On a server the command runs as the service user. Follow [Sign in to a subscription](rgos/hosting/README.md#sign-in-to-a-subscription). Then they type a model ID included in their plan where RGOS asks for one, tick the plan box and choose **Verify and connect**.

**Check.** The provider row reads **Signed in**, and **Settings → General → Launch checks** shows it under **Model sign-ins**.

## Stage 4 · First bot

1. On the first screen the person chooses **New bot** (later **+ → New bot**), types a name, optionally picks a starting role, keeps the model order and chooses **Create bot**.
2. They send “Hello, what can you help me with?” and get a reply.
3. Optional: **Settings → Bots → Import memory** to paste notes or drop `.txt` or `.md` files, then ask the bot about them. [Memory guide](rgos/MEMORY.md).

**Check.** A reply arrives from the connected model. If the turn says no subscription is available, finish Stage 3 and choose **Resume**. If a turn fails or was stopped, choose **Send again**.

## Stage 5 · iPhone

Both paths need the Tailscale setup from Stage 0 on the phone and the host.

- **Mac host.** In RGOS on the Mac open **Settings → General → Set up iPhone**. If it shows **Connect with Tailscale**, fix what it names and choose **Check again**. Choose **Start private access** and scan the code with the iPhone camera. Open the link in Safari, choose **Share → Add to Home Screen**, turn on **Open as Web App** if shown and open RGOS from its icon. Tap **Request pairing code**, type the six digits on the Mac and choose **Approve iPhone**. Pairing ends after seven days or when RGOS restarts; pairing again is normal. [Full steps](rgos/PHONE.md#pair-from-the-mac-app).
- **Linux server.** Open `https://NAME` in Safari on the iPhone, choose **Share → Add to Home Screen**, open the icon and paste the owner key. [Full steps](rgos/PHONE.md#verify-on-the-phone).
- **Alerts.** In the Home Screen app turn on **Settings → General → Task alerts** and allow notifications. On a Mac host press **Test alert**. On a server choose **Check a bot alert → Send bot test**. Server alerts need the contact address from Stage 2B.

**Check.** The same chats appear on the phone, and a message sent from the phone gets a reply.

## Stage 6 · Let bots use the person’s Mac (optional)

Offer this on every setup with an Apple silicon Mac, whether RGOS runs on that Mac or on a server. Explain it plainly: when asked, a bot can see this Mac’s screen and use its mouse and keyboard, and screenshots go to that bot’s AI provider. It needs Claude or ChatGPT from Stage 3.

1. On the Mac, the person double-clicks **Connect Computer.command** in the RGOS folder and types `y`. For a server they enter `https://NAME`, then the code from **Computer → Connect a Mac**. If the Mac has no checkout, clone the repository there first. It needs no build.
2. They switch on **RGOS Computer Control** under **Screen Recording** and **Accessibility** when System Settings opens. Never change these permissions for them.

**Check.** **Computer** shows the Mac as **Ready**, and “Use Noka to open Calculator and work out 12 × 7” does it. Moving the mouse makes the bot let go. [How it works and its limits](rgos/COMPUTERS.md#your-own-mac).

## Stage 7 · Protect it and hand over

1. Make a first encrypted backup and keep the password somewhere else. Mac app: **RGOS → Private host → Create encrypted backup…**. Browser launcher: the [local command](rgos/BACKUPS.md#local-command). Server: [nightly backups](rgos/hosting/backups.md).
2. Tell the person how to stop and start RGOS, where their data lives, and that updating the code needs a rebuild.
3. Give an honest summary: each stage, whether its check passed, and anything you could not verify.

## What the project has and has not tested

Tested automatically on every change, with simulated models and temporary data: chat, groups, memory import and recall, drafts, backups and restore, the Mac window and the server kit in dry-run mode. A fresh clone builds and opens.

Not yet proven on real accounts and hardware: live provider sign-in and billing for each plan, a real Linux server install with certificates, Tailscale pairing, a bot using a real Mac’s screen, and iPhone Home Screen install and lock-screen alerts. Treat the first run of each as a test and report what happens.
