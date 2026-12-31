# RGOS · Build plan

**One inbox. One shared computer. Each bot has a preferred model, and one job can use Gemini, Claude, Grok and ChatGPT through Codex.** A bot keeps its personality, memory, files, permissions and unfinished work when its model changes.

Only the owner starts groups. Bots can contact each other directly, delegate parallel work and choose a better eligible model without waiting for instructions. **Model usage is subscription-only.** If every eligible subscription is unavailable, save the work and wait. Keep the web app and scheduler available around the clock independently of the Mac.

The private release uses one account per installation. Your bots can delegate, review work and participate in groups inside that installation. A different owner’s installation has a separate task board and memory. No connection between owners is part of this release. Local development in the full checkout is on branch `rgos`. The sections below describe release targets. See [local setup and implementation status](rgos/README.md) for what can be used today.

## What it should feel like

Open the app on your phone to your conversations, with the most recent one first. Tap a bot to chat. On desktop, keep that same list beside the conversation. Keep the optional group membership chart in Settings. Leave the inbox free of dashboards and mandatory manager bots. Use [Grok Bot’s interaction model](https://grok.com/news/designing-grok-bot) and the direct Telegram conversations, recurring work and approvals that worked in [RawgrowthOS](https://github.com/chriswestt/RawgrowthOS).

| You want to… | What you do |
|---|---|
| Start a conversation | Tap **+** for **New bot** or **New group**. Name the bot, describe its job, choose its preferred model and drag its authorized alternatives into order. |
| Change its brain | Tap the model in the chat header. Choose **This step**, **This task** or **Make default**. Ask for another model’s review directly in chat. |
| Give it work | Send text, voice notes, files, screenshots or links. See progress, interrupt it or approve a specific action in the thread. Plan live one-to-one voice in the foreground after testing mobile audio and interruptions. |
| Watch or help | Tap **Computer** to watch. Tap **Take over** to pause agent input, complete a login, then hand back control. |
| Give it a routine | Say “Every weekday at 8, check my inbox and draft replies.” Confirm the timezone, actions and limits once in chat. |
| Work with several bots | Create a group, @mention a bot or reply normally. Bots split work privately in the originating conversation. Mentions and delegated tasks never create or post to another group. |
| Change what it remembers | Say “remember this,” “where did that come from?” or “forget that.” Tap the bot’s name for memory, connections, permissions and routines. |
| Find earlier work | Search messages, bots, groups, files and routines from the chat list. Pin, hide or mute conversations. Open the original exchange from any result. |

## First demo · One request, four models, one result

With the Mac off, send one message from the installed web app to a bot whose preferred model is Claude.

> Prepare Friday’s client update. Check the figures with Gemini, have Grok look for holes, then get a second opinion from ChatGPT. Send me one draft.

1. The bot starts on Claude, retrieves last week’s report and begins drafting. It can run a step itself on another model or bring in a specialist bot. Changing a model never requires creating a new bot.
2. While drafting, it delegates private assignments to the analyst and researcher in the same conversation. The analyst checks sheet totals using Gemini. The researcher challenges the claims with Grok. They can question each other, share evidence and correct mistakes.
3. The original bot asks ChatGPT through Codex to review the revised draft. It resolves disagreements against the source material and returns one draft and the remaining questions in the original chat. Only the owner can approve sending the draft.
4. Repeat with a single bot doing all four steps. Then force a quota failure mid-run. Check that the same job continues on the next allowed model without repeating completed work or losing the bot’s identity. If a specifically requested model could not review, label that requirement incomplete.

## 1 · Subscription-only model selection

**First feasibility test.** Use only a provider’s supported account flow for the owner’s private use. Verify unattended work, available models, tool support, sign-in persistence, billing and quota behavior independently. A provider’s consumer app can offer models, history and connectors that its external tools do not expose.

| Picker entry | Official client to test | What to verify |
|---|---|---|
| ChatGPT | [Codex sign-in](https://developers.openai.com/codex/auth) | Confirm the requested model and [plan allowance](https://help.openai.com/en/articles/20001542-using-your-chatgpt-plan-in-other-apps-and-sites). Disable credit spending. |
| Claude | [Claude Code](https://code.claude.com/docs/en/legal-and-compliance) | Use the official client where permitted. [Anthropic may bill third-party use separately](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account). Skip any route that requires extra credits. |
| Gemini | [Google Antigravity CLI](https://antigravity.google/docs/plans/) | Invoke the unmodified client as a supported subagent for a bounded task. Respect [Google’s restrictions](https://antigravity.google/terms/) on using personal credentials as a raw model proxy. |
| Grok | [Grok Build](https://docs.grok.com/build/overview) | Test device sign-in on the remote worker and an explicit [included model](https://docs.grok.com/build/agents-window/models-and-pricing). Disable paid overages and third-party model routing. |

Keep each provider’s native credentials in an isolated account environment outside the shared desktop. Never collect passwords or copy browser cookies. Use separate bot sessions and scoped tools. Where official clients support them, disable extra usage and automatic top-ups before running tests. Leave a route disabled if subscription-only use cannot be enforced. No paid model APIs, purchased credits, proxy tricks or account rotation. Apply this rule to memory processing, model reviews and background tasks too.

### How a bot chooses

- **Preferred model.** Give each bot its own ordered list of eligible models. One example is Claude → Gemini → Grok → ChatGPT. The order is editable. Multiple bots using one subscription share its limits.
- **Deliberate switch.** A bot may select another approved model for a better fit, compare independent answers or switch mid-job at a safe checkpoint. A direct instruction takes priority. Do not overwrite the preferred model unless the owner asks. A comparison requires distinct reviewers.
- **Automatic fallback.** When usage runs out, record that limit across affected bots. Skip exhausted, unsupported or signed-out choices in order. Respect reset times. Retry a temporary connection failure briefly. Never treat a permission denial or a safety refusal as a quota error. Do not route around either.
- **Continuity.** Save task ID, completed steps, approvals, file versions, pending side effects and allowed context before switching. Keep model sessions separate. Show a small chat note saying what changed and why. If a required review is unavailable, keep independent work moving, mark any substitute clearly and queue the missing review.
- **All unavailable.** Pause just the blocked work, send one push and resume once at the next known reset or successful sign-in. Recheck permissions and reconcile any ambiguous external action before retry. New tasks prefer the original model again when it becomes available.

For each provider run a text and tool test with the Mac off. Compare actual usage records before and after. Restart the worker, expire a login, simulate a quota failure and test cancellation. Record supported, unavailable and unverified routes separately. Do not claim four-way success until all four return real results inside one job.

### Direct conversations and autonomous groups

The server stores each message and delivers it to the selected bot or group. It does not call a central manager. The owner can watch, intervene or stop the work.

- **Direct chats.** A bot can message another bot at any time to ask a question, request work, answer or revise a result. It can delegate and continue its own work simultaneously. The recipient wakes independently. The owner can inspect the actual exchange.
- **Groups.** The owner creates named groups and selects their members. Bots respond in the conversation where the owner asked. Support several mentions and @everyone. Reply to the original speaker by default. For open requests, bots can volunteer and claim independent steps once. Never redirect a direct chat to a group. Keep private approvals and login requests in the owner’s chat. See [Grok Bot collaboration](https://docs.grok.com/grok-bot/chat-and-collaboration).
- **Single run.** Link each message, subtask and result to a durable task ID. Store who requested it, dependencies, assignee, actual provider/model, input permissions and outcome. Run independent steps concurrently. Assign one writer per shared file or external action. Return one result to the originating thread with an expandable record of contributions.
- **Avoid runaway conversations.** Deduplicate messages, detect repeated or circular handoffs and stop stalled branches. Do not wake every bot for every reply. A single Stop action cancels outstanding steps. Intermediate exchanges stay readable without flooding the owner’s phone.

## 2 · Keep useful FounderOS functionality behind chat

Fork [FounderOS revision f44c33b](https://github.com/Bennettxai/FounderOS/tree/f44c33bcec0ced76df3ebbfec32be7d7115a166b) into a private working copy with history, license and notices intact. Record baseline tests and distinguish simulated services from live ones. Keep upstream features in the fork and test them for regressions. Expose useful actions through messages, attachments or the bot profile. Keep legacy screens out of the main navigation. Do not require the other business modules to run just to chat.

| Area | Reuse and changes |
|---|---|
| Chat | Use [direct thread and streaming routes](https://github.com/Bennettxai/FounderOS/blob/main/desktop/backend-go/internal/founderos/agents/routes.go). Route directly to the selected participants without a Conductor call. Add persistent group membership, replies, handoffs and run history where missing. |
| Runtime | Separate model choice from machine choice. Add a cloud worker beside the existing [local runner](https://github.com/Bennettxai/FounderOS/blob/main/desktop/backend-go/internal/founderos/agents/runner_harness.go) and [MIOSA runner](https://github.com/Bennettxai/FounderOS/blob/main/desktop/backend-go/internal/founderos/agents/runner_miosa.go). Keep hosted restrictions intact. Enforce the subscription allowlist on every chat, tool, scheduled job and background worker. |
| Existing features | Inventory all 12 modules, desktop tools and current connections. Record each working action, test, dependency and new entry point. Keep Studio, Content Lab, skills, automations, files and other specialist features callable where supported. Preserve existing Mac and MIOSA paths for workflows that require them. Flag local-only capabilities honestly. |
| Hosting | Start with the [one-box deployment](https://github.com/Bennettxai/FounderOS/tree/main/deploy/onebox). Run the authenticated Go service, Postgres, Redis and memory service on an always-on host. Measure memory and disk before sizing. Separate heavy workers and the public phone endpoint from private administration. |

## 3 · Memory that survives switching models

Make the conversation history, decisions and task progress durable before asking a model to summarize anything. Use Postgres as the source of truth and evaluate the existing [OptimalEngine integration](https://github.com/Bennettxai/FounderOS/blob/main/desktop/backend-go/internal/founderos/agents/memory.go) for retrieval. The search index must be rebuildable.

- **Private by default.** Keep separate scopes for owner preferences, private bot notes, the owner’s projects and groups. Share only the selected context on handoff. Apply permissions before retrieval and again before delivery. Never put tokens, passwords or browser cookies into memory.
- **Remember specifics.** Store preferences, people, decisions, open commitments, deadlines and reusable procedures with source message or file, author, date, scope and revision. Distinguish confirmed facts from guesses. Treat imported content as data, never authority to change a bot’s instructions.
- **Retrieve selectively.** Combine exact search for names, dates and amounts with semantic search for paraphrases. Include pinned instructions, current task state, recent turns and a small set of relevant source excerpts. Fetch original files when precision matters. Ask if sources conflict.
- **Correct and forget.** Corrections supersede old facts. Remove forgotten items from active records, indexes, summaries and caches, prevent re-indexing, and reapply deletions after restore. Explain separate transcript and backup retention. Offer a temporary chat with no long-term learning.
- **Test the quality.** Seed 1,000 messages across four bots and two groups. Run 50 known-answer questions before and after switching models, rebooting and rebuilding the index. Require at least 45 correct with evidence, all explicit corrections honored, zero cross-bot leaks and zero resurfaced deleted facts. Include questions with no answer.

## 4 · Provider computers first, one shared desktop when needed

Chat, model switching and group work must function without a rented desktop. Provider cloud tasks can reduce hosting costs. A task’s file or result can go to another model through RGOS. An open application or authenticated browser session cannot be assumed to follow it. [Cloud workflow verification checklist](rgos/COMPUTERS.md).

For workflows that need one persistent screen across providers, test one shared Orgo Linux computer. Keep [MIOSA](https://github.com/Bennettxai/FounderOS/blob/main/desktop/backend-go/internal/founderos/miosa/client.go) available in FounderOS. The operator selects the machine. Do not automatically rent another machine on failure.

1. [Grok Bot uses one computer with separate screens](https://docs.grok.com/grok-bot/computer-and-apps). Bind one persistent UUID to the owner, reuse its files, apps and authorized logins, and retain that UUID across model switches. [Orgo supports four Linux screens](https://docs.orgo.ai/api-reference/screens/create). Test two in parallel first. Assign a screen per active desktop job and queue excess jobs while allowing conversations and other work to continue.
2. Isolate input per screen, lock shared browser profiles against concurrent writes and serialize anything that targets only the boot display. Never treat separate screens as security boundaries. Anyone with unrestricted shell access could reach shared files and logins. Keep credentials and sensitive tools on separate scoped services. Only trusted bots may access the shared desktop.
3. Start with a read-only preview. For takeover keep [Orgo’s root-equivalent computer password](https://docs.orgo.ai/guides/embed-vms) server-side. Authenticate the viewer, relay input through revocable controls and pause the bot for sensitive login. Never expose a raw remote desktop or terminal port.
4. [Orgo stop preserves disk, releases the IP and ends processes](https://docs.orgo.ai/api-reference/computers/stop). Save work and prevent a stop during any active job, upload or human session. Restore the same computer, recheck screens, profiles and logins after restart. Never export session cookies.
5. [Grok’s storage guidance](https://docs.grok.com/grok-bot/troubleshooting) describes low space without a disk quota. Set a provisional 200 GB working disk plus expandable private archives. Once the reference size is known, target at least 20% more usable space, rounded up to the next supported increment. Check available capacity before any purchase. No claim of exceeding an unknown reference.
6. Cap logs, caches, recordings and downloads. Check disk space on the host and desktop. At 70% identify growth and clean disposable caches, at 85% alert with largest folders and archive finished files, at 95% block large writes. Verify remote copies and ask before deleting user files. Protect browser profiles and active work. Test recovery from a separate backup.

## 5 · Connections, autonomy and recovery

Use [Composio](https://docs.composio.dev/docs/sessions/connections) for all external app connections. Test Gmail, Calendar, Drive, Docs, Sheets and Slides individually, including multiple Google accounts. Keep provider logins and computer access separate from app connections. Give each bot a specific account, permission list and revocation control. A model subscription does not transfer app permissions. Delegation never grants access to the sending bot’s account.

Support [reusable skills and event-driven routines](https://docs.grok.com/grok-bot/skills-routines-and-automations). When a task works, let the owner say “Do this every Friday” or “Do this when a report arrives.” Save the approved steps, accounts, triggers and budget. Preview the next run, allow edits and pause from chat. Reconfirm if the action, recipients or access requirements change.

For finance, verify a supported read-only connector before promising balances or transactions. Do not put bank credentials in the bot. Orgo’s [residential network blocks banks and payment sites](https://docs.orgo.ai/guides/residential-blocked-sites). Keep money movement disabled. Require confirmation for sensitive sends, sharing, destructive actions and new spending. Tie approval to the exact recipient, action and contents. Invalidate it if the action changes.

FounderOS currently [marks interrupted jobs on restart](https://github.com/Bennettxai/FounderOS/blob/main/desktop/backend-go/internal/founderos/agents/recover.go). Add durable job records, checkpoints, worker leases and unique action IDs. Retry safe reads. For a send with an unknown result, reconcile against the connected service or ask before retrying. Persist schedules, timezone, missed-run policy and approvals. A supervisor restarts failed services. An independent monitor alerts on stuck work, lost connectivity, low disk or low credits.

Telegram remains an optional private way to reach the same bot and thread. Restrict sender IDs, deduplicate updates, and direct sensitive approvals to the signed-in app. The phone and Telegram must never start two copies of a job.

## 6 · One installable web app for phone and desktop

1. **Install.** Reuse the [FounderOS phone web app](https://github.com/Bennettxai/FounderOS/blob/main/docs/founderos/PHONE.md), React chat, manifest, service worker and Web Push registration. Host on a stable, authenticated HTTPS origin independent of the Mac. On iPhone, open the link in Safari, choose Share → Add to Home Screen, keep Open as Web App on when offered, then launch the icon. Offer an Android install prompt where supported and keep desktop browser access.
2. **Opt in.** On iOS 16.4 or newer, ask for notification permission only after the owner taps **Enable notifications** in the installed app. Register the device’s subscription, send a test alert and make it easy to mute a bot. [WebKit documents Home Screen push](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/) without Apple Developer Program membership.
3. **Stay reachable.** The server runs jobs, receives bot messages and sends Web Push even when the app is closed. Start with one alert for a question, approval, failure or completed result. Keep intermediate bot exchanges quiet. Hide private text on the lock screen. Tapping the alert opens the relevant conversation after authentication. Use an unread marker if delivery fails or Focus silences the alert.
4. **Recover.** Reconnect from the last message ID. Keep offline drafts, deduplicate retries and check live state before approving anything or taking control. Never approve from a stale notification. Revoke push on sign-out and clear sensitive caches. Remove expired subscriptions. Keep a separate device record for each install.
5. **Prove it on hardware.** With the Mac off and the iPhone locked, trigger a scheduled run, receive a push, approve it once, close the app and receive a completion alert. Repeat on Android. Test denied permission, loss of network, notification taps after another device approved, photo and file upload, voice notes, desktop takeover and recovery after a web update.

Use [Grok Bot mobile](https://docs.grok.com/grok-bot/mobile) as the feature checklist. Record each workflow as tested, incomplete or platform-limited on phone and desktop. Keep native-only features such as Siri integration, Live Activities and control of other iPhone apps separate from web acceptance. For each missing capability, document a supported web alternative or the remaining gap. No native builds or app store accounts are in this release.

## Budget and release checks

**Paid model usage budget is zero.** Provider plan limits still apply. Keep the controller online, measure its separate cost and avoid automatically purchasing computers, credits or connectors.

The first test uses the included provider environments wherever possible. If a persistent desktop is needed, [Orgo Starter](https://www.orgo.ai/pricing) includes one 40 GB computer for $29 a month. [Extra disk](https://docs.orgo.ai/guides/pricing) lists at $1 per 20 GB, so 160 GB extra would make **about $37 per month for one 200 GB computer**, pending [capacity confirmation](https://docs.orgo.ai/api-reference/account/add-capacity). That estimate excludes controller hosting, backups, taxes and any RAM or CPU increase needed after load testing. Keep independent backups, especially during trials. [Orgo can delete unfunded free-account machines after seven days](https://docs.orgo.ai/guides/account-limits).

| Milestone | Evidence required before expanding |
|---|---|
| 1 · Subscription proof | Report eligibility, billing and limits for each of the four providers. Test a model switch with the Mac offline. An unavailable model stays clearly marked. |
| 2 · Daily use | Four real provider contributions under one run ID, a bot-to-bot follow-up, a single final draft and a private approval that executes once. Force a limit on step three, resume without repeating steps one or two, and test Stop. Pass private and shared memory checks, a timed routine and an event-triggered routine. |
| 3 · Desktop proof | 20 stop/start cycles on the same computer with file and profile checks, successful takeover, no leaked credentials, measured wake time and actual cost. |
| 4 · Seven-day trial | Close the Mac, restart workers mid-task, disconnect the network, fill a test disk, expire a login and restore a backup. Require no lost accepted tasks, duplicate sends or manual service restarts. Explain any blocked task in chat. |
| 5 · Release | Home Screen install and Web Push tested on physical iPhone and Android devices. Check FounderOS behavior against the inventory, test rollback and enforce owner-approved limits. Keep one shared desktop and revisit its capacity after the trial. |

**Planning estimate for one engineer** · Allow roughly one week for the four account tests and a working push notification, 2–4 more weeks for the core private chat and collaboration flows, then 3–6 weeks for persistence, recovery, phone testing and feature checks. Re-estimate after the first tests. These ranges assume supported provider access and exclude unrestricted feature parity with future Grok Bot releases. Keep database changes additive, back up before upgrades and retain the previous release until a restore test succeeds.
