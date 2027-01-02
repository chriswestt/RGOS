# RGOS · Private chat

Each owner has a separate installation. Your bots work together in groups and on [private tasks](TEAM-TASKS.md). A paired phone uses the same installation. [Mac app](mac/README.md) · [iPhone setup](PHONE.md) · [Build handoff](../RGOS-HANDOFF.md) · [Build plan](../RGOS-PLAN.md) · [Subscription setup](PROVIDERS.md) · [Which computers can we use?](COMPUTERS.md)

**Open [RGOS on this Mac](http://127.0.0.1:4317)** while the server is running. After a [Mac installation](mac/README.md), double-click **RGOS.app** on the Desktop and use **RGOS** in the menu bar to restart or quit. For source development, use **Open RGOS.command** in the project root or run `npm start` inside `rgos`. The local version stops when the process stops or the Mac sleeps.

### Build 34 · MVP

Load up to 240 lines from text or Markdown files in **Settings → Bots → Import memory**. Review each batch separately. Voice review keeps unsent edits across app switches. **Launch checks** tests support for recording and speech recognition separately. Refreshing a local app search keeps it local.

### Build 32

Open **Settings → Bots → Import memory** to [load reviewed notes](MEMORY.md). Video Studio and scene generation are deferred. Existing files and saved data remain untouched.

### Build 31

**Disconnect a lost device.** When signed in to a private HTTPS host, open **Settings → Account → Signed-in devices**. Review one browser or sign out every other login in the list. Your current device stays connected. [Session and alert behavior](PHONE.md#signed-in-devices) · [Local load check](hosting/README.md#exercise-the-worker-locally)

### Build 30

**Get a bot reply when something happens.** Choose **Chat tools → Routines → New webhook** in a bot’s chat. Approve the instructions and models, then connect a private sender or a signed Composio trigger. [Setup and limits](WEBHOOKS.md)

### Build 29

**Keep an encrypted backup.** In the Mac menu choose **RGOS → Private host → Create encrypted backup…**. Verify it and restore a copy into a new folder with routines paused. [Recovery steps and limits](BACKUPS.md) · [Optional nightly backups on Linux](hosting/backups.md)

### Build 28

**Bring your preferences to selected bots.** Open **Settings → Bots → Import memory** on a Mac or phone. Paste notes from ChatGPT, Claude, Gemini, Grok or another assistant. Edit the facts, check who can use them and approve once. [How imports, recall and exclusions work](MEMORY.md#import-notes-from-another-assistant)

### Build 27

**Ask one question by phone or bring a silent note-taker to a meeting.** Open **Chat tools → Calls and meetings** in a direct chat. You review the destination and approve each request. Check status, stop the session and edit available notes before sending anything to a bot. [Connections, charges and limits](CONNECTED-APPS.md#calls-and-meetings)

### Build 26

**Open Computer** to see live server status. In a direct chat select **Bot computer** to see the same host and web reader availability.

### Build 25

**Bring app content into a chat.** In a direct chat, try “Check my Gmail for the latest estimate.” The composer can offer **Add from Gmail**, or a bot can ask you to **Review Gmail**. Choose the read button to fetch results. Pick one or several, remove private details and select **Add to draft**. Check the text before sending. An empty draft opened from a bot’s request links back to the original task. You can remove that link or discard the draft. [Supported apps and permissions](CONNECTED-APPS.md)

### Build 24

**One Mac window.** Open **RGOS.app** to use chat without launching Chrome. Reopening brings back the same window. A notification can jump to the matching reply and keep unsent work intact. Choose **Settings → General → Notifications → Manage alerts** on the app’s own worker. Click **Open in Default Browser** in the Mac menu to use existing browser-only drafts or photos. [Switch from the previous Mac launcher](mac/README.md#changing-from-the-browser-launcher)

### Build 23

- **Message actions.** Click, right-click or tap a bubble to react, reply, copy or read aloud. For additional tools, Shift-click or choose **Chat tools → Message tools** and select a message.
- **Read several files.** Attach documents, choose **Review documents**, and select or edit excerpts before **Add to draft**. Text, code, text-based PDFs and DOCX are read on this device. Review the warnings for omitted or truncated content. The combined text must fit your draft. The originals stay attached. Remove any you do not want saved with your message, especially after redacting an excerpt.
- **Check a notification.** With alerts enabled, open **Settings → General → Check a bot alert**. Pick a bot and choose **Send bot test**. Tap the notification to verify that it opens the right chat. The Mac menu bar also has **Mac task alerts → Test recent chat**. Device mutes and name preferences apply.

### Build 22

- **Live replies.** Open **Task activity** to preview supported replies. Only the completed response enters chat history. Type **stop** or **cancel** while a single task is running. For multiple tasks or a multi-step plan, choose the task in **Current tasks**. Replying to a question, quoting, attaching a file and addressing a specific bot keep their regular send behavior.
- **Bot voices.** Select the bot name → **Overview → Voice chat**. Pick a local voice, adjust its speed and use **Preview**. Calls and Read aloud use that bot’s voice on this device, including when you read its replies in a group. The reader only uses voices the browser reports as local. [Voice and recording](VOICE.md)
- **Image gallery.** Tap an image in chat to browse that conversation’s images. Swipe between images, use arrow keys, select a nearby thumbnail or jump to a number. Zoom and drag to inspect small text. From **Chat files** you can browse the current filtered results and download the original.
- **Bot templates.** Choose **Bot settings → Export template** to download an unencrypted JSON file. Review the name, title, icon, color and model order. Instructions require separate consent on export and import. Check free text for private information before sharing. Photos and custom robots become initials. Accounts, chat history, memory, skills and schedules stay out of the file. Open **New bot → Import template** to review a file up to 32 KiB, fill the form and choose **Create bot**. A template never connects two installations.

### Build 21

- Select the portrait in **New bot** or **Bot settings**. Choose one of 14 bot silhouettes and 11 colors. **Set avatar** applies it to the open form. Finish with **Create bot** or **Save changes**. **Cancel** leaves the previous avatar in place. **Reset** previews initials. **More styles** opens emblems, frames, photos and the robot designer. The sender bubble follows the bot color.
- Under **Group details → Edit group profile**, rename a group, choose its own bot shape and color, or restore the member mosaic. These changes reach your other paired devices. A device’s custom group color still takes priority. Group membership stays the same.

- **Pages** opens a bot’s reply beside the chat or full screen on a phone. Use the page card, **Message actions → Open as page** or **Details → Library → Pages**. The arrow on the card shows the reply inline. Drag the left edge of the page or focus the divider and use the arrow keys to resize. Double-click the divider to reset it. **Expand page** fills the window and **Show beside chat** restores the split. A private link opens the original reply on this installation. Replies normally appear inline. Requested deliverables and replies of at least 4,000 characters can appear as cards. Ask for an inline reply to keep a long response in chat. Other pages you open stay in the Library for this tab.
- **Ask for edits** sends your change and the selected section or full reply to the original bot. That request uses the bot’s profile and eligible subscriptions. It skips other chat history, additional bots and memory lookups. Compare with **Show original**, then keep or discard. Both messages stay in chat. Keep working during the edit and reopen the page to review it. **Save** keeps a version under **Chat tools → Documents**. Unsaved page changes last until the tab reloads or closes. Copy or download Markdown, or print to PDF.
- In **New bot** or **Bot settings**, open **Edit avatar → Generate** on a supported Mac. Describe a portrait, choose **Create image**, keep the Apple Image Playground window visible, then adjust the crop. Choose **Use image** or **Discard**. The portrait starts on this device. Enable sync separately if you want your paired devices to see the crop. The photo picker and robot designer work without the image generator.
- Select the group name, then **Members → Notifications**, or select the group avatar and **Group notifications**. **Summary** gives one completion alert. **By bot** lets you choose **All**, **Only me** for replies to your requests, or **Mute** for each member. A tap opens the reply. Pauses and errors keep a single group alert. Each device still controls whether it receives alerts, mutes a chat or displays names.

### Build 20

- Open **Settings → General** for usage percentages and reset times when the connected client reports them. Select the refresh icon to check one provider. [Supported usage displays](PROVIDERS.md#subscription-usage) vary by client.

- Select **Find settings** or press ⌘F or Ctrl+F inside Settings to search for a control. Choose a result to jump to its section.
- The composer **+** offers **Attach files**, **Point in chat** for a message or passage, and **Teach a task** to save a reusable skill from your draft. Other commands live under **Chat tools** in the header.
- See [private hosting](hosting/README.md) for the optional always-on setup and the [Mac guide](mac/README.md) for launch at login.

### Connecting accounts

On this Mac, open [ChatGPT](http://127.0.0.1:4317/?connect=chatgpt) or [Claude](http://127.0.0.1:4317/?connect=claude). Check your plan and extra spending controls, then select **Connect ChatGPT** or **Connect Claude Code**. Finish the provider’s browser prompt. RGOS verifies sign-in automatically without sending a chat message.

[Apps via Composio](http://127.0.0.1:4317/?connect=integrations) lets you search 2,623 apps before adding a key. **Set up Composio** opens the Mac Keychain setup window. Connecting an account and [reading its data](CONNECTED-APPS.md) are separate steps.

### Build 16

1. **Create a specialist.** Under **New bot → Choose a role**, pick an editable job description, or start from a custom one. The twelve roles include CEO, CMO, CTO, COO, CFO and Content strategist. Review instructions before saving. All bots are peers.
2. **Ask several bots.** Choose **Chat tools → Ask specialists** in a direct chat. Select up to four peers and review the brief and models. Each peer works independently and replies in the same chat. The original bot combines their responses in your chat. The current draft stays intact. Only the approved brief and each bot’s own instructions are used for the individual reviews. The final bot receives the independent answers, each limited to 8,000 characters. A new review needs another explicit request.
3. **Check the [bot computer](COMPUTERS.md).** Confirm the server is online and has enough memory and storage.
4. **Check bot assignments.** Open **Chat tools → Team tasks**. Choose **Bots** to group assignments by bot or **Projects** to see related work. Enable **Warn me about duplicate work while I type** to compare direct chat drafts with recent tasks in this tab. Matching is local.
5. **Check memory.** Use **Message actions → Chat memory sources** for the recent messages, matches and references used in a new answer. **Chat tools → Chat memory** lets you review prior requests, exclude exchanges and prepare notes or corrections. The app never claims a durable save without a connected engine receipt.
7. **Work with a file or meeting.** Use **Chat tools → Documents** for private versions and **Chat tools → Add from apps** for selected meeting transcripts, summaries or creator account excerpts. Use **Draft for Slack** on an answer to prepare a local message, or the separate Gmail approval to save an unsent draft. Sending happens in the destination app.
8. **Check this setup.** Open **Settings → General** for launch checks and next steps. Sign-in, private networking and sharing still require owner setup. Keep this single-owner build on a private network. It has no multi-tenant public hosting or subscription redistribution.

### Work in chat

- **Answer questions.** A bot can group up to five questions. Choose one or more options where allowed, skip an optional question or write your own answer. **Later** keeps the question in chat. In a direct chat, an ordinary message can answer the latest eligible card for that bot. Short labels and numbers work directly. The bot can recognize a clear custom answer in its normal reply. If you move on or the answer is unclear, the card stays available with a reminder. For precision, use **Send answers** on the card. Once answered, the bot carries out your original request.
- **Use a saved process.** Open **Chat tools → Skills** in any chat. Create a private skill, adapt one of four built-in examples or use **Message actions → Save as skill**. Write a specific name and explain when to use it. **Using skill** appears for a clear private match in an ordinary short draft. Tap it to read the instructions, or tap the × to omit them for this message. Send adds the instructions to the visible request. An applied skill follows the same history and recall rules as anything else you send. There is no extra model call for selection. Built-in examples require manual selection. Quoted replies, comparisons, routines and reviewed image requests have separate rules and do not automatically add instructions.
- **Manage your library.** All bots and paired devices on the same installation can use your skills. Archive to stop future matching. Restore under **Archived**. A private library holds 100 entries including archived items, up to 12,000 characters per instruction body and 256 KiB of text in total. Keep secrets out of skills. Review instructions from outside sources before saving them.
- **Follow progress.** Three dots beside a bot mean it is working. Tap them for task activity, including the draft reply when available. A short status can appear for longer steps or a model switch. A progress label describes worker activity. It cannot predict how long an external service will take or display a model’s private reasoning.
- **[Call a bot or leave a voice note](VOICE.md).** Tap the phone in a direct chat and choose **Start call**. Tap the microphone to dictate directly into a draft, or choose **Record voice note** in chat tools to attach audio. With a bot computer, a note sent alone [counts as your message](VOICE.md#what-a-bot-does-with-a-voice-note). On smaller screens the controls sit below the text field.
- **[Coordinate team tasks](TEAM-TASKS.md).** Open **Chat tools → Team tasks** to check for duplicates, claim work, assign your current bot and verify results. **Review with bot** prepares a project snapshot for your draft. The board stays on this installation. A paired phone uses its Mac owner’s identity.
- **Appearance.** Choose light, dark or system in **Settings → General**. Outgoing bubbles and Send use the chat’s bot color. The general accent controls other interface highlights. Groups start with the first member’s color and can have their own local override. The text color adjusts for contrast.

### Connect directly

- **[Connect apps](http://127.0.0.1:4317/?connect=apps)** shows each official client and connection status. For ChatGPT or Claude on a Mac, use the browser flow above. For other clients, follow [the setup instructions](PROVIDERS.md#connect-in-the-app). No chat request runs as part of setup. **Check sign-in** or **Check again** refreshes the selected client on this Mac. Configured connections show the chosen model ID or official client default. The last recorded chat attempt and current login are separate signals. Neither can confirm the remaining allowance or billing settings.
- **[Shared computer](http://127.0.0.1:4317/?connect=computer)** shows the worker host for all bots.
- Use **⌘K** or **Ctrl+K** to find chats and actions. Use **⌘,** to open Settings. Tap the name above the conversation to change a bot’s color or model order. The model menu in the composer changes just one message.

### Connected apps

The Composio directory shows which apps support excerpts, Gmail drafts, calls, meeting attendance or sign-in alone. A directory sign-in does not establish access to specific content. On supported readers, **Check connection** checks for a single active private account and flags missing, disabled, multiple or mismatched accounts without fetching your items. Inside **Add from apps**, connect the selected app and return to its reader. RGOS keeps your query while the reader remains open. Previously read results clear when opening setup. Review the account and request a fresh read before inserting an excerpt.


Use **RGOS → Connect Composio…** in the Mac menu bar or set both Composio variables in the worker environment. A stable, private user ID scopes the owner in a single Composio project. [Set up Composio](mac/README.md#optional-composio-setup), then open [Apps via Composio](http://127.0.0.1:4317/?connect=integrations). Search the directory, open the hosted sign-in, check the requested scopes and return to verify the account. Revoke access through the provider and Composio. Removing local configuration alone leaves upstream permissions intact.

- The app directory uses [Composio sessions and connections](https://docs.composio.dev/docs/sessions/connections). Opening the directory checks connection status. Content previews and Gmail mailbox checks require a separate request. Every read is bound to one verified owner account in a dedicated session. Review provider permissions, data handling and Composio usage costs before connecting.
- Choose **Chat tools → Add from apps** in chat. [Twenty-one readers](CONNECTED-APPS.md) cover six creator tools, three meeting tools, a linked Slack message, a Notion page, a GitHub issue or pull request, a Linear issue, an Asana task, a Trello card, Gmail metadata and snippets, upcoming primary calendar events, Drive names and links, first-tab Docs paragraphs, the first sheet’s A1 through Z50 and Slides text. For Docs, Sheets or Slides paste a Google file URL or ID. Other directory entries have no reader, but bots can act in them once connected.
- Review and redact the excerpt. **Add to draft** inserts labeled plain text. It reaches permitted models after you send. Treat external content as untrusted. A link or snippet may contain private information. Imported mentions inside the labeled block cannot automatically address more members.
- On a completed answer in a direct chat, choose **Message actions → Create Gmail draft**. Edit the text and subject, check the mailbox and recipient, then approve **Save Gmail draft**. The action creates one unsent copy in Gmail. [Review limits and interrupted saves](CONNECTED-APPS.md#save-a-gmail-draft).
- The host keeps the project key and internal account identifiers out of the client. [Proxy requests](https://docs.composio.dev/reference/api-reference/tool-router/postToolRouterSessionBySessionIdProxyExecute) allow the selected reads, approved Gmail drafts and the fixed operations for [calls and meetings](CONNECTED-APPS.md#calls-and-meetings). The browser and models cannot supply a method or endpoint.
- In a [turn with tools](AGENTS-MODE.md) bots also act in connected apps: they find an action with `app_actions` and run it with `app_act`, such as sending email or booking an event. Only spending that is not ad spend waits for your tap, unless you switch on approval for every change. [How it works](CONNECTED-APPS.md#bots-act-in-your-apps).

### Try it

1. Create a bot, give it instructions and move its preferred provider to the top. Disable any provider that should never see this bot's messages. Tap the model beside Send to override one message.
2. Type **@** to find a teammate. Group chats normally get one reply based on the request and the members’ roles. Tag one person, give several members named assignments, or use **@everyone** for the whole group. A reply to a bot goes back to that bot unless you select another recipient. Only you create groups. Mentions, private assignments and specialist reviews stay in the conversation where you asked. A delegated bot receives its assignment without access to the original chat history.
3. With verified subscriptions, try “Draft a launch announcement. Ask Gemini to check clarity, Grok to challenge the claims, then ChatGPT to give me a single final version.” The bot decides whether to use multiple steps. A completed sequence shows the providers that contributed. A substitute is explicitly marked.
4. **With no verified providers, messages pause.** Connect a supported account in **Connect apps**, then tap **Resume**. App-managed changes apply immediately. There are no canned replies or paid API routes in the app.

### Compare answers

Open the model menu beside the message field and choose **Compare models**. In a group, choose one recipient first. Select two to four models permitted for that bot. Each gets your text and eligible context independently. Optional synthesis sends those answers to a selected model for one additional request. The writer receives up to 32,000 characters of returned text, divided equally. Subscription allowances apply to each call. The comparison applies to this message only.

Open **Compare answers** on the question to see the results together, or switch between them on a narrow screen. Copy an answer, jump to it in chat or open it in the writing canvas. If a subscription is unavailable, the affected job pauses. Check access and use **Resume**. Completed answers stay in place. There is no substitute model in comparison mode. Access changes can block further work or reuse. A stopped or incomplete comparison remains visible in the chat but is left out of automatic context.

### Daily use

- **Chat details.** Select a bot or group name at the top of chat for its overview, activity and library. Groups also show members. Drag the edge to resize it on a wide screen. The avatar opens bot settings or group members. Routines show up to five recent runs, with links to the actual request or reply when available.
- **Delete a bot from the roster.** Choose **Delete bot** in a direct chat’s **…** menu or in **Bot settings**, then confirm the name. Finish or stop active and paused work first. You can also ask another bot “Can you delete Helper bot?” and choose **Delete Helper** in the reply. This removes the named bot and its direct chat from the roster on all devices, removes its group memberships and stops its routines. Previous group messages keep their authors. The operation does not erase historical data or backups.
- **Resize the sidebar.** Drag its right edge to widen the chat list or pull it back to icons. Drag it open again, or use the sidebar button to restore your last width. Double-click the edge to reset the width.
- **Organize chats.** Right-click a chat or hold it on a touch screen. Choose **Hide from sidebar**, **Unhide**, pin, move or mark unread. Hidden Bots keeps its entries and restores their placement. Hiding and manual unread markers are local to that browser. Background work and alerts continue. There is no permanent main bot.
- **Find and switch.** Use ⌘F to search this chat, ⌘Shift F to search all chats and ⌘K to jump. Use ⌘/ to see more keyboard shortcuts, with Ctrl on other platforms. Some key combinations belong to the browser. Use the app menus if a shortcut is reserved.
- **Read and react.** Click a matching bot name or @mention to open that bot. Use **Message actions → React** or select an emoji below a message to add or remove your reaction. Reactions do not enter model prompts. Replies support highlighted code, math and previews for a subset of Mermaid diagrams. Source remains available. Recognized Google document links keep the destination review. **Settings → General → Render Markdown in composer** enables a local preview.
- **About** under **Settings → General** shows the build number. When a web update is ready, a blue cloud appears beside **Connect apps**. Click it to update, or let RGOS reload when the window is idle and your work is saved. Updating the installed Mac app is a separate step.
- **Message actions → Quote a passage** lets you select part of the original text, including Markdown. Check the preview before adding it. You can adjust the selection above your draft. The limit is 4,000 UTF-16 code units. The message keeps a link and offsets. A quote follows the same access checks as a full reply. Earlier conversation can still supply other permitted context.
- **New section** and **Manage sections** organize chats. Open **Chat actions → Move to section** to file a conversation. Names, placement and collapsed sections stay in the current browser. The settings sync across tabs. Renaming or removing a section leaves the conversations intact.
- The optional **Role title** on a bot appears in the roster and team chart. Search for a title in **Settings → Bots**. Put behavioral instructions in the instructions field. The optional sharing checkbox permits a title in handoff rosters only when every potential receiving model is allowed for the source bot. Older titles start private. A title or reporting line grants no privileges.


- **Message actions → Open in canvas** opens a copy of a completed message. Edit Markdown with a formatted preview, undo, redo, find and replace. Save explicitly to this chat’s private Documents library, reopen earlier versions, or download Markdown, plain text or editable plain prose as RTF. Use Save a copy if another session changed the document. You can also copy, append to the composer or attach a file. The source stays intact. Canvas edits kept in the tab expire on refresh or sign-out.
- Unsent chat text, reply references and attachments are [kept on this device](#recover-a-draft) without any setup. **Settings → General → Keep drafts on this device** is the place to stop that and erase the copies.

- **New bot** offers quick starts and a full role picker. Choose from 25 emblems and 12 shapes, customize one of ten robot presets or crop an image. The shapes are Circle, Rounded, Hexagon, Arch, Crest, Flower, Tile, Octagon, Leaf, Pebble, Bubble and Burst. You can edit the robot locally without a subscription. With a verified model, describe a robot under **Edit avatar** and preview it before saving. The model chooses visual features. The browser draws the mascot locally. Use **Sync avatar** to share an icon, shape and color across your devices. New photos and generated robot images start local, as do existing local overrides. Choosing to sync one sends a 96 × 96 cropped thumbnail to your own host. New robot avatars also keep seven editable part choices. To change them, open **Edit avatar → More styles → Design → Edit current robot**. Replacing a robot with a photo or emblem clears those choices. Earlier flattened avatars remain images. The description used to design the robot is not part of the saved avatar. Other devices with a local override keep it until you choose **Use synced avatar** there. The image stays out of model prompts. Theme and typing preferences remain local.
- Under **Settings → Bots**, select **Reporting lines** to organize the team. Each bot starts with **No manager**. Use the pencil next to the manager, choose another bot and save. Direct reports move with the bot. Choose **No manager** again to return that branch to the top level. A manager cannot be the bot itself or one of its descendants. If another device changes the line, review the new assignment before editing. Search keeps each matching bot’s path visible. Reporting lines have no effect on prompts, permissions, delegation or group membership.
- **Settings → Bots → Groups** opens a group or an individual chat. Type a name to filter both the roster and chart. Searching by group shows all of its members. If a full team review needs a shared provider or a sign-in, the chart explains why. Individual replies still follow each bot’s allowed list. Membership reflects actual group chats. No hierarchy is inferred. Search hidden chats, files, routines or specific messages with **⌘K**. Pinning and hiding never stop a task.
- A blue dot marks a new completed, paused or failed task. Open its chat while the app is visible to clear the dot. On a phone, a dot on the back arrow signals another visible conversation. The first visit leaves older results unmarked. Each browser tracks up to 256 IDs per list across tabs. Blocking storage keeps the state in one tab only.
- **Exclude exchange from recall** also applies to linked replies, earlier-message citations, revisions and recorded comparison sources. Use **Show source** to find the excluded exchange. Restoring one source can reveal another. Restore each required source to include a dependent answer again. The transcript remains visible. [Recall limits](MEMORY.md) explain what can still be present.
- Choose **Reply** from a completed text message. The reply points to that message and uses only models allowed by both exchanges. Open a source by selecting its reference. **Exclude exchange from recall** prevents future retrieval of that exchange and hides its context links. It leaves the chat, earlier copies, backups and any separate engine records in place.
- While a bot replies, send another message to update the same request. Plain follow-ups in direct chat stay in order, with one typing indicator and one answer. Files, quoted replies and model changes can need separate work. If a reply pauses, open it in chat to resume or stop it.
- Open **Task activity** from the task list, a message menu or the model name above an answer. Follow provider attempts, parallel assignments and final reviews. Open a bot’s handoff or stop the entire task. A paused task can resume. The host keeps up to 64 recent attempts per job. Older work has no reconstructed attempt history.
- Use **Edit and resend** on a completed request or **Try another answer** on its answer. Review the destination and model before **Send new version**. Chat keeps the original and all versions. A version uses earlier history up to the original request, preserves its explicit quote, and skips file uploads and remote memory operations. Excluding a version from recall also blocks its descendants. Restoring an ancestor leaves any other exclusions intact.
- A bot that was working with tools and got cut off carries on by itself in the same reply. If it still cannot finish, the reply says why and offers **Resume**, which picks up where it stopped.
- When a task fails before doing anything, or is stopped, choose **Send again** on the failed answer or in your message’s menu. One press sends the same text to the same bot or bots as a new task, with the same model choice and reply. A request that cannot repeat exactly, such as one with files, a comparison or a Team task, returns to the message box instead.
- **Settings → Usage** shows subscription limits when available and weekly request totals by source, bot or routine. Individual requests stay in their chats.
- In a direct chat, type “Tomorrow at 2:15 pm, check the final edit” or “Every weekday at 8, review the ledger”. Click the suggested time to review. Pressing Send still sends an ordinary message. Use **Chat tools → Schedule message** to choose the time yourself. Only plain text with the bot’s usual models is eligible. The app interprets these times in the device’s local zone. You can change it before approving. A successful save clears the matching composer draft.
- **Background runs.** Schedules, webhooks and manual runs work quietly. Results have a **Ran routine** line beneath them with the routine name. When a bot sets up or changes a routine, a **Created routine** or **Updated routine** line confirms the change. Approving a request updates the existing card and starts work in the background. You still see questions, interruptions and results.
- **Chat tools → Routines** in a direct chat lists one-time and recurring schedules. Choose a specific date, daily, weekdays, a weekday or **Pick days**. **Run now** sends the reviewed prompt as a real subscription request without changing the schedule. It runs with the bot’s tools when the bot has them. A scheduled occurrence can skip if your manual test is still running. For a one-time message, choose an unambiguous future time. If a local clock change skips or repeats that time, pick another or use UTC. A run up to six hours late still happens. Later than that it is skipped. Review an existing schedule there after an uncertain save. Identical schedules in the same chat are blocked, including paused copies. If different schedules coincide, only one copy of the same message can run at that instant. The other entry shows as skipped. Confirm the prompt and eligible subscriptions. Review pauses, missed runs and history there. The host must be running. On the Mac, enable **Settings → General → Task alerts** and use **Test alert**. A local browser window must stay open for task alerts.
- **Read-only briefings.** Start a direct chat routine with `/brief day [calendar]` for upcoming calendar titles and times, `/brief day [pipeline]` for strategy sessions, `/brief day [bookings]` for recent Calendly email subjects, or `/brief day [agenda]` for the calendar and booking updates together. Add the question after the tag. Active schedules share these fields with the bot’s Claude or ChatGPT subscription. Each source checks up to six connected accounts separately, with up to ten events or five email subjects per account. These briefings produce a private text reply with no tools or delegation. Untagged `/brief day` and `/brief week` report local activity counts.
- Drag files onto the message box, paste screenshots or use **+ → Attach files**. Each chat accepts up to 100 files per message, 4 GB each and 8 GB total. A file over 25 MB uploads in parts and goes on after a dropped connection. A file over 100 MB is left out of backups and has **Delete file**. Scroll the preview strip to check the order or remove files. Draw a PNG or record and review up to five minutes of audio. A bot with tools and a computer [opens what you attach](AGENTS-MODE.md#files), also when you send files with no words, and can send files back. Otherwise files alone stay in the chat without a model call, and **Send** shares only the message text. Dictation can use the browser’s speech service.
- Mark up an attached JPEG, PNG or WebP in your unsent draft, or start in **Draw**. Add pen strokes, arrows, boxes and circles. Erasing reveals the photo. Undo, redo or cancel before **Replace in draft**. The source stays on your device. The still PNG export fits within 2,048 pixels on its long side. Input is limited to 25 MiB, 24 million pixels and 32,768 pixels on either side. For JPEG, the image dimensions must be available within the first MiB.
- To ask about screenshots, attach only JPEG, PNG or WebP images in a direct chat without a reply or comparison. Choose **Image model** when both Claude and ChatGPT are allowed, then **Ask about images**. Page through the previews, check the question and confirm the named model. RGOS resizes copies to fit the selected model’s byte budget. Check fine text before sending. The exchange starts excluded from recall. See [model limits and privacy](PROVIDERS.md#review-screenshots-in-a-direct-chat).
- In a direct chat, choose **Chat tools → Voice mode**. Allow microphone access on a supported browser. Check the transcript before sending, or enable **Hands-free** for up to five automatic turns. Your browser may send audio to its speech service. Replies use an on-device voice, which must be available. Leaving the screen ends listening. A sent request can still finish in chat.
- **Chat tools → Read a document** reads selectable text from PDF and DOCX, plain text, code and data files in your browser. You can also choose **Read** on supported draft attachments. Review, shorten or redact the excerpt before adding it to your draft. Embedded instructions and mentions stay inside the reference. Sending an attachment still uploads the original to the host, so remove it if you only want to share the excerpt.
- For an image or image-only PDF, the **Mac app** offers optional [on-device text recognition](https://developer.apple.com/documentation/vision/recognizing-text-in-images). Choosing it sends the selected file to your own Mac, which reads the words and returns the result for review. Check the text before sending. OCR can misread numbers and names. It handles still PNG, JPEG and WebP files up to 16 MiB, 8,192 pixels per side and 32 million pixels total. PDF and DOCX imports are limited to 10 MiB. For eligible scanned PDFs, recognition covers up to three pages. It rejects annotated and locked PDFs. RGOS saves neither the original nor the recognition result during scanning.
- Answers support Markdown tables, lists, quotes and copyable code. External links show the full destination before leaving the chat. Remote images and raw HTML in model text remain inert. On supported devices choose **Read aloud** from an answer’s menu. Playback requires a voice the browser [reports as local](https://developer.mozilla.org/en-US/docs/Web/API/SpeechSynthesisVoice/localService). Pause, resume or stop using the player. Starting a recording or changing conversations stops playback.
- After an explicit usage limit, new requests skip that subscription across bots. **Connect apps → provider → Allow future tasks** on the host clears the local hold after you check the provider. **Resume** retries a paused task. [How this works](PROVIDERS.md#check-a-configured-connection).
- For a Mac alert while your browser is closed, start the private host from **RGOS.app** and choose **RGOS → Mac task alerts → Enable Mac alerts** in the menu bar. [Try a test alert](mac/README.md#with-the-window-closed). Mac alerts and browser alerts are independent. Enabling both can give you two alerts per task.
- **Settings → General → Task alerts** has per-device options to show the bot or group name on the lock screen or mute individual chats. Names start hidden. An alert already queued by a push service may still arrive.
- On your Mac use **Settings → General → Set up iPhone** for a private, temporary link over Tailscale. Follow the [pairing instructions](PHONE.md#pair-from-the-mac-app). Sharing starts only when you request it. A separate Mac approval grants one phone access.

### Recover a draft

Drafts are kept without any setup. Type, leave the app and come back. The text, reply reference, recipient, model and attachments are already in the composer. This covers a reload, reopening the Mac app, a restart of the local Mac worker and switching between chats. Check the recipient, model and attachments before sending.

- **Saved draft** appears when RGOS should not guess. A chat can have separate versions from different tabs. Another open tab may be editing the copy, or a copy may be unreadable. Choose **Saved draft → Restore**. Text already in the composer is never replaced. Discarding a saved copy requires confirmation. You can also find chats with copies in **Settings → General**.
- Sending or clearing the composer removes the saved copy. The app never sends a saved draft for you. After a lost response, the worker checks the original request ID first. A message that arrived does not come back as a draft. One that did not arrive is back for a retry. A revoked model requires a new selection.
- Wait for **Draft saved on this device** before closing. In an open chat, saving can continue while the network is unavailable. Reopening requires the same private workspace.
- Some browsers cannot store drafts, such as certain private windows. The composer then shows **Draft not saved. It stays while this tab is open.** Chat and sending work as usual. Full storage is reported and never holds a message back.
- **Settings → General → Keep drafts on this device** is on from the start. Turning it off offers to erase all copies in this browser and keeps the current composers intact.
- Browser storage holds up to 40 drafts and 256 MiB of content per workspace or login, subject to available space. Browser eviction or clearing site data can erase them. Export important material. Recovery covers chat composers. In-progress canvas edits are separate.
- The browser encrypts text, filenames and file contents with [Web Crypto AES-GCM](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto/encrypt) before writing to [IndexedDB](https://developer.mozilla.org/en-US/docs/Web/API/IndexedDB_API). IDs, sizes, timestamps and attachment counts are visible to local storage tools. The local Mac workspace key lives in the private chat database and its backups. Anyone with control of your open workspace or Mac can still access drafts. Never expose the local port.
- Remote recovery is tied to one login. Sign-out clears local recovery copies and revokes access. A worker restart, expired login or revoked phone session ends access to those drafts. Keep an independent copy before restarting. Recovery itself sends no unsent text or file content to RGOS. Explicit uploads, scans, exports and sends remain separate actions.

### First install and checks

Use Node.js 24 LTS with npm or a supported newer version. Tested on macOS with Node 25.6.1. The upstream web install warns that its separate Vitest runner excludes Node 25 and that Workbox uses a deprecated glob dependency. RGOS uses Node’s built-in test runner. The built-in SQLite module can print an experimental warning. Run from the root of this checkout.

```sh
npm ci --prefix web --ignore-scripts --no-audit --no-fund
npm ci --prefix web/rgos --ignore-scripts --no-audit --no-fund
web/node_modules/.bin/playwright install chromium-headless-shell
cd rgos
npm ci --ignore-scripts --no-audit --no-fund
npm run doctor
npm run test:all
npm run phone:check
```

For the Mac launcher, also run `npm run test:mac`, `npm run test:mac-native` and `npm run test:ocr`, then `./mac/install.command` from `rgos` with Apple Command Line Tools installed. The installer refuses to overwrite an existing app. For the source worker use `npm start` and Control-C to stop. Run `npm run build` after UI changes and rebuild the Mac bundle after source changes.

For WebKit tests, install the Playwright WebKit binary using `web/node_modules/.bin/playwright install webkit` from the root. Run `npm run test:webkit` in `rgos`. Start with `npm run test:memory-import` and `npm run test:chat-memory` for memory behavior.

The combined checks run TypeScript, server tests, the production build and browser tests. Use Playwright’s Chromium headless shell, OpenSSL, FFmpeg and ffprobe. The test scripts do not launch your installed Chrome app. Test profiles are disposable. The browser runs exercise real local endpoints with synthetic conversations, simulated provider clients, test device permissions and simulated upstream connections. The HTTPS tests use a temporary local certificate. Only the opt-in owner setup connects real accounts.

### What works here

| Area | Current behavior |
|---|---|
| Chat | Named sections, selected passages, direct messages, owner-created groups, per-chat drafts kept encrypted on the device and back in the composer when you return, a writing canvas, text search, model selection and conversation links. |
| Coordination | Independent model comparisons with optional synthesis, parallel handoffs, one-bot sequences of up to four model calls, ordered fallback, stop and manual resume. Six simultaneous jobs, 25 jobs per run and two levels of delegation keep loops bounded. |
| Memory | Bot instructions follow the bot into groups. Recall uses recent messages and up to ten relevant earlier excerpts from the same conversation, bot replies included. Keep secrets out of instructions. Connected memory is optional. |
| Reliability | Local SQLite checkpoints. Interrupted work pauses on restart. Duplicate submissions use request IDs. One worker can hold a data directory. Settings shows free space. At less than 5 GiB the chat warns, and below 1 GiB the server rejects new sends, resumes and Gmail saves. Unused temporary uploads expire. |
| Phone | Standalone web app, offline shell, notification registration, click-to-chat links, and server push for final results, pauses and errors. Physical phone delivery still needs verification. |
| Connections | Four opt-in official clients, with reviewed screenshot batches through Codex or Claude Code. Live access and plan billing still need verification. Composio provides authorization, 21 readers, reviewed Gmail draft creation and bot actions in connected apps. Bots share the worker host. |

The local `rgos` branch is based on [FounderOS](https://github.com/Bennettxai/FounderOS/commit/f44c33bcec0ced76df3ebbfec32be7d7115a166b). The separate chat entry in `web/rgos` uses the FounderOS service worker and Web Push client together with Base UI and Lucide. The chat design draws on the supplied screenshots and [Grok Bot design notes](https://grok.com/news/designing-grok-bot). Controls follow [keyboard and focus guidance](https://vercel.com/design/guidelines). The original app remains in the checkout. Its Go services, tools, account data and connectors are separate from this lightweight Node server. The initial read loads the chat history. Later changes normally fetch only affected exchanges. The transcript renders in batches around the current selection. Finance actions, Telegram messaging, full-duplex audio calls, general file and video analysis by models, provider cloud execution and remote control remain outside this build.

### One private host for phone and desktop

Use one always-on Linux or macOS host with persistent local storage, Node and the verified provider clients. Configure the process under a dedicated account and supervisor, with bounded logs and automatic restart. Keep credentials outside the checkout.

| Host setting | Use |
|---|---|
| `RGOS_DATA_DIR` | Defaults to `~/.rgos/data`. It includes chats, local sign-in profiles and Web Push keys. Older copies may contain retired credentials. Back up the directory encrypted with the server stopped. Test restores into a separate location. Preserve owner-only permissions, including mode 0700 on the attachments directory. Do not copy live SQLite files individually. |
| `RGOS_PORT` | Defaults to 4317. Listens only on 127.0.0.1. Local mode trusts other processes on the Mac. Never forward the local unauthenticated mode. |
| `RGOS_ORIGIN`, `RGOS_OWNER_KEY` | Set both before exposing any proxy. Use the exact HTTPS origin without a trailing slash and a unique random secret of at least 32 characters, stored in a password manager. Put a private HTTPS reverse proxy on the same host, preserve Host and Origin, disable buffering for /api/events and rate limit logins. Owner sessions expire after seven days and on restart. |
| `RGOS_PUSH_CONTACT` | A real mailto address or HTTPS contact URL enables Web Push. Keys persist in `push.sqlite`. Notification text excludes chat content. Delivery is best effort. |
| `RGOS_AUTH_DIR` | Use clean, dedicated sign-ins. [Follow the provider checklist](PROVIDERS.md). Switching providers can share the permitted task and chat context with every enabled fallback. |
| `COMPOSIO_API_KEY`, `RGOS_COMPOSIO_USER_ID` | Optional project key and private user ID. Keep them off the client. The installed Mac launcher reads its own optional Keychain item. |
| `RGOS_OE_URL`, `RGOS_OE_THREADS` | Optional private OptimalEngine origin and a JSON object mapping each linked direct chat UUID to its own workspace and key. Use unique, workspace-scoped credentials. A linked chat can send queries and explicit “remember” requests to that engine. Never use a shared default workspace. |

For manual owner mode on an [iPhone with iOS 16.4 or newer](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/), open the private HTTPS address in Safari and use **Share → Add to Home Screen**. Launch from the icon, sign in and tap **Settings → General → Task alerts**. Follow the [private host checklist](PHONE.md). Test with the phone locked and the RGOS host awake. The local Mac address above cannot serve an iPhone.

Before trusting it with real work, verify the billing controls on each account, the device notification flow, restore from backup, model access after a host restart and a full week of operation. The [release checks](../RGOS-PLAN.md#budget-and-release-checks) cover the remaining work.


### UI resources

The app serves the font and provider logos from local files. `web/rgos/assets` contains the Latin variable [Geist](https://github.com/vercel/geist-font) font distributed by @fontsource-variable/geist 6.0.1 and the Claude, Gemini, Grok and OpenAI marks from [Lobe Icons](https://icons.lobehub.com/) distributed by @lobehub/icons-static-svg 1.107.0. License files are stored alongside the assets. Provider marks identify the available clients.
