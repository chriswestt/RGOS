# Continue RGOS

The owner wants a working private MVP to load information and test, with Content Studio deferred. The app runs from `web/rgos` and `rgos/server`. Start at the root README. Use Node 24+ and keep data local. This is a standalone checkout. No FounderOS monorepo is required.

## Continue on another plan

Use the latest `main` from [chriswestt/RGOS](https://github.com/chriswestt/RGOS). Give the next coding assistant [this prompt](RGOS-PROMPT.txt). A coding plan change alone requires no data migration. Git contains the application code. Move to a different machine using a [verified encrypted backup](rgos/BACKUPS.md) and reconnect subscriptions on that host.

Build 34 adds text and Markdown imports in reviewed batches, keeps unsent voice edits through app switches, handles account changes after restart and locks shared previews after restoring a backup. Check the installed version under **Settings → General → About**. A git pull updates source only.

## Development boundaries

- Keep bots equal. Preserve role instructions, reversible hiding, automatic skill matching, progress, clarification choices and free-text replies. Bots can work together within the same installation. Keep separate people's installations isolated.
- This is self-hosted for one owner, who decided the following. RGOS does not filter chat, recall or imported notes by wording. Any model enabled for a bot can read that bot’s chats, and bots with different models work together. Drafts are always kept on the device. Failed or stopped turns offer Send again. Owner exclusions, retired shared sources and the separation between chats still apply. Image, comparison, specialist, routine and webhook runs keep their approved models.
- The screen answers first and the server follows. `web/rgos/outbox.ts` shows a sent message at once and keeps it in the chat with Send again if it fails. `web/rgos/optimistic.ts` lists the other actions shown early. Each message row is a memoized `Turn`, so pass it stable props and handlers. Add no fades to hover states.
- Maintain subscription sign-in, system-managed credentials and explicit approvals. Composio handles connected apps. Keep media attachments, drawing, image questions, avatar generation and voice. The content editor and rendering routes are disabled in this app. Some shared server helpers remain for compatibility.
- Bots can use the owner’s Mac through NVIDIA NOCA’s controller. `server/noca-task.mjs` holds the trigger words, prompt and move checks, `server/noca.mjs` the link to the Mac and `noca/` the Mac helper and installer. Only the owner’s own chat message may start it. Keep Stop, the mouse check and the pinned checksum. Never install NOCA’s terminal service.
- After `node rgos/setup.mjs`, run `npm --prefix rgos run check:mvp` from the repository root. Use the browser checks in package.json with disposable data and headless browser binaries. Avoid launching installed Chrome or switching out a running profile. Keep build artifacts and handoff ZIPs off the Desktop.
- Before hosting a live service, test real provider accounts, Composio, shared host status, physical iPhone notifications and voice, private hosting and access controls. The owner is testing locally first. This repo has no customer data or credentials.
