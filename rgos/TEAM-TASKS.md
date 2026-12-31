# Team tasks

Open **Chat tools → Team tasks** in a chat to see who owns a task, claim work or record a result. The board works without a model connection. Only sending work to a bot requires a provider.

This private board belongs to your RGOS installation. Paired devices see the same tasks. Other people’s installations have their own boards. The owner appears as **You**. Tasks live in `tasks.sqlite` in the RGOS data directory.

Upgrading keeps your existing local tasks. It neither imports tasks from a previous external board nor changes that board. Recheck interrupted assignments before starting a new one.

## Spot overlap before sending

**Team overview** groups up to 200 recent tasks by bot, stage and project. **Bots** uses the bot name saved at assignment time. Unassigned and released work appears under **No bot assigned**. Open a task for details. Choose **Warn me about duplicate work while I type** to compare the first line of ordinary direct chat drafts with recent titles in this browser tab. The worker receives only a request for the recent task list. RGOS matches the text locally. It never appends the match to a provider prompt. The hint shows the project, owner and status. Tap to recheck the actual record before starting work. A suggestion can miss older tasks or differently worded requests. Use **Check for duplicates** for the exact board check.

## Check and claim work

1. Check the board label. Search and filters cover the latest 200 tasks by activity. The visible list refreshes about every 12 seconds. Use **Refresh tasks** for a fresh check.
2. Choose **New task**. Enter **Project** (up to 80 characters) and **Task title** (up to 180). **Check for duplicates** sends both fields to the board without creating a task.
3. An **Exact match** covers the entire private board, including completed work. The project and title must both match after Unicode normalization (NFKC), trimming, collapsing whitespace and lowercasing. Use **Open existing task** even for an older task missing from search.
4. With no exact match, **Possible matches** shows up to four related titles from the latest 200 tasks in that project. It checks shared words and numbers of two or more characters. Different wording can escape the check. Review these suggestions before claiming separate work.
5. **Claim task** makes you the owner and sets **In progress**. If two of your devices claim the same task, the first successful claim wins.

Choose **Task status**, enter **Evidence or note** (up to 1,000 characters) and choose **Save status**. **Completed** requires evidence. **Released** makes the task available to claim again. The next claim clears the current bot and note. **Task history** shows the latest 50 changes, including earlier notes. Clearing a note does not erase its history.

## Review with a bot before claiming work

With an empty message box in a direct chat, open a task and choose **Review with bot**. Check the preview of related work in the same project. It includes up to six tasks with titles, statuses, owners, bot names and dates. Notes stay out.

Add the preview to your private draft, then edit or remove it before sending. Nothing sends automatically. Sending uses the chat’s normal provider and recall settings. Reviewing leaves ownership, assignments and board status unchanged.

## Assign your task to a bot

1. Open a direct chat with the bot you want. Group chats can open the board. Assignment requires a direct chat with an available allowed model.
2. In **Team tasks**, open your **In progress** task. Choose **Send to bot**. Check the bot and model order, including fallbacks. Add optional **Instructions for the bot**, then choose **Start with** the named bot.
3. RGOS checks the current owner and assignment before a model starts. The model receives the bot profile, project, title and your instructions. Earlier messages, task notes, files and unsent drafts stay out of this request. The exchange starts excluded from automatic recall.
4. The board shows **Working** during the assignment. A successful draft moves it to **Needs review**. Your instructions and the reply stay in your private chat. Verify the work yourself, then record evidence and choose **Completed**.

## Recover an interrupted assignment

- **Paused or stopped.** Use **Current tasks** in the originating chat to resume or stop a pending run. A paused assignment can still show **Working**. A full worker restart invalidates pending approvals. Check the task and any saved answer before resetting or assigning it again. On failure or stop, RGOS tries to mark an active assignment **Blocked**.
- **Connection lost or status changed.** Refresh the board and inspect **Task history** and the private chat before retrying. A result can exist even if the board missed the status update. Reopen Team tasks after a server restart and recheck the assignment.
- **Stuck on Working.** Check and stop any running job first. The owner can reset the task to **Blocked** or **In progress**. Resetting disconnects the assignment and leaves any running bot active. Check for an existing draft before starting another provider request.
