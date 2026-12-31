# RGOS

A private, single-owner chat app with role-based bots. Each installation keeps its own data.

- **Someone wants RGOS set up or installed.** Follow [SETUP.md](SETUP.md) step by step. Explain each step in plain words, ask before installing anything or using `sudo`, and never ask for a password or key in chat.
- **Someone wants to change the code.** Read [README.md](README.md) and [RGOS-HANDOFF.md](RGOS-HANDOFF.md) first. Work on temporary data, keep a running RGOS untouched, and run `npm --prefix rgos run check:mvp` before finishing.

Chats, notes, credentials and databases live outside this checkout in `~/.rgos/data`. Never commit them and never expose port 4317.
