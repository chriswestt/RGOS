# Computers

Bots can have two different computers. Do not mix them up.

| | Bot computer | Your own Mac |
| --- | --- | --- |
| Where | The server, as a separate service and user | The Mac you connect |
| Used for | Shell commands and files in `/workspace` | Screen, mouse and keyboard |
| Who starts it | Any bot, during a [tool turn](AGENTS-MODE.md) | Your own message ("Use Noka to…"), or your tap when a bot asks |

# Bot computer

The bots' own computer is the `rgos-computer` service on the server. Bots use it freely: they run commands, keep shared knowledge and skills and write their own notes. It has its own Unix user, cannot read the app's data and cannot reach the app. It can use the internet. Vault keys reach a command [by name](VAULT.md#keys-in-bot-commands).

A command may run for up to 2,400 seconds, 600 by default, and eight can run at once. Files are [streamed](computer/README.md#moving-files) to and from the computer, up to 4 GiB each. This carries [your attachments in and files back](AGENTS-MODE.md#files). The installer adds `poppler-utils` for reading PDFs and a [transcriber](computer/README.md#speech-to-text) for audio and video. On a computer installed earlier, run the installer again.

[Install, update and isolation](computer/README.md). Then set `RGOS_COMPUTER_SOCKET` for the worker. Without it, bots have no command or file tools.

# Bots' browser

The `rgos-web` service on the same server runs Chromium for the bots. It stays signed in. It has its own Unix user, and bot commands can neither read its sign-ins nor connect to it. [Install it](computer/README.md#the-bots-browser), then set `RGOS_WEB_SOCKET` for the worker. [What bots do with it](AGENTS-MODE.md#the-bots-browser).

# Shared computer

Each installation uses the server that runs its RGOS worker. Every bot uses that server automatically. Open **Computer** in the sidebar or **Bot computer** in a direct chat. Both views refresh every 15 seconds while visible. Use **Refresh computer** for a fresh reading.

On a Hetzner server that reports its manufacturer, the panel shows Hetzner and the short host name. Other installations show a generic host label. Memory, processor count, uptime and storage describe the shared machine. Storage measures the filesystem containing RGOS data. These figures do not measure an individual bot’s consumption.

If the public web reader is available, start with **Read a public page** in an empty direct chat. Add a public URL to the draft, then send it. This service reads public pages. The panel provides no remote desktop, login session, terminal or cloud administration.

There is no separate computer key, rental or per-bot assignment. Moving the worker moves the status view. Upgrading does not change external accounts, billing or saved credentials.

# Your own Mac

Any bot with Claude or ChatGPT can use your Mac when you ask. Websites do not need it when the [bots' browser](AGENTS-MODE.md#the-bots-browser) is installed. It looks at the screen, moves the mouse and types, through the computer controller from [NVIDIA NOCA](https://github.com/NVIDIA/NOCA). The bot thinks with the subscription it already has. There is no extra API key, Docker or virtual machine.

## Connect

You need an Apple silicon Mac and Node.js 24 or newer. RGOS itself can run on this Mac or on a server.

1. On the Mac you want bots to use, double-click **Connect Computer.command** in the RGOS folder and type `y`.
2. If RGOS isn’t reachable at the usual local address, enter your private `https://` address, then the code from **Computer → Connect a Mac**.
3. System Settings opens twice, for **Screen Recording** and **Accessibility**. Switch on **RGOS Computer Control** in each list. Without Apple’s Swift tools the installer cannot build that small app. It then shows `computer_controller` in Finder to drag into each list instead.

**Computer** in the sidebar shows **Ready**. Run the same file again to update or reconnect. To remove everything, run `node rgos/noca/install.mjs --remove`.

## Ask

Say it in any direct or group chat, from the Mac or a paired phone:

- “Use Noka to…”, “Noka, …”, “Skydive, …” or “NOCA, …”
- “Do it for me on my computer”, “Take over my Mac and…”, “Open … on my laptop”

A bot in a tool turn can also ask with `mac_request`, for something behind your logins or on your Mac. You tap once and it runs.

Questions such as “What is Noka?” get an ordinary answer. The word Skydive only triggers this feature. It does not open or control another app of that name.

## Stay in control

- **Stop** in the chat, or sending “stop”, ends it after the move in progress. Moving the mouse makes the bot let go, then wait for **Continue** if you keep using it.
- Bots are told to ask only before spending money that is not ad spend, and when you must type a password or code. They do the rest of the request without asking. This relies on the model’s judgment, so watch important tasks.
- A new API key or token shown on the Mac is saved to [Vault](VAULT.md) with the `save_key` move. Bots never write its value in their notes or answer.
- RGOS refuses to type text that looks like a password or key, or that matches your Vault. Sign in yourself when asked.
- Bots close the tabs, windows and apps they opened before they finish, unless you need them to see the result. They leave alone what was already open. Pressing Stop leaves things as they are.
- Only your own message or your tap on a bot’s request starts it. Schedules, webhooks, imported excerpts and requests from other bots cannot. One bot at a time holds the mouse. A turn ends after 200 moves or 120 minutes.
- Text on a web page or in an email could try to mislead a bot. Keep unrelated private windows closed while one works.

## What goes where

While a bot works, screenshots go to your RGOS worker and to that bot’s AI provider. RGOS keeps them in memory only and saves the bot’s final answer in the chat. A provider applies its own retention rules. Each move is one model request, so long tasks use more of your allowance and take several seconds per move.

The Mac connects out to RGOS and opens no port. The controller listens on 127.0.0.1:43180 with its own certificate and a token limited to the screen, mouse and keyboard. NOCA’s terminal and browser services are not installed. Keys live in `~/.rgos/noca`, readable only by your account. Anyone who controls your RGOS worker could use a connected Mac, so keep the worker private and choose **Disconnect** when you don’t need this.

NOCA describes itself as experimental. The download is pinned to release 0.0.2 by checksum in [install.mjs](noca/install.mjs).
