# RGOS · Single-owner MVP

One owner, multiple bots. Start with a conversation, connect a subscription and load a few notes. Bot roles, group chats, questions, progress updates, file uploads, drawing, voice, usage and private memory are part of the app. Content Studio is out of scope for this version.

## Change bot pictures in chat

Ask any bot to “Set all bot avatars to initials” or “Set your avatar to QA”. Edit the suggested letters or digits in the preview, then apply or cancel. For a photo, attach one JPG, PNG or WebP up to 10 MB and say “Use this as your profile picture”. You can also name another bot. Adjust the crop before applying. RGOS handles these requests locally on your worker and syncs the result across devices. A device-specific picture can override the synced one.

## Let a bot use your Mac

Connect your Mac once with **Connect Computer.command**, then tell any bot “Use Noka to…”, “Skydive, …” or “Do it for me on my computer”. It works through [NVIDIA NOCA](https://github.com/NVIDIA/NOCA) and the bot’s own Claude or ChatGPT subscription. Press **Stop** or move the mouse to take over. [Setup and limits](rgos/COMPUTERS.md#your-own-mac)

## Set up with a coding assistant

Paste `https://github.com/chriswestt/RGOS` into Claude Code and say **“Set up RGOS for me.”** It walks you through building RGOS, running it on your Mac or a private server, connecting your AI subscription, starting a first bot and adding the app to your iPhone. You sign in to your own accounts yourself.

**Assistants:** follow [SETUP.md](SETUP.md) step by step. Explain each step in plain words, ask before installing anything and never ask for a password or key in chat.

## Run a fresh clone

Use Node.js 24 or newer with npm. The code is public. Each installation keeps its own data.

On Mac, double-click **Open RGOS.command** in a trusted clone to install dependencies, build and open RGOS in the default browser. Keep its Terminal window open. Press Control-C to stop. For a standalone window, use the [Mac app instructions](rgos/mac/README.md). Quit any older copy before switching builds.

To run from a terminal on Mac or Linux, use

```sh
git clone https://github.com/chriswestt/RGOS.git
cd RGOS
node rgos/setup.mjs
cd rgos
npm start
```

Open [RGOS](http://127.0.0.1:4317). If RGOS already runs on this Mac, use one copy at a time. Stop the existing app from its menu before starting the new copy. Never expose the local port publicly.

1. Create a bot and choose its role. Check your [model connections](rgos/PROVIDERS.md).
2. Open **Settings → Bots → Import memory**. Paste notes or drop text and Markdown files. Choose the bots and approve each batch. [Memory guide](rgos/MEMORY.md)
3. Ask a question about the notes and check the sources. Restart the app and open the same conversation.
4. [Back up your data](rgos/BACKUPS.md) before importing larger collections.

Your chats and memory live in your local data folder, normally `~/.rgos/data`. Signing in on another machine or cloning this repo does not transfer accounts, notes or chats. Keep secrets, personal notes and databases out of Git.

Attach files up to 4 GB each. Files over 100 MB are not in backups. With the [bot computer](rgos/computer/README.md) installed, a voice note sent on its own counts as your message.

Open **Settings → Vault** or **Chat tools → Shared vault** in any chat to organize logins, payment references, contacts and environment secrets. All bots on this installation share the entry names and connected actions. [Vault setup and recovery](rgos/VAULT.md)

## Verify a checkout

After setup, run `npm --prefix rgos run check:mvp` from the repository root. It checks types, runs automated tests, builds the app and exercises concurrent sessions and encrypted recovery on temporary data. Use a development machine with at least 2 GiB free. This command never starts the personal server. For browser and Mac tests, see [additional checks](rgos/README.md#first-install-and-checks).

[Guided setup](SETUP.md) · [Mac app](rgos/mac/README.md) · [Phone](rgos/PHONE.md) · [Composio](rgos/CONNECTED-APPS.md) · [Bot computers](rgos/COMPUTERS.md) · [Continue development](RGOS-HANDOFF.md)
