# Continue RGOS

The owner wants a working private MVP to load information and test, with Content Studio deferred. The app runs from `web/rgos` and `rgos/server`. Start at the root README. Use Node 24+ and keep data local. This is a standalone checkout. No FounderOS monorepo is required.

- Keep bots equal. Preserve role instructions, reversible hiding, automatic skill matching, progress, clarification choices and free-text replies. Bots can work together within the same installation. Keep separate people's installations isolated.
- Maintain subscription sign-in, system-managed credentials and explicit approvals. Composio handles connected apps. Keep media attachments, drawing, image questions, avatar generation and voice. The content editor and rendering routes are disabled in this app. Some shared server helpers remain for compatibility.
- From `rgos/`, run `npm run check`, `npm test` and `npm run build`. Use the browser checks in package.json with disposable data and headless browser binaries. Avoid launching installed Chrome or switching out a running profile. Keep build artifacts and handoff ZIPs off the Desktop.
- Before public release, test real provider accounts, Composio, Orgo, physical iPhone notifications and voice, private hosting and access controls. The owner is testing locally first. This repo has no customer data or credentials.
