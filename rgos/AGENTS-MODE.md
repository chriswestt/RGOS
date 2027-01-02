# Bots with tools

A bot turn can now use tools. The bot looks things up, does the work and then answers. This page is the reference. The short version is in the [handoff](../RGOS-HANDOFF.md#bots-with-tools).

The setting is on by default. Set `RGOS_AGENT_TURNS=off` and restart to switch it all off.

## Which turns get tools

Only Claude and ChatGPT (the Codex CLI) can call tools. The turn's list must hold one of them, and fallback stays between those two. A bot whose list starts with Grok or Gemini runs its tool turn on the first Claude or ChatGPT in the list. It stays a text turn when both are signed out, or when the owner picked Grok or Gemini for that message.

Ordinary direct, group, teammate and routine turns qualify, **Run now** included. So do typed replies to question cards, messages with an imported excerpt and team board task turns. These stay text turns:

- webhook runs, `/brief` and `/browse` turns
- image questions, page edits, specialist teams, comparisons and dependent steps
- a review that combines returned work
- a turn that uses the owner's Mac (Noka)
- a bot with an isolated library, which only answers

A message that is only audio starts a turn whenever the bot computer is connected, also for a bot whose model has no tools: the words are [heard first](#hearing).

A text turn hands work to a teammate only when the owner's own words say so. Otherwise the reply says that teammate was not messaged.

## The tools

"Act" steps change something or may do so. "Read" steps look. A helper is a teammate who was asked during another bot's turn. A tool is listed only when its piece is installed and connected.

| Tool | Kind | Available |
| --- | --- | --- |
| `computer_run` | act | Bot computer connected |
| `file_read`, `file_list`, `file_search` | read | Bot computer connected |
| `file_write` | act | Bot computer connected |
| `file_send` | act | Bot computer connected. Puts a file of up to 4 GiB on the reply. See [Files](#files) |
| `transcribe` | read | Bot computer connected. Turns the sound in an audio or video file into text. See [Hearing](#hearing) |
| `browser_open`, `browser_look`, `browser_screenshot` | read | Bots' browser connected. See [The bots' browser](#the-bots-browser) |
| `browser_click`, `browser_type`, `browser_press`, `browser_choose`, `browser_upload`, `browser_download` | act | Bots' browser connected. A press that spends money waits for the owner's tap |
| `browser_save_key` | act | Bots' browser connected and Vault on. Saves a key shown on a page without the model reading it |
| `knowledge_search` | read | A reference library is set up. Direct chats, and helpers. The library's own reader and model rules still apply |
| `chat_search` | read | Always. A helper searches its own chat with the owner |
| `team_list` | read | Always |
| `team_status` | read | Not helpers. Every bot, and one bot's pinned instructions |
| `team_routines` | read | Not helpers. Every bot's routines with their last runs and answer |
| `routine_switch` | act | Not helpers. Any bot's routine off, and its own on. A teammate's on only when the owner's message asks for it |
| `routine_save` | act | Not helpers. Own routines by id. A teammate’s only when the owner’s words allow messaging it. Refused while the approvals switch is on |
| `bot_create`, `bot_update` | act | Not helpers. An update keeps what it leaves out |
| `bot_delete` | act | Not helpers. Only when the owner's message of this turn orders deleting that bot by name (`bot-orders.mjs`). Never itself |
| `update_owner` | read | Only on interactive turns. Helpers, routines, board assignments and approval follow-ups work silently |
| `chat_read` | read | The owner's chat with any teammate, any group chat (`chat`, by title), or older messages of this chat. `before` pages further back |
| `secret_save` | act | Adds a key under a new name. Replaces a saved one only when the owner's own message says to |
| `ask_teammate` | act | Not helpers |
| `tasks_list` | read | Team task board |
| `task_create`, `task_update` | act | Team task board |
| `apps_list`, `app_read` | read | Connected apps configured |
| `app_actions` | read | Connected apps configured. The actions of one app and their input fields. When the app has none that match, it [looks in the app's other connection](CONNECTED-APPS.md#bots-act-in-your-apps) |
| `app_act` | act | Connected apps configured. Sends, posts, books, updates or deletes. Spending that is not ad spend waits for the owner's tap |
| `gmail_draft` | act | Connected apps configured. Saves an unsent draft. Sending is `app_act` |
| `postiz_overview` | read | Postiz connected |
| `postiz_post` | act | Postiz connected. Draft, schedule, post now or delete, up to 20 items |
| `secrets_list` | read | Vault on. Key names and approval flags, and saved logins with their site and username. Never a password or key value |
| `routines_list` | read | Any chat. From a group it lists the bot's own chat |
| `routine_create` | act | Any chat. From a group the routine is set up, runs and reports in the bot's own chat with the owner |
| `routine_pause` | act | Not in group chats |
| `request_approval` | act | Not helpers |
| `mac_request` | act | A Mac is connected. Not helpers. The owner taps once and the [Mac run](COMPUTERS.md#your-own-mac) starts |

Web search comes from the client itself. Claude has web search and web fetch. Codex has web search. The toolbox also defines `web_read`, but a tool turn does not list it.

Only Claude and ChatGPT turns see these. Their client also gets nothing outside this list: see [tool turns](PROVIDERS.md#tool-turns).

## Files

- What the owner attaches is copied to `/workspace/inbox/<chat>/<message>/<name>` at the start of a tool turn. That covers the files on this message and on recent messages of the chat. A helper gets only the files of the message that started the request.
- One turn copies up to 100 files and 8 GiB. A file already on the computer is not copied again. The briefing names any file that could not be copied.
- A copy has two minutes, plus a second for every 5 MiB.
- A copy over 100 MB is removed from the bot computer after a week, unless a bot changed its size. A later turn brings it back. **Delete file** in the app removes the copy too.
- A message that is only files starts a turn, when the bot can run with tools and has a computer. The bot says what they are and does the next step.
- `file_send` puts a file of up to 4 GiB on the reply. The file is streamed, never held whole. One that holds a saved key, or looks like it holds a key or password, is refused. A file with zero bytes in it, such as a picture or video, is checked only for saved values and private keys.
- One message carries up to 8 GiB. All attachments together take up to 12 GiB, and a file over 25 MiB must leave 5 GiB free on the server.
- [Moving files](computer/README.md#moving-files) covers the computer's side.

## Messages sent while a bot works

In a direct agent chat, a plain follow-up goes to the same bot and task. A lone [voice note](#hearing) can join once transcribed. Messages sent before a worker starts go into its first prompt. A tool that is already running can finish and deliver updates in its result. A step already dispatched cannot be undone by a later message.

When the model is drafting without an active tool or prior action, RGOS groups rapid updates for 250 ms, cancels just the unfinished generation and revises the same reply. The worker keeps its place. If the provider finishes first, the worker checks for updates before publishing. It can carry an unpublished draft forward on the same provider with the record of work already done. A new model call can count against subscription usage.

Files, quoted replies, question cards, skills, imports, commands and model changes retain their own context. Comparisons, helpers, board assignments and webhooks keep their own workflows. A direct message can run alongside an automatic routine. Both still need an available worker.

**How it arrives.** Instructions delivered in a tool result have a fresh turn-specific code on every line. Ordinary tool results, pages and files cannot grant permission. Saved keys appear by name.

**A step that changes something is held.** It does not run. The bot gets the message instead and decides again. Changing steps stay held until the bot has shown it read the words: a call that comes after they were returned, with no other call running and at least a second of quiet. A web search in between holds one more changing step, once for each message. Read steps run and carry the message back.

**What it allows.** From delivery on it counts as his own words: it can name teammates, order a delete, switch on a routine or replace a key. A detail he adds or swaps leaves the rest allowed.

**What it calls off.** "Don't", "stop", "wait", "cancel", "never mind", a "no" that opens what he says and the like (`takesBack()` in `handover.mjs`) withdraw what the turn was allowed: teammates, his earlier orders and what a tap approved: gated keys and the browser. A refused step then quotes what he said. A second try or **Resume** does not bring them back. A resumed turn is told what he wrote since, also when the reply to that was stopped or failed, and holds its first changing step.

**When it cannot join.** A waiting message that may not join holds one changing step, unless it plainly adds ("also …", "and …", "… too") and calls nothing off. The bot reads what it says, and that it runs next. A message he cancelled or stopped before it was taken is never told as an order; if it called something off, that much still counts. A teammate doing the work hears everything he sends and holds its next changing step.

**Voice notes.** A changing step waits while the note is heard, up to two minutes. If it cannot be heard, changing steps are held and the note runs as its own turn.

**One reply answers both.** The later message gets no reply of its own. Taking either out of recall takes both. Later turns read both messages, then the reply.

**Recovery.** A failed turn releases unanswered updates for a separate reply. A retry can include them in its briefing. A server restart pauses unfinished work for review.

**In the chat.** Follow-ups appear as ordinary messages. Open a waiting message’s menu and choose **Cancel this message** to stop just that message. The option disappears once the bot gets it. **Stop** on the turn also stops what waits for it. After delivery, Stop stops both.

A turn that starts or resumes after he wrote more to the same bot is told those messages, what was answered and what was done, and not to do what he called off. It gets the newest 20, plus every older one that calls something off.

## Hearing

The bot computer turns speech into text with `rgos-transcribe` ([installed with it](computer/README.md#speech-to-text)).

**A voice note sent alone is the owner talking.** It must be recorded in the app (the recorder names it `Voice note.<ext>`, which is how the server knows it), have no typed text, and every file must be such a note (five at most). It is heard before the model runs, and its words count as typed: orders, teammate names, card answers, memory and later history.

**Other audio is material.** An uploaded recording, or audio sent with typed text, is heard the same way but gives no orders. Video is not heard automatically. The bot uses `transcribe`.

| Automatic hearing | Limit |
| --- | --- |
| Audio files on one message | 5 |
| Length of one file | 10 minutes |
| Time for one message's audio | 15 minutes |
| Model and language | `fast`, English |

Team names are passed to the transcriber as a hint. A transcript is saved (`attachment_transcripts`), so a file is heard once and later turns and `chat_read` show it. A failure is tried again after a minute. A longer file, or one that failed, is named to the bot, which can run `transcribe` itself. A bot the library isolates puts nothing on the team computer, so it cannot hear.

`transcribe` takes `path`, `language`, `from_seconds` and `seconds`. It uses the slower `best` model, detects the language and hears up to 90 minutes a call. It returns up to 40,000 characters, the paths of the full text and the timestamped text, and `next_from_seconds` when more is left. One call has 40 minutes; run again, it goes on from the finished ten-minute pieces.

## The bots' browser

A [separate service](computer/README.md#the-bots-browser) runs Chromium and stays signed in. Set `RGOS_WEB_SOCKET` for the worker. Without it there are no `browser_*` tools.

- One tab per bot, kept between turns. Four tabs open at most, each closed after 30 idle minutes. Sign-ins stay.
- A page comes back as its address, title, up to 12,000 characters of text and up to 150 things to press, each with a ref. `browser_look` with `more` gives the next part. A ref is refused once the page changed.
- Public web pages only.
- `browser_upload` and `browser_download` move files of up to 25 MB between the page and `/workspace`.
- A key shown on a page appears as a placeholder. `browser_save_key` puts it in the Vault by the same rules as `secret_save`.
- `browser_screenshot` saves a PNG with saved values blurred. No model can see it; it can be sent to the owner with `file_send`.
- Saved logins are typed [by name, on their own site](VAULT.md#saved-logins-in-the-browser). The bot never sees a password.
- A code a site texts or emails is asked for with a question card. The owner types it as his answer.
- A captcha, a passkey or a refused sign-in goes to `mac_request` when a Mac is connected. Otherwise the bot says what the page asks for.

### Money

The line is where money moves, not where a checkout begins. A press that pays, orders or confirms a spend that is not ad spend is not made. `web-spend.mjs` judges the real page: the control's words, its form's button, the address and the total shown. Words that pay or order wait. So does a plain confirm beside a total or on a payment page. "Checkout" and "Continue" through a cart that shows no total run at once. Clicks, uploads, downloads, list choices, Enter, Space, F5 and single characters are checked. Filling a box is not.

The owner gets a card that starts with the server's own reading, such as "Pay $32.39 on shop.com?", then the page's words: the button, the total lines, any later or recurring charge, the title. **Approve** starts a new turn, and one tap covers one purchase. A held press is covered when it is the exact press he approved (site, page, button, total), or when both the card and this press show a total that reads cleanly, in the same currency, this one no higher. A press with no readable total that is not the approved one gets a new card. The tap is used up before the press, by the first paying press that goes through; it is kept only when that press plainly moved the purchase on to a cart, checkout, review or payment page of the same site. It is given back only when the browser says for certain that nothing was pressed. After "The press was sent, but the page has not answered yet" the bot must look before pressing anything and must not repeat the order. A take-back from the owner withdraws the tap. The bot is told not to order anything twice. A teammate cannot raise a card, so it hands the step back.

Ad managers never wait. A browser pop-up question that mentions money is answered **Cancel**. With the [approvals switch](#the-approvals-switch) on, other presses wait too, and that tap covers one press of that button on that page. Links, tick boxes, radio buttons, list options, boxes, typing and reload do not wait.

The check reads words, so it misses some. The list is at the top of `web-spend.mjs` and in the [handoff](../RGOS-HANDOFF.md#added-with-build-72).

## Running the team

A bot can run the team itself. `team_status` shows every bot, and one bot's pinned instructions. `team_routines` shows every routine with its last runs and answer. `routine_switch` switches any routine off. It switches a teammate's routine on only when the owner's message of this turn names that teammate or the routine, or speaks of all routines. `routine_save` changes one of the bot's own routines, or sets up or changes a teammate's. `bot_create`, `bot_update` and `bot_delete` manage the bots themselves.

None of these messages a bot. A routine in a teammate's chat needs the owner's own words, the same as messaging that teammate. `bot_delete` needs the owner's order, by name, in the message of this turn. A pasted excerpt or an attached skill does not count as the owner's words. A team board task turn cannot message teammates, replace a key, delete a bot or switch on a teammate's routine. A bot cannot delete itself. A plain "Delete NAME" message still shows the **Delete** button before any model runs. Helpers have none of these tools.

## Other chats and keys

Nothing the owner told one bot is hidden from another. `chat_read` gives any bot the owner's chat with any teammate, any group chat, or earlier messages of its own. It returns the newest 20 by default and up to 100, with `contains` to narrow it and `before` to page further back. Long messages are cut. Messages the owner took out of recall stay out. Every turn tells the bot to read that chat before it asks the owner to repeat anything.

Keys never have to be pasted twice:

- A key pasted without a name is still saved. A login token (`eyJ….eyJ….…`) is always taken for a key. Any long token alone on its line is one when the bot's last message in that chat asked for a key as `NAME=`, and it is saved under that name (`askedIn()` in `secret-text.mjs`; the chat box and the server both pass it to `vault.absorb`).
- A bare key never replaces a saved one. If the asked name is taken it is saved as `PASTED_KEY`, `PASTED_KEY_2` and so on. Only a key written out as `NAME=value` replaces.
- A bare key sitting in an older message is saved the first time any bot reads that chat, under the same rules, and shown as `[NAME saved in Vault]`. No model reads the value.
- `secret_save` lets a bot add a key it created or found, under a new name. It replaces a saved key only when the owner's message of this turn names that key and says to replace, update, rotate or change it. Never in a helper or routine turn.

"Ask him" works: when the owner's message names nobody, a pronoun means the one teammate named in his newest earlier message here (three messages back at most, half an hour at most), or else the one teammate named in the bot's last reply. Two names mean nobody.

## Approvals

By default bots act at once and report. These wait for a tap.

### Spending and gated keys

1. The briefing tells the bot to call `request_approval` before any purchase, subscription, payout or refund that is not ad spend. Apart from app actions and gated keys, this rests on the model following it.
2. A command that names a [gated key](VAULT.md#keys-in-bot-commands) does not run. The bot is told to call `request_approval` with the key names.
3. The call saves a card on the reply: a one-line summary, details and key names. One card per reply. Text that looks like a key or password is refused.
4. **Approve** and **Decline** work on any still-open card once the reply finishes. A decision is accepted once. Declining records the refusal for that bot in this chat and never launches the requested action.
5. **Approve** starts one new turn for the bot that asked. That turn may use the named keys. The bot goes straight to work and reports the result. RGOS keeps the internal request with the card ID in its history so chat can omit the launch message.
6. An approved turn can begin alongside a different request, with priority for an available worker. The original card tracks the linked turn through completion, pause, stop or failure. It does not confirm that a purchase or other outside action succeeded. Check the bot’s reply for the result.

An `app_act` that spends money other than ad spend becomes a card by itself. [How spending is judged](CONNECTED-APPS.md#bots-act-in-your-apps).

So does a [press in the bots' browser](#money). Typing a gated key on a website gets a card that names the site. The tap covers that key on that site, for one turn.

### Using the Mac

Websites and ordinary sign-ins are done in the bots' browser when it is connected. The Mac is for what only it can do. `mac_request` puts the task on a card. A tap starts the Mac run with that exact task. RGOS keeps the “Use Noka to …” command internal.

### The approvals switch

**Settings → Ask me before bots post, schedule or use a key** is off by default. When on, these steps become cards instead of running:

- `app_act`, unless the action only reads
- `postiz_post`
- `routine_create`
- `computer_run` with any key
- a press in the [bots' browser](#money)

The card shows the exact step. **Approve** runs that call as saved, with no new model turn. The card then shows done, failed or could not confirm. A helper cannot raise a card, so its held step is refused and reported back.

`routine_save` is refused while the switch is on. Other act steps still run at once, including commands without keys, file writes, Gmail drafts, task changes and switching or pausing a routine. Spending and gated keys need a tap with the switch on or off.

### Pause all bots

**Settings → Pause all bots** stops scheduled routines until you switch it off. Chat still answers, and bots still have their tools there. Press **Stop** to end a turn that is running.

## Action trail and receipts

Each step is saved in `agent_actions` and shown under the reply as "Did N things". A step is done, failed or unconfirmed.

An act step writes its receipt before it starts: "Started …, not confirmed". The receipt is updated when the step returns. A crash in between leaves the unconfirmed line, shown as not having worked. A read is recorded after it returns. Web searches and fetches are recorded when they start.

A turn records at most 500 steps. Steps beyond that still run but are not recorded. The chat shows the last 80 and the totals.

## Teammates and slots

A bot messages a teammate only when the owner's own words say so (`handover.mjs`): "tell EVA to …", "have Rachel and Sales …", "@Rachel", "message the team", or a yes to a bot's "Want me to tell EVA to …?". Otherwise the turn has no `ask_teammate` tool. An order may open with a correction ("actually ask Rachel", "no wait, ask Rachel"), end with "first", repeat itself ("I said ask Rachel") or swap ("not Rachel, ask EVA"). A take-back, or a wait for his signal, gives no one. Only what he typed or said counts, never an attached skill or a pasted excerpt. For a routine, its saved prompt is the owner's words. A written rule alone did not hold: asked for a plan, Claude still messaged three teammates. The exchange lives in the teammate's own direct chat: "Message from <bot>", with the words behind a click, then the teammate's answer. The owner's chat with the asking bot shows nothing of it, apart from "Asked <name>" in the list of steps, and the teammate's chat gets an unread dot. When both are in the group where the owner asked, it stays in the group. The teammate's turn runs while the asker waits, and its answer comes back as the tool result. The teammate does not see the asker's conversation. It can search its own chat with the owner and the reference library. It keeps routines in its own chat, but cannot ask anyone else or raise a card. A bot the library isolates cannot be asked.

The owner's own message to a teammate never waits for work it does for another bot.

Claude Code reports `tool_progress` for every 30 seconds a step takes. The inspector in `providers.mjs` accepts it for a registered call. Rejecting it ended every Claude turn with a step over 30 seconds in build 57. One request has at most 25 jobs, the first turn included. If a teammate fails, the asker hears why and carries on.

The worker runs up to 6 jobs in parallel. Only a few of them can be tool turns: `RGOS_AGENT_SLOTS`, 1 to 8, default 2. Others wait for a place. A bot waiting on a teammate lends its place and takes one back afterwards.

## Stop, failure and restart

**Stop** closes the turn's bridge and aborts the tool in progress. Anything already sent stays sent. Postiz items not yet sent are marked not sent.

A model that refuses or fails hands the turn to the next model, unless a step that changes something has started. A usage limit, rate limit or sign-in failure after any tool started does not move to another model.

- A turn with tools that breaks off through no doing of his starts again by itself, in the same reply, up to twice (`carryOn`), after a short wait (`carryWait`). That covers a crash, a dropped connection, the time limit and a stream event the inspector turns down after a step has run. A refusal before any step is the model's answer and is not tried again. Teammates' turns are not started again: the asker hears that they could not finish.
- The new try runs in a new session and remembers nothing, so it is told in writing: how many steps it took, the updates he has read, and which steps that change something finished, were cut off with no word on how they ended, or reported a failure. Messages he sent meanwhile go in the same way.
- When that did not help, or the cause is a usage limit, a rate limit or a model switched off, a turn that changed something pauses with **Resume**. Resume carries on in the same reply from the same list. A turn that changed nothing pauses or ends as before.
- A scheduled run that changed something ends instead of pausing, so the next run is not held up. So does a Team task.
- The next turn in the chat is told what a failed, stopped or paused turn had already done, so it checks first. Once it has answered, the paused reply says the next reply took it over and no longer offers Resume. While that turn works, Resume on the paused reply is refused. Only that bot's reply is handed on, not another bot's in the same request.
- An approval the broken try never used stays good for the next try. Once a step that changes something has started, it may have been used: the next try is told so and asks again.

After a worker restart, unfinished turns are paused with **Resume**, including turns that had acted. A scheduled run that had acted ends. Helpers end with their asker and only the asker restarts. A resumed turn is told what it had already started and not to repeat it. That is an instruction to the model, so check the trail before resuming. A held step that was running during the restart shows "could not confirm" and is not run again. What he [called off](#messages-sent-while-a-bot-works) stays off. A turn taken up again waits while a later turn of the same bot in that chat is still working.

Claude Code shrinks what it remembers on a long turn and writes itself a summary. That arrives on the stream as a `user` event with plain text. The inspector in `providers.mjs` accepts it. Rejecting it ended every Claude turn long enough to be compacted, after all its steps. Codex compacts without a word on the stream.

## Limits

| Limit | Value |
| --- | --- |
| One model's run in a turn, waiting on teammates included | 45 minutes |
| Silence from the model client with no tool call in progress | 10 minutes |
| One scheduled routine run started late | 6 hours, later ones are marked missed |
| Recorded steps per reply | 500 |
| Steps shown per reply | 80 |
| Jobs per request | 25 |
| Jobs in parallel | 6 |
| One command | 2,400 seconds at most, 600 by default |
| Commands at once on the bot computer | 8 |
| Files copied for one turn | 100 files, 8 GiB |
| One file, attached or sent back | 4 GiB |
| One message's files | 100 files, 8 GiB |
| All attachments together | 12 GiB, leaving 5 GiB free |
| One `transcribe` call | 90 minutes of sound, 40,000 characters returned, 40 minutes to run |
| Waiting to hear a voice note sent mid-turn | 2 minutes |
| Browser tabs open | 4, one per bot, closed after 30 idle minutes |
| One browser step | 70 seconds, a download 120 |
| Browser upload or download | 25 MB |
| A bot's standing rules, and its playbook | 20,000 characters each |

If a model refuses or its reply cannot be read, the next model in the bot's order takes the turn, as long as no step that changes something has started. Looking things up does not count. After an act step the turn stops.

If the owner takes a model away from a bot while it works, its tools refuse to run further.

## How a bot writes while it works

Routines, board assignments and approval follow-ups skip progress messages and give the result in the final reply. A bot managing routines can use the routine tools directly. Each confirmed change shows the routine title under the answer, even if the owner later renames it. A step awaiting approval gets a receipt only once the change succeeds.

The owner's December chats with the old team showed the difference he felt: those bots answered within a minute with one line about what they were starting, in about 7 of 10 jobs before the first tool, then sent short updates. `update_owner` gives a turn the same rhythm. Asked in words alone, ChatGPT wrote first in 1 of 13 turns, so the first tool call of a silent bot is held once and it is told to speak first. Each message is kept as an `agent_actions` row with tool `update`, shown as its own bubble above the answer, and left out of the list of steps. At most 12 per reply, 700 characters each, never with a key in it.

`agents/<slug>/PLAYBOOK.md` in the workspace holds what a bot learned from those chats: what the owner expects, how to answer, real examples, what he corrected. The first 20,000 characters go into every turn of that bot. Without the file the turn works as before. The rules the owner gave a bot, kept in its `MEMORY.md`, go in the same way, up to 20,000 characters.

A reply ends the turn, so three kinds are not the last word (`sendBack()` in `agents.mjs`). A promise is let stand when he told the bot mid-turn to hold back:

- **A promise.** "Got it, I'll send them now", with nothing changed and nothing needed from the owner. It shows as an update, and the turn runs once more with the order to do it.
- **A claim that cannot be true.** "I answered all three directly", when no step that really ran used a key, an app, a teammate, a routine or a command that could have sent something (`outside.mjs`: anything but plain file work in full view counts as "could have"). The owner does not see it. The bot is sent back to correct it, and if it insists the answer ends with "RGOS: nothing was sent or posted from here during this reply." A command that might have reached something is never doubted and never run again for this.

- **An excuse.** "This workspace is read-only", without one step tried. ChatGPT's own program tells it that about a folder RGOS does not use. The bot is sent back to try the computer.

One second try per reply, remembered in `agent_settings` as `second:<messageId>` until the reply is finished. In about 90 replayed answers the check fired once, on the one that was made up.

Each turn also says which of the bot's routines are on, which are paused and which Vault keys exist, because old role files describe schedules and access that are gone.

## Group conversations

RGOS picks one lead locally for an unaddressed message. The selection uses the request, group title, members’ names, shared roles and profile keywords. Short follow-ups favor the previous speaker. Only the selected bot receives its private instructions. Group prompts identify the group, participants and assignments.

Use **@Name** for a single reply, name several members for separate assignments, or type **@everyone** for an explicit broadcast. Typing **@** in a direct chat references a teammate without creating a group.

For a concrete team assignment, a lead can ask other members of the same group for specific parts of the work. Those requests and replies stay in the group. Helpers cannot delegate again or publish. Drafts and internal handoffs do not approve publishing.
