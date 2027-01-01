# Connecting RGOS to your subscriptions

All four providers start disabled. This is a private, single-owner worker for macOS or Linux. It uses official clients installed on the machine running RGOS. You can build and test the app with zero accounts connected.

**Before enabling any provider**, confirm its rules allow your use, pick a model included in your plan and turn off extra usage, pay-as-you-go credits and automatic top-ups. If you cannot enforce subscription-only use at the provider, leave it disabled. RGOS checks the client sign-in and your explicit opt-in. It cannot see every account’s billing configuration or guarantee a zero charge.

## What can run unattended?

Checked December 30, 2026 against provider documentation and isolated CLI help. The test Mac detected Codex 0.146.0, Claude Code 2.1.358, Antigravity CLI 1.6.6 and Grok Build 2.0.31. The last two were installed from official distributions after verifying checksums and Mac signatures. The portable package contains no provider binaries. All four routes have simulated tests. **No live subscription, allowance or unattended session was verified in these checks.**

| Route | Supported client path | What the owner must confirm |
|---|---|---|
| ChatGPT | [Install Codex CLI](https://developers.openai.com/codex/cli/) on the worker. [Non-interactive mode](https://developers.openai.com/codex/noninteractive) supports `codex exec` with account credentials on a trusted machine. RGOS uses an ephemeral, read-only invocation. | Check the [Codex rate card and usage settings](https://help.openai.com/en/articles/12642688-chatgpt-rate-card-for-plus-pro-and-business). Codex can automatically use existing credits after a limit, even when auto-reload is off. A legacy Codex seat spends workspace credits from the first request. Check the balance and workspace spending limit. Keep this route off if credits can be consumed. |
| Claude | [Claude Code](https://code.claude.com/docs/en/setup) supports [non-interactive calls](https://code.claude.com/docs/en/headless) with `claude -p`. The [CLI billing note](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan) describes requests signed in through a plan. | [Third-party account rules](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account) reserve the option to draw from credits. Confirm eligibility for this specific workflow with credits disabled. An unlocked Mac keychain may be necessary after reboot. |
| Gemini | [Install Antigravity CLI](https://antigravity.google/docs/install/?tab=cli). The [headless interface](https://antigravity.google/docs/cli/headless/) supports a named custom agent and streamed input. [Google’s terms](https://antigravity.google/terms/) permit a bounded task through the unmodified client and prohibit using personal access as a raw model proxy or pooling it across users. | Check the account and pinned model with `agy usage`. Switch off [AI credit overages](https://antigravity.google/docs/plans/) at the account level too. RGOS requests `useG1Credits: false`. Standard Workspace alone includes no Antigravity allowance. The personal overage switch cannot block a pay-as-you-go Workspace plan. Confirm an included quota for the actual account and model. |
| Grok | [Install Grok Build](https://docs.grok.com/build/overview) for the terminal. Its [ACP interface](https://docs.grok.com/build/cli/headless-scripting) accepts cached user sign-in. This route does not give RGOS control of [Grok Bot](https://docs.grok.com/grok-bot/overview), its persistent computer or its connectors. | Pin an [included model](https://docs.grok.com/build/agents-window/models-and-pricing) and block additional usage. Turning off Auto Top-up alone can leave existing prepaid credit available. Check legacy on-demand settings separately. Never send Claude or Gemini tasks via the Grok router. Check for [organization-managed API credentials](https://docs.grok.com/build/enterprise) before enabling this client. |

For a supervised trial, verify one eligible route at a time using synthetic text and no tools. Reopen RGOS after a restart and repeat from the same worker account. Compare the provider’s usage records with the expected allowance. Test interruptions and quota exhaustion in fixtures. Do not spend through a plan to learn where its limit is. Each local client still needs the host awake.

This design is for the owner's private use. Before offering a hosted product, review each provider's distribution terms, including [Claude Code’s commercial requirements](https://code.claude.com/docs/en/legal-and-compliance). Keep end users' credentials and entitlements separate. Never redistribute a signed-in profile.

## Tool turns

Claude and ChatGPT can run a turn with tools. Grok and Gemini answer with text. A bot that lists Grok or Gemini first runs its tool turns on the Claude or ChatGPT in its list. [Which turns qualify](AGENTS-MODE.md#which-turns-get-tools). Set `RGOS_AGENT_TURNS=off` to keep every turn text only, for example during a supervised trial.

| Client | What a tool turn gets |
| --- | --- |
| Claude Code | `--tools` holds only web search and web fetch. One MCP server, RGOS, under strict MCP config. The allow list names each tool. Restricted print mode, no session persistence, no permission prompts. Safe mode is left out because it would also disable the RGOS server. |
| Codex | The same read-only, ephemeral arguments as a plain turn, with the same features disabled. Web search is live and the RGOS MCP server is added, with its tools approved. |

These properties hold:

- **Listed tools only.** The list is fixed when the turn starts.
- **Inspected output.** Any tool event that is not on the list ends the turn.
- **Plain turns are unchanged.** Without tools, both clients get the same arguments as before.
- **No second provider after a change.** A refused or failed run moves to the next model unless a step that changes something has started. A usage limit, rate limit or sign-in failure after any tool started is not repeated elsewhere.
- **Short-lived bridge.** Each turn has its own socket and random token. Claude reads them from a private file. Codex receives them as arguments, so no lasting secret is ever passed that way.

A model run stops after 45 minutes, or after 10 silent minutes with no tool running. A tool turn can take many model requests and uses more of your allowance than a text reply.

## Review screenshots in a direct chat

Choose one permitted **Image model**, open the image question option and review the copies in order. The final send button shows the destination and, for a batch, the number of images. RGOS sends a single question with the whole approved sequence. In a text turn, standard Send with an attachment gives the model only the message text. In a tool turn the files are [copied to the bot computer](AGENTS-MODE.md#files).

The browser renders still PNGs with a white background, no original filenames or embedded metadata, and a maximum side of 1,536 pixels. Check visible details, including names, notifications and reflections. Small text can become harder to read after resizing. The approved copies are saved to the chat on the host.

| Destination | Maximum images | Maximum per PNG | Maximum combined PNG bytes |
|---|---:|---:|---:|
| ChatGPT via Codex | 100 | 10 MiB | 40 MiB |
| Claude via Claude Code | 100 | 3.75 MiB | 20 MiB |

These are RGOS limits on the reviewed copies, before client encoding. Model context, client limits and the remaining allowance can reduce the usable batch size. The [OpenAI image guide](https://developers.openai.com/api/docs/guides/images-vision) and [Claude vision guide](https://platform.claude.com/docs/en/build-with-claude/vision) describe API limits. Neither guarantees a batch size through a subscription CLI. For many small screenshots, use manageable groups and check that the answer accounts for each one. RGOS never silently splits a batch into extra requests.

RGOS binds the recipient, order and approved pixels to the request and checks them again before each attempt. No other messages, agent profile, workspace search results or original files are included. There is no fallback or delegation. A paused request needs explicit approval to resume. An attempt interrupted after delivery can consume allowance even if the answer never arrives. The exchange starts excluded from local recall. Restoring it permits the text to enter later eligible context.

### How the clients receive images

- **ChatGPT** uses repeated [Codex image flags](https://learn.chatgpt.com/docs/developer-commands?surface=cli) with generated local names after login verification. The host requests an ephemeral, read-only session, applies [client restrictions](https://learn.chatgpt.com/docs/config-file/config-reference) and rejects reported tool activity. The installed CLI has no universal switch to disable every tool.
- **Claude** uses a first-party plan login and one [streaming user message with image blocks](https://code.claude.com/docs/en/agent-sdk/streaming-vs-single-mode) on standard input. RGOS uses [restricted print mode](https://code.claude.com/docs/en/cli-reference), disables tools and session persistence, and rejects unexpected tools, MCP servers and API-key sessions. Use Claude Code 2.x from 2.1.275 onward. Older releases [cached images in the client profile](https://code.claude.com/docs/en/claude-directory). RGOS directs the current client's [temporary files](https://code.claude.com/docs/en/env-vars) to the private turn folder.
- **Gemini** remains text-only because [Antigravity headless input](https://antigravity.google/docs/cli/headless/) rejects non-text blocks. The [Grok Build headless guide](https://docs.grok.com/build/cli/headless-scripting) does not establish a nonpersistent image attachment workflow for the subscription client. RGOS keeps that route text-only too.

Normal completion, failure and cancellation clean up the temporary turn folder. A hard shutdown can interrupt cleanup and a detached client may finish the request. On restart the same RGOS data directory checks each registered Codex PNG in the same temporary root. It removes only files whose ownership and identities still match. Unregistered files, including client-created caches, can remain after an abrupt shutdown. Provider data policies still apply. Automated checks use simulated clients. Verify with non-sensitive screenshots on an eligible account before relying on the result.

## Connect in the app

**Installed** means the worker found an executable. A fresh installation with all four clients detected and all four routes disabled is expected. Choose one provider to set up first. The Mac app starts its own worker with a fixed search path including the Node installation, `~/.local/bin`, Homebrew and system directories. It does not inherit variables from an open Terminal. `npm run doctor` inspects only the current shell, with no sign-in attempts or changes to your profiles. For app-managed providers, check status inside **Connect apps**.

1. Open the provider under **Connect apps**. Check the plan covers the request and turn off credit spending, automatic top-ups and paid overages in provider settings. Confirm in RGOS only when accurate.
2. On the local Mac, choose **Connect ChatGPT** or **Connect Claude Code**. RGOS checks the private profile first. If needed, the [Codex app server](https://developers.openai.com/codex/app-server/) or [Claude Code](https://code.claude.com/docs/en/authentication) starts sign-in in your default browser. Finish there and return to RGOS. Never paste passwords, codes or tokens into chat.
3. RGOS verifies the account directly with the official client before enabling it. You can reopen the panel to see progress, cancel or retry after a timeout. Only one login can run at once. To switch accounts, disconnect in RGOS and use **Connect** again. For ChatGPT and Claude on Mac, RGOS remembers this choice through a restart and requests fresh browser sign-in. The next attempt also opens fresh browser sign-in after a failed verification. **Disconnect** disables future requests and leaves the official client's local login intact.
4. For Gemini, Grok or a host without Mac browser setup, follow **Open sign-in** or **Show command** on the host. Finish login with the official client, set any required model, confirm plan controls and choose **Verify and connect**.

The app stores provider enablement and model IDs in `subscriptions.json` in the private RGOS data directory. The native clients manage their own sign-ins under `profiles/<provider>` there. Codex uses a private credential file. On macOS, Claude Code gets the real user home so it can find the login keychain. Its dedicated `CLAUDE_CONFIG_DIR` selects a separate keychain entry for RGOS and holds any fallback credentials. [Antigravity may use a shared keychain](https://antigravity.google/docs/install/?tab=cli). Use a dedicated OS account for full separation. Keep profiles out of source control and unencrypted backups.

### Subscription usage

The sidebar and profile show usage for Claude Code and Codex. The inner ring tracks the five-hour session and the outer ring tracks the week. A provider that reports only a weekly limit shows a single ring. Hover or tap for percentages, reset times and any model-specific limits, including weekly Fable. Account details appear when available on the owner client. **Settings → Usage** shows the full breakdown. Each bar shows the percentage used. Session resets count down and longer windows use your device’s local time zone. The arrow opens the provider’s page or usage guide in a separate tab.

| Connection | Reading |
| --- | --- |
| Claude | The Claude Code [usage command](https://code.claude.com/docs/en/commands#available-commands) reports the current five-hour session and weekly limits, including supported model-specific limits when present. This reader recognizes the 2.1 series starting at 2.1.358. |
| ChatGPT | The [Codex account limits](https://developers.openai.com/codex/app-server/) reported by the signed-in client. This is the Codex allowance. Other ChatGPT features may use separate limits. |
| Gemini | [Antigravity usage](https://antigravity.google/docs/cli/commands/usage/) for the Gemini model group. RGOS converts the remaining fraction to percent used. |
| Grok | [Grok Build](https://docs.grok.com/build/agents-window/help/models-and-usage/usage-limits) reports a weekly or monthly plan when supported by the client. |

Visible usage indicators share one reading per connected provider. Results stay in the worker’s memory for up to three minutes or until the first reset. Repeated manual refreshes within 15 seconds can reuse the same result. Unsupported clients and missing limits show a message instead of an estimate. These checks use the connected clients without starting a model turn, sending chat history, or clearing a hold. **Settings → Usage** still counts RGOS tasks.

### Check a configured connection

Open the provider under **Connect apps**. For Grok and Gemini the detail view shows the selected model ID. For ChatGPT and Claude the official client selects its default. The configured model, current sign-in and latest request result are separate signals. The plan link remains available after setup.

Explicit usage or quota errors and temporary request throttling can both pause work after all permitted choices have been tried. A bare HTTP 429 is reported as a rate limit. It does not establish that your allowance is exhausted. Check the provider’s reported usage and wait before choosing **Resume**. RGOS never estimates a reset time or adds credits.

An explicit usage-limit response places that subscription on hold across the worker. The hold survives a restart. Future tasks skip it and can continue only through the bot’s other permitted choices. Comparison slots still target the exact selected models. Temporary throttles, sign-in checks and refusals do not trigger this hold. Local editing remains available.

- Check your plan with the provider. **Check sign-in** only verifies the login.
- Choose **Resume** on a paused request for an explicit retry. A successful retry through that provider clears its hold. A fresh limit keeps the hold.
- After checking the allowance, the host owner can choose **Allow future tasks** in that provider’s settings. This reopens the route to new tasks. Paused work still needs **Resume**. A paired phone cannot clear the global hold in settings.
- Changing the enabled account configuration or model in RGOS resets that route. Edits made outside RGOS may be invisible. No UI action purchases credit or changes the provider’s limits.

## Optional host-managed setup

Use this only if you manage settings outside the app. Host-provided verification or model variables take precedence and make that provider read-only in RGOS. From `rgos`, run `npm run doctor` to check the host environment offline. This checks PATH and host-managed settings without launching a client or reading credentials. Check app-managed connections inside RGOS.

Use the official installers linked below. Use a clean worker account on the host, without API keys, CLI extensions, hooks, saved billing credentials or automatic model routing. Keep the profiles outside the repository. Never paste credentials into a chat.

```sh
export RGOS_AUTH_DIR="$HOME/.rgos/profiles"
umask 077
mkdir -p "$RGOS_AUTH_DIR"
chmod 700 "$RGOS_AUTH_DIR"
for id in claude chatgpt gemini grok; do
  mkdir -p "$RGOS_AUTH_DIR/$id"
  chmod 700 "$RGOS_AUTH_DIR/$id"
done
mkdir -p "$RGOS_AUTH_DIR/chatgpt/.codex"
chmod 700 "$RGOS_AUTH_DIR/chatgpt/.codex"
```

Run only the sign-in command for each provider you want. Use that provider’s own browser or device flow. The worker uses the same private profiles. For Claude on macOS, leave `HOME` unchanged. On Linux, set `HOME="$RGOS_AUTH_DIR/claude"` for the Claude command. An OS keychain can still be shared under one login. Use a dedicated OS user without managed client customizations. Linked client directories, `.env` files and custom settings such as `.codex/config.toml` or `.grok/config.toml` can block a profile. If the client creates incompatible settings, leave that route off.

| Client | Sign-in command | Required environment after verification |
|---|---|---|
| [Claude Code](https://code.claude.com/docs/en/setup) | `(cd "$RGOS_AUTH_DIR/claude" && CLAUDE_CONFIG_DIR="$RGOS_AUTH_DIR/claude/.claude" XDG_CONFIG_HOME="$RGOS_AUTH_DIR/claude/.config" ANTHROPIC_CONFIG_DIR="$RGOS_AUTH_DIR/claude/.config/anthropic" claude auth login --claudeai)` | `RGOS_CLAUDE_SUBSCRIPTION_VERIFIED=1` for detected first-party Pro, Max or Ultra. [Third-party use may require credits](https://support.claude.com/en/articles/13189465-log-in-to-your-claude-account). |
| [Codex](https://developers.openai.com/codex/auth) | `HOME="$RGOS_AUTH_DIR/chatgpt" CODEX_HOME="$RGOS_AUTH_DIR/chatgpt/.codex" codex login --device-auth -c 'forced_login_method="chatgpt"' -c 'cli_auth_credentials_store="file"'` | `RGOS_CHATGPT_SUBSCRIPTION_VERIFIED=1` for a ChatGPT login. |
| [Antigravity CLI](https://antigravity.google/docs/cli/reference/) | `HOME="$RGOS_AUTH_DIR/gemini" agy --no-server login` | `RGOS_GEMINI_SUBSCRIPTION_VERIFIED=1` and `RGOS_GEMINI_MODEL` set to an included Gemini model ID beginning with `gemini-`. The [custom agent](https://antigravity.google/docs/subagents/) runs with `useG1Credits` disabled. |
| [Grok Build](https://docs.grok.com/build/overview) | `HOME="$RGOS_AUTH_DIR/grok" GROK_HOME="$RGOS_AUTH_DIR/grok/.grok" grok login --device-auth` | `RGOS_GROK_SUBSCRIPTION_VERIFIED=1` and `RGOS_GROK_MODEL` set to a specific [included Grok model](https://docs.grok.com/build/agents-window/models-and-pricing), such as `grok-4.7` if available. |

Claude and Codex use the clients’ defaults. For a missing executable, set its absolute path with `RGOS_CLAUDE_BIN`, `RGOS_CHATGPT_BIN`, `RGOS_GEMINI_BIN` or `RGOS_GROK_BIN`. Export the variables into the same shell or service as RGOS. A local example for an already verified ChatGPT account, from the `rgos` directory, follows.

```sh
export RGOS_CHATGPT_SUBSCRIPTION_VERIFIED=1
npm run doctor
npm start
```

**Signed in** means the CLI passed its authentication probe. It does not prove which allowance a task will consume. Test one harmless message with one provider enabled, compare its usage records, then repeat for the others. If anything is unclear, unset that provider’s verification flag and restart. Recheck after account, plan or client changes.

A fallback can send the same assignment and its permitted context to another provider in the bot’s list. Only include providers allowed to see it. Quota, sign-in and temporary failures move to the next choice, unless a tool had already started. Denials and unknown errors also move on, unless a step that changes something had started. Cancellation stops the attempt. If all choices are exhausted, resume the paused task after access returns.

Local tests use simulated CLIs. Client commands were checked against installed help. Gemini must report an empty tool list and review mode. Grok’s [ACP client](https://docs.grok.com/build/cli/headless-scripting) must confirm the pinned model ID on session creation or the worker skips it. Both need live compatibility tests. Tool restrictions do not isolate processes at the OS level. [Cloud computers](COMPUTERS.md), provider browser sessions and shared desktop control are separate capabilities.
