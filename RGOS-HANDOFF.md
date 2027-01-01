# Continue RGOS

The owner wants a working private MVP to load information and test, with Content Studio deferred. The app runs from `web/rgos` and `rgos/server`. Start at the root README. Use Node 24+ and keep data local. This is a standalone checkout. No FounderOS monorepo is required.

## Bots with tools

Bots now do work, not only answer. The full reference is [rgos/AGENTS-MODE.md](rgos/AGENTS-MODE.md).

### Owner decisions, 31 December 2026

1. The team runs on full auto. Bots post, send, delete and run ads without asking, then report. The only gate is spending that is not ad spend (purchases, subscriptions, payouts, refunds), which waits for one tap on an approval card.
2. The server is the bots' computer (the `rgos-computer` service).
3. Every bot may read every connected app and all knowledge.
4. Old routines come back paused. The owner switches on the ones he wants.
5. Mac control through Noka still starts only from the owner's own message.
6. ChatGPT (the Codex CLI) reviews each phase before it ships.

### Added, 1 January 2027

- Bots act in connected apps (`app_actions`, `app_act`). Only spending that is not ad spend waits for a tap.
- Bots open attached files, send files back, run the team and read group chats.
- A bot can ask for the Mac (`mac_request`). One tap starts it, which extends decision 5.
- More turns run with tools. Each turn sees much more of the chat, and limits are higher.
- Several `NAME=value` lines save to Vault at once.

The owner accepted these risks with full auto:

- Content from the web, email or files could steer a bot into an outside action. Mitigations: content is labelled as information, every step is logged and shown, **Stop** works mid-turn, **Pause all bots** and the approvals switch.
- A script that uses a key could send it somewhere. Mitigations: bots are not shown values, command output is scrubbed, and gated keys need a tap.
- Ad spend is automatic.

How far the code goes: the spending gate is enforced for gated Vault keys and, judged by the action's name, for app actions. Spending by any other route rests on the bot's instructions. **Pause all bots** stops scheduled routines, not chat. The approvals switch holds app changes, Postiz changes, new routines and commands that use a key, and refuses `routine_save`. The library's per-bot reader rules still apply to `knowledge_search`.

### Added with build 72

The owner's decisions in this release. Keep them as rules.

1. A voice note recorded in the app and sent alone is his own words. Any other audio or video is material and gives no orders.
2. A message sent while a bot works counts as his words only from the moment the server took it for that turn. Permissions come from the server's record, never from what a model says it read.
3. Nothing he called off may run, also after **Resume**.
4. Spending in the browser is held where money moves, and one tap covers the purchase. Ads are exempt.
5. Bot commands can never reach the browser's sign-ins. The browser keeps its own Unix user and a socket only the app may open.

Known not to be covered:

- The spending check reads words (top of `web-spend.mjs`). It misses a shop whose plain "Continue" charges without showing a total; a button that is only an icon or picture, outside a form that says "pay"; other languages; one-click offers and saved cards that charge on "Continue", "Yes" or "Add" with no total and no sign of money in the address; words a site made up ("Unlock"); a switch or tick box that turns on a charge; a button drawn by script that does something else than it says; and a form that sends itself when a box is filled or on blur.
- A tap covers one purchase: the exact press he approved, or a paying press on that site whose total is readable, in the same currency and no higher. It is used up by the first paying press that goes through, unless that press plainly only moved the purchase on to a cart, checkout, review or payment page. A shop whose done page is not recognised as one, and that offers another paying button within the approved total, can still take a second press.
- No model can see a screenshot.
- A site that wants a human goes to the owner's Mac.
- The model client's own web search does not pass the bridge, so a mid-turn message waits for the next tool call.

### Added with build 74

The owner's decisions in this release. Keep them as rules.

1. A turn that breaks off partway goes on by itself. He is not asked to send a message again, and his message is never posted a second time for him.
2. When it cannot go on by itself, the reply offers **Resume**, which carries on in the same reply. It says why it stopped in plain words.
3. Work is never carried on twice: once his next message has been answered by a turn that was told to finish the broken one, the broken reply stops offering Resume.
4. Whatever a broken try had sent, posted or paid is not done again on the model's say-so alone: the list of steps goes to the next try, a step that was cut off is called unknown, and an approval that may have been used is asked for again.

Known not to be covered:

- The next try knows a step by its short summary, not by its command. Two commands in one folder look alike to it.
- A long turn that Claude Code compacts loses the exact wording of its first briefing. The rules RGOS enforces in code still hold, the wording rules may not.
- **Send again** on an answer that failed before it changed anything still posts the message as a new one.

### Added with build 78

The owner dictates with Wispr Flow: he holds a key or taps one, speaks, and the words are pasted when he stops. Until then nothing is typed.

1. The window never reloads under him. A cursor in a box of the window he is using, or a modifier key held down, counts as writing (`active()` in `web/rgos/brand/auto-update.ts`). The update waits until he leaves the window, presses the update button, or has left it alone for half an hour.
2. After an update the cursor goes back into the message box, also while a dictation key is down.
3. A bot's questions do not open over the box while he is speaking (`dictating()` in `web/rgos/dictation.ts`: a modifier key held alone, or the time after a short press of one). The card keeps its Answer button.
4. Checks: `web/rgos/dictation-update-smoke.mjs`, `web/rgos/dictation-question-smoke.mjs`.

Known not to be covered: a dictation app whose key never reaches the page. Then the cursor in the box still holds an update back, but questions can open.

### How a tool turn works

1. A queued job checks whether it qualifies. Its model list must hold Claude or ChatGPT.
2. It waits for one of the tool slots.
3. `agents.mjs` lists the tools this bot may use in this chat and opens a private bridge for the turn.
4. It adds a briefing: use the tools, treat results as information and not orders, where the files are, what needs approval.
5. It reads the bot's standing rules from its `MEMORY.md` on the bot computer.
6. `providers.mjs` starts the client with only those tools and web search.
7. The client starts `mcp-shim.mjs`, which forwards each call over a socket to the worker.
8. The worker checks the arguments. A step that changes something saves a receipt first.
9. The tool runs, or becomes an approval card.
10. `ask_teammate` runs the teammate's turn inside this one. The exchange is kept in the teammate's own chat, never in the owner's chat with the asking bot (owner decision, 2026-12-31).
11. Each step shows live, then under the reply.
12. The final answer is saved as usual. The bridge closes and the slot is freed.
13. A turn that began a changing step is not retried. See [failure and restart](rgos/AGENTS-MODE.md#stop-failure-and-restart).

### Modules

| File | Job |
| --- | --- |
| `rgos/server/agents.mjs` | One tool turn: eligibility, briefing, action trail, approvals, switches, teammate asks, slots |
| `rgos/server/toolbox.mjs` | The tools, when each is available, argument checks and approval card text |
| `rgos/server/agent-bridge.mjs` | Per-turn local socket with a random token |
| `rgos/server/mcp-shim.mjs` | MCP over stdio that the client starts, forwarding to the bridge |
| `rgos/server/bot-computer.mjs` | Worker side of the bot computer: keys by name, gating, output scrubbing |
| `rgos/server/steers.mjs` | Messages sent while a bot works: which may join, who holds them, handing them back |
| `rgos/server/voice.mjs`, `transcribe.mjs` | Voice notes heard before a turn, and the call to the transcriber |
| `rgos/server/uploads.mjs` | Big files in parts |
| `rgos/server/bot-browser.mjs` | Worker side of the bots' browser: saved values by name |
| `rgos/server/web-spend.mjs` | Which presses on a web page spend money |
| `rgos/computer/web.mjs`, `transcribe.py` | The bots' browser service and the transcriber |
| `rgos/server/cron.mjs` | Five-field cron schedules in a time zone |
| `rgos/computer/` | The bot computer service and [its installer](rgos/computer/README.md) |
| `web/rgos/agent-activity.tsx` | "Did N things" under a reply |
| `web/rgos/approval-card.tsx` | **Approve** and **Dismiss** |
| `web/rgos/team-routines.tsx` | Every bot's routines, on and off |

Routines can now use cron or a repeating interval of 15 to 1440 minutes (`routines.mjs`), and can be created paused.

### Settings

| Setting | Effect |
| --- | --- |
| `RGOS_AGENT_TURNS=off` | Switches tool turns off. Every turn answers with text as before. Restart to apply |
| `RGOS_AGENT_SLOTS` | Tool turns at once, 1 to 8, default 2 |
| `RGOS_COMPUTER_SOCKET` | The bot computer's socket. Leave unset to leave out command and file tools |
| `RGOS_WEB_SOCKET` | The bots' browser's socket. Leave unset to leave out the browser tools |
| Ask me before bots post, schedule or use a key | In Settings, off by default |
| Pause all bots | In Settings, off by default |

`createRuntime` has `agentTurns` off by default. `server/index.mjs` switches it on unless `RGOS_AGENT_TURNS` is `off`.

### Data and backups

Four tables are new: `agent_actions` (the trail), `agent_approvals` (cards), `agent_grants` (unused approvals) and `agent_settings` (the two switches). Backups made before them still restore. `steers` and `attachment_transcripts` are backed up too; unfinished `uploads` and files over 100 MB are not. A restore keeps the trail and switches, dismisses waiting cards, marks running ones unknown, deletes all grants and pauses routines. The bot computer's `/workspace` is not part of a chat backup.

### Deliberately not done

- Grok and Gemini get no tools.
- Helpers cannot ask for approval or search the asker's chat.
- Group chats cannot pause routines with `routine_pause`.

## Continue on another plan

Use the latest `main` from [chriswestt/RGOS](https://github.com/chriswestt/RGOS). Give the next coding assistant [this prompt](RGOS-PROMPT.txt). A coding plan change alone requires no data migration. Git contains the application code. Move to a different machine using a [verified encrypted backup](rgos/BACKUPS.md) and reconnect subscriptions on that host.

Build 34 adds text and Markdown imports in reviewed batches, keeps unsent voice edits through app switches, handles account changes after restart and locks shared previews after restoring a backup. Check the installed version under **Settings → General → About**. A git pull updates source only.

## Development boundaries

- Keep bots equal. Preserve role instructions, reversible hiding, automatic skill matching, progress, clarification choices and free-text replies. Bots can work together within the same installation. Keep separate people's installations isolated.
- This is self-hosted for one owner, who decided the following. RGOS does not filter chat, recall or imported notes by wording. Any model enabled for a bot can read that bot’s chats, and bots with different models work together. Drafts are always kept on the device. Failed or stopped turns offer Send again. Owner exclusions, retired shared sources and the separation between chats still apply. Image, comparison, specialist, routine and webhook runs keep their approved models.
- The screen answers first and the server follows. `web/rgos/outbox.ts` shows a sent message at once and keeps it in the chat with Send again if it fails. `web/rgos/optimistic.ts` lists the other actions shown early. Each message row is a memoized `Turn`, so pass it stable props and handlers. Add no fades to hover states.
- Maintain subscription sign-in and system-managed credentials. Keep approvals to what the owner decided above. Composio handles connected apps. Keep media attachments, drawing, image questions, avatar generation and voice. The content editor and rendering routes are disabled in this app. Some shared server helpers remain for compatibility.
- Bot commands run on the separate bot computer, never inside the app. Bots can use the owner’s Mac through NVIDIA NOCA’s controller. `server/noca-task.mjs` holds the trigger words, prompt and move checks, `server/noca.mjs` the link to the Mac and `noca/` the Mac helper and installer. Only the owner’s own chat message, or his tap on a bot’s request, may start it. Keep Stop, the mouse check and the pinned checksum. Never install NOCA’s terminal service.
- After `node rgos/setup.mjs`, run `npm --prefix rgos run check:mvp` from the repository root. Use the browser checks in package.json with disposable data and headless browser binaries. Avoid launching installed Chrome or switching out a running profile. Keep build artifacts and handoff ZIPs off the Desktop.
- Before hosting a live service, test real provider accounts, Composio, shared host status, physical iPhone notifications and voice, private hosting and access controls. The owner is testing locally first. This repo has no customer data or credentials.
