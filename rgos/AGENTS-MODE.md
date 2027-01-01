# Bots with tools

A bot turn can now use tools. The bot looks things up, does the work and then answers. This page is the reference. The short version is in the [handoff](../RGOS-HANDOFF.md#bots-with-tools).

The setting is on by default. Set `RGOS_AGENT_TURNS=off` and restart to switch it all off.

## Which turns get tools

Only Claude and ChatGPT (the Codex CLI) can call tools. The first model in the turn's list must be one of them. Fallback then stays between those two. A turn that starts on Grok or Gemini answers with text as before.

Ordinary direct, group, teammate and timed routine turns qualify. These stay text turns:

- webhook runs, manual routine runs, `/brief` and `/browse` turns
- image turns, page edits, team task runs, specialist teams, comparisons and dependent steps
- a review that combines returned work
- a turn that uses the owner's Mac (Noka)
- a turn that only answers: an imported excerpt, a bot with an isolated library, or an open question card

## The tools

"Act" steps change something or may do so. "Read" steps look. A helper is a teammate who was asked during another bot's turn. A tool is listed only when its piece is installed and connected.

| Tool | Kind | Available |
| --- | --- | --- |
| `computer_run` | act | Bot computer connected |
| `file_read`, `file_list`, `file_search` | read | Bot computer connected |
| `file_write` | act | Bot computer connected |
| `knowledge_search` | read | A reference library is set up. Direct chats only, not helpers. The library's own reader and model rules still apply |
| `chat_search` | read | Not helpers |
| `team_list` | read | Always |
| `team_status` | read | Not helpers. Every bot, and one bot's pinned instructions |
| `team_routines` | read | Not helpers. Every bot's routines with their last runs and answer |
| `routine_switch` | act | Not helpers. Any bot's routine on or off |
| `routine_save` | act | Not helpers. Own routines by id. A teammate’s only when the owner’s words allow messaging it. Refused while the approvals switch is on |
| `bot_create`, `bot_update` | act | Not helpers. An update keeps what it leaves out |
| `bot_delete` | act | Not helpers. Only when the owner's message of this turn orders deleting that bot by name (`bot-orders.mjs`). Never itself |
| `update_owner` | read | Only while the owner waits: not helpers, not routines |
| `chat_read` | read | The owner's chat with any teammate |
| `secret_save` | act | Adds a key under a new name, never replaces one |
| `ask_teammate` | act | Not helpers |
| `tasks_list` | read | Team task board |
| `task_create`, `task_update` | act | Team task board |
| `apps_list`, `app_read` | read | Connected apps configured |
| `app_actions` | read | Connected apps configured. The actions of one app and their input fields |
| `app_act` | act | Connected apps configured. Sends, posts, books, updates or deletes. Spending that is not ad spend waits for the owner's tap |
| `gmail_draft` | act | Connected apps configured. Saves an unsent draft. Sending is `app_act` |
| `postiz_overview` | read | Postiz connected |
| `postiz_post` | act | Postiz connected. Draft, schedule, post now or delete, up to 20 items |
| `secrets_list` | read | Vault on. Names and approval flags, never values |
| `routines_list` | read | Direct chats only, not helpers |
| `routine_create`, `routine_pause` | act | Direct chats only, not helpers |
| `request_approval` | act | Not helpers |

Web search comes from the client itself. Claude has web search and web fetch. Codex has web search. The toolbox also defines `web_read`, but a tool turn does not list it.

Only Claude and ChatGPT turns see these. Their client also gets nothing outside this list: see [tool turns](PROVIDERS.md#tool-turns).

## Other chats and keys

Nothing the owner told one bot is hidden from another. `chat_read` gives any bot the owner's chat with any teammate (or earlier messages of its own), newest 20 by default, with `contains` to narrow it. Messages the owner took out of recall stay out. Every turn tells the bot to read that chat before it asks the owner to repeat anything.

Keys never have to be pasted twice:

- A key pasted without a name is still saved. A login token (`eyJ….eyJ….…`) is always taken for a key. Any long token alone on its line is one when the bot's last message in that chat asked for a key as `NAME=`, and it is saved under that name (`askedIn()` in `secret-text.mjs`; the chat box and the server both pass it to `vault.absorb`).
- A bare key never replaces a saved one. If the asked name is taken it is saved as `PASTED_KEY`, `PASTED_KEY_2` and so on. Only a key written out as `NAME=value` replaces.
- A bare key sitting in an older message is saved the first time any bot reads that chat, under the same rules, and shown as `[NAME saved in Vault]`. No model reads the value.
- `secret_save` lets a bot add a key it created or found, under a new name. It cannot replace a saved one.

"Ask him" works: when the owner's message names nobody, a pronoun means the one teammate named in his newest earlier message here (three messages back at most, half an hour at most), or else the one teammate named in the bot's last reply. Two names mean nobody.

## Approvals

By default bots act at once and report. Two things wait for a tap.

### Spending and gated keys

1. The briefing tells the bot to call `request_approval` before any purchase, subscription, payout or refund that is not ad spend. This rests on the model following it.
2. A command that names a [gated key](VAULT.md#keys-in-bot-commands) does not run. The bot is told to call `request_approval` with the key names.
3. The call saves a card on the reply: a one-line summary, details and key names. One card per reply. Text that looks like a key or password is refused.
4. The bot ends its turn. **Approve** and **Dismiss** work once the reply has finished.
5. **Approve** posts the fixed line "Approved." in the chat and starts one new turn for the bot that asked. That turn may use the named keys. The bot's own wording is never posted as yours.
6. The grant is used up when that turn starts, even if the turn then fails. Ask again for another try.

### The approvals switch

**Settings → Ask me before bots post, schedule or use a key** is off by default. When on, three steps become cards instead of running:

- `postiz_post`
- `routine_create`
- `computer_run` with any key

The card shows the exact step. **Approve** runs that call as saved, with no new model turn. The card then shows done, failed or could not confirm. A helper cannot raise a card, so its held step is refused and reported back.

Other act steps still run at once with the switch on, including commands without keys, file writes, Gmail drafts, task changes and pausing a routine. While the switch is on, the briefing drops the spending line. Gated keys still need a tap.

### Pause all bots

**Settings → Pause all bots** stops scheduled routines until you switch it off. Chat still answers, and bots still have their tools there. Press **Stop** to end a turn that is running.

## Action trail and receipts

Each step is saved in `agent_actions` and shown under the reply as "Did N things". A step is done, failed or unconfirmed.

An act step writes its receipt before it starts: "Started …, not confirmed". The receipt is updated when the step returns. A crash in between leaves the unconfirmed line, shown as not having worked. A read is recorded after it returns. Web searches and fetches are recorded when they start.

A turn records at most 500 steps. Steps beyond that still run but are not recorded. The chat shows the last 80 and the totals.

## Teammates and slots

A bot messages a teammate only when the owner's own words say so (`handover.mjs`): "tell EVA to …", "have Rachel and Sales …", "@Rachel", "message the team", or a yes to a bot's "Want me to tell EVA to …?". Otherwise the turn has no `ask_teammate` tool. For a routine, its saved prompt is the owner's words. A written rule alone did not hold: asked for a plan, Claude still messaged three teammates. The exchange lives in the teammate's own direct chat: "Message from <bot>", with the words behind a click, then the teammate's answer. The owner's chat with the asking bot shows nothing of it, apart from "Asked <name>" in the list of steps, and the teammate's chat gets an unread dot. When both are in the group where the owner asked, it stays in the group. The teammate's turn runs while the asker waits, and its answer comes back as the tool result. The teammate does not see the asker's conversation. It keeps routines in its own chat, but cannot ask anyone else or raise a card. A bot the library isolates cannot be asked.

The owner's own message to a teammate never waits for work it does for another bot.

Claude Code reports `tool_progress` for every 30 seconds a step takes. The inspector in `providers.mjs` accepts it for a registered call. Rejecting it ended every Claude turn with a step over 30 seconds in build 57. One request has at most 10 jobs, the first turn included. If a teammate fails, the asker hears why and carries on.

Only a few tool turns run at once: `RGOS_AGENT_SLOTS`, 1 to 8, default 2. Others wait for a place. A bot waiting on a teammate lends its place and takes one back afterwards.

## Stop, failure and restart

**Stop** closes the turn's bridge and aborts the tool in progress. Anything already sent stays sent. Postiz items not yet sent are marked not sent.

If a model fails after any tool started, RGOS does not hand the request to another provider.

- A turn that began an act step is not retried or paused for **Resume**. It ends with a note, and the trail shows what it did. Send the request again to carry on.
- A turn that only looked things up can pause and resume as before.
- The next turn in the chat is told what a failed or stopped turn had already done, so it checks first.

After a worker restart, unfinished turns are paused with **Resume**, including turns that had acted. Helpers end with their asker and only the asker restarts. A resumed turn is told what it had already started and not to repeat it. That is an instruction to the model, so check the trail before resuming. A held step that was running during the restart shows "could not confirm" and is not run again.

## Limits

| Limit | Value |
| --- | --- |
| One model's run in a turn, waiting on teammates included | 45 minutes |
| Silence from the model client with no tool call in progress | 10 minutes |
| One scheduled routine run started late | 6 hours, later ones are marked missed |
| Recorded steps per reply | 500 |
| Steps shown per reply | 80 |
| Jobs per request | 10 |
| One command | 900 seconds at most, 120 by default |

If a model refuses or its reply cannot be read, the next model in the bot's order takes the turn, as long as no step that changes something has started. Looking things up does not count. After an act step the turn stops.

If the owner takes a model away from a bot while it works, its tools refuse to run further.

## How a bot writes while it works

The owner's December chats with the old team showed the difference he felt: those bots answered within a minute with one line about what they were starting, in about 7 of 10 jobs before the first tool, then sent short updates. `update_owner` gives a turn the same rhythm. Asked in words alone, ChatGPT wrote first in 1 of 13 turns, so the first tool call of a silent bot is held once and it is told to speak first. Each message is kept as an `agent_actions` row with tool `update`, shown as its own bubble above the answer, and left out of the list of steps. At most 12 per reply, 700 characters each, never with a key in it.

`agents/<slug>/PLAYBOOK.md` in the workspace holds what a bot learned from those chats: what the owner expects, how to answer, real examples, what he corrected. The first 7,000 characters go into every turn of that bot. Without the file the turn works as before.

A reply ends the turn, so three kinds are not the last word (`sendBack()` in `agents.mjs`):

- **A promise.** "Got it, I'll send them now", with nothing changed and nothing needed from the owner. It shows as an update, and the turn runs once more with the order to do it.
- **A claim that cannot be true.** "I answered all three directly", when no step that really ran used a key, an app, a teammate, a routine or a command that could have sent something (`outside.mjs`: anything but plain file work in full view counts as "could have"). The owner does not see it. The bot is sent back to correct it, and if it insists the answer ends with "RGOS: nothing was sent or posted from here during this reply." A command that might have reached something is never doubted and never run again for this.

- **An excuse.** "This workspace is read-only", without one step tried. ChatGPT's own program tells it that about a folder RGOS does not use. The bot is sent back to try the computer.

One second try per reply, remembered in `agent_settings` as `second:<messageId>` until the reply is finished. In about 90 replayed answers the check fired once, on the one that was made up.

Each turn also says which of the bot's routines are on, which are paused and which Vault keys exist, because old role files describe schedules and access that are gone.
