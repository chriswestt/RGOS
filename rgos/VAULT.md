# Shared vault

Open **Settings → Vault** or **Chat tools → Shared vault** in a chat. Choose **Add item**, select a category and enter a display name that is safe for agents to see. Use search to find entries by name, website, variable or account information. Select an entry to edit or remove it. When editing, leave the masked field empty to keep its saved value.

| Category | What you can save |
| --- | --- |
| Logins | Website, username and masked password |
| Payments | A payment reference with provider, last four digits or wallet email. The default is a preference only. RGOS cannot charge it. Never enter a full card number or security code. |
| Contact info | A name, email, phone, company and address |
| Env secrets | A variable name, masked value and optional display name. Existing vault entries appear here. |

Click **Save to vault**. Ask any bot “What’s in the vault?” to see available names and connected actions. The same vault serves direct and group chats on this installation, including newly created bots.

Paste API keys straight into any chat and press **Send**. RGOS saves each one to Vault before the message is stored, then replaces it with its name, for example `[POSTIZ_API_KEY saved in Vault]`. The bot sees that name, never the value. RGOS takes the name from `NAME=value`, from a known key format or from your wording, such as “connect to Postiz, here’s my key”. If it cannot tell, it saves `API_KEY` and the bot asks which service it is for. You can paste several at once. A new key for a name already in use replaces the old one. Multi-line private key files do not fit; add those in Vault.

Paste several `NAME=value` lines at once, such as from an `.env` file, and they are all saved. The message box keeps "Saved to Vault: …" with the names, along with any plain sentences of yours. Nothing is sent until you press **Send**.

The name in front is optional. When a bot asked for `TWENTY_API_KEY=the key` and you paste only the key, it is saved as `TWENTY_API_KEY`. If you paste a bare key after a bot asked for one name, the Vault box can open with that name already filled in. A bare key pasted in chat never replaces a saved one: to replace, write the name out. Bots can also save a key they created or found (`secret_save`). A bot replaces a saved key only when your own message names it and says to replace, update, rotate or change it. And any bot can read your chat with any other bot, so a key given to one is there for all.

Detection cannot recognize every secret. An unlabeled password looks like ordinary text. Files, imported notes and old messages may contain unfiltered values. Rotate a credential at its provider if it reached a model or transcript.

## Connected actions

For Hetzner, use a [Read token](https://docs.hetzner.com/cloud/api/getting-started/generating-api-token/), choose **Connect Hetzner server status**, and enter the numeric server ID. RGOS checks that server with Hetzner before saving. In a chat, ask for its status using the entry name. With a single connected server, mentioning Hetzner also works. The worker performs a fixed GET request and passes the power state to the model. If multiple entries match, use a distinct label.

For a Composio project, edit `COMPOSIO_API_KEY` and choose **Connect all Composio profiles** to enable the [connected apps directory](CONNECTED-APPS.md). For Postiz, paste `POSTIZ_API_KEY`. For a self-hosted Postiz also paste `POSTIZ_API_URL=https://your-postiz.example/api`. Bots then see your channels and queue live. They can prepare drafts, scheduled posts, posts for now and deletions. A [tool turn](AGENTS-MODE.md) does these at once and lists them under the reply. With **Ask me before bots post, schedule or use a key** switched on, and in text turns, each shows the exact account, time, caption and media with an **Approve** button, and nothing changes in Postiz before you tap it. Attach an image or video up to 1 GB to your message, or give a public link.

Ask “How is our server doing?” for live memory, disk and uptime of the machine RGOS runs on. This is read-only. Commands run only on the separate [bot computer](computer/README.md), when it is installed.

Env secrets can also be used in bot commands, and logins and Env secrets can be typed into websites, both as below. Payment and contact entries have no live action. RGOS uses variable names as references and keeps their values out of prompts and model clients. Models can see labels, categories, variable names, the site of a login and the default preference. A bot that lists the Vault also gets each login's username. Passwords, token values, payment details and contact fields are not put in agent prompts. Signed-in owner devices can view non-secret fields. The owner and bots can list names, and the owner can remove an entry after confirmation. Removing an entry does not revoke the credential at its provider. The vault has no reveal endpoint. Choose names that are safe to share with all enabled models. Prior model replies may still contain labels and past status results.

## Saved logins in the browser

Bots sign in with a saved login in their [own browser](AGENTS-MODE.md#the-bots-browser). The bot names the login by its label. The worker looks up the password and hands it to the page. Each turn tells the bot up to 20 logins by label and site.

A password is typed only into a password box on an `https` page or frame of its own site, with no port in the address:

| Saved website | Typed on |
| --- | --- |
| `example.com` or `www.example.com` | `example.com`, and sign-in names under it such as `www.`, `login.`, `accounts.`, `auth.`, `id.`, `sso.`, `app.` or `admin.` (the full list is `signInNames` in `vault.mjs`) |
| `shop.example.com` | `shop.example.com` only |

A login with no website, an IP address or a name without a dot cannot be typed. Add the website to the login first.

An Env secret can be typed by its variable name on any `https` page. A [gated one](#ask-me-before-a-bot-uses-this-key) first puts up a card that names the site, and the tap covers that key on that site only.

A typed value shows to the bot as `[the saved value]` or its Vault name, and is blurred in screenshots. Bot commands cannot be given a login's password, and cannot reach the browser.

## Keys in bot commands

In a [tool turn](AGENTS-MODE.md), a bot can list Env secret names and run a command that uses them. It names the keys. The worker passes each value to that one command as an environment variable with the same name, at most 20 per command. The bot is not given the value.

Values are removed from the command's output before the bot sees it, including their base64 and URL forms for values of eight characters or more. This does not stop a script from sending a key somewhere, writing it to a file or printing it in another form. Files in the workspace are not scrubbed.

### Ask me before a bot uses this key

Each Env secret has this checkbox. Until you choose, it is on for payment-style names (starting `STRIPE_`, `COINBASE_`, `PAYPAL_`, `LINK_`, `WISE_`, `MERCURY_`, `BREX_`, `RAMP_` or `WHOP_`, except `WHOP_ADS…`) and for values in Stripe's key format. It is off for everything else, so check keys that can spend money under other names. Pasting a new value into chat keeps your choice.

A tap covers only the keys named on the card, for the bot that asked, for one follow-up turn. With the [approvals switch](AGENTS-MODE.md#the-approvals-switch) on, a tap runs the one command shown on the card. A command with a gated key runs alone on the bot computer. Restoring a backup clears approvals.

## Storage and recovery

Each installation has a separate encrypted file named `vault.enc` in the worker data directory. The Mac app creates a random key in the login Keychain under **RGOS Shared Vault**. Standalone workers can use a unique base64-encoded 32-byte random key in `RGOS_VAULT_KEY` supplied privately at launch. Keep it stable across restarts. Without a key the vault is disabled. Keep keys out of source control and use a different key for each installation.

Keep an independent recovery copy of the original credentials in a password manager. RGOS chat backups exclude the vault and its key. Losing either the file or its key can make entries unrecoverable. A new installation needs its own credentials. The running worker and administrators of its host are trusted with access. The Vault does not change what a key is allowed to do at its provider. A bot command that names a key can do anything that key permits.

## Verify

Run `npm --prefix rgos run check:mvp` and `npm --prefix rgos run test:vault` with the project's headless Chromium installed. Tests use temporary storage, a simulated API response and generated test data.
