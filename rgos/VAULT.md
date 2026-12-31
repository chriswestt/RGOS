# Shared vault

Open **Vault** in the sidebar or **Chat tools → Shared vault** in a chat. Choose **Add item**, select a category and enter a display name that is safe for agents to see. Use search to find entries by name, website, variable or account information. Select an entry to edit or remove it. When editing, leave the masked field empty to keep its saved value.

| Category | What you can save |
| --- | --- |
| Logins | Website, username and masked password |
| Payments | A payment reference with provider, last four digits or wallet email. The default is a preference only. RGOS cannot charge it. Never enter a full card number or security code. |
| Contact info | A name, email, phone, company and address |
| Env secrets | A variable name, masked value and optional display name. Existing vault entries appear here. |

Click **Save to vault**. Ask any bot “What’s in the vault?” to see available names and connected actions. The same vault serves direct and group chats on this installation, including newly created bots.

Paste API keys straight into any chat and press **Send**. RGOS saves each one to Vault before the message is stored, then replaces it with its name, for example `[POSTIZ_API_KEY saved in Vault]`. The bot sees that name, never the value. RGOS takes the name from `NAME=value`, from a known key format or from your wording, such as “connect to Postiz, here’s my key”. If it cannot tell, it saves `API_KEY` and the bot asks which service it is for. You can paste several at once. A new key for a name already in use replaces the old one. Multi-line private key files do not fit; add those in Vault.

Detection cannot recognize every secret. An unlabeled password looks like ordinary text. Files, imported notes and old messages may contain unfiltered values. Rotate a credential at its provider if it reached a model or transcript.

## Connected actions

For Hetzner, use a [Read token](https://docs.hetzner.com/cloud/api/getting-started/generating-api-token/), choose **Connect Hetzner server status**, and enter the numeric server ID. RGOS checks that server with Hetzner before saving. In a chat, ask for its status using the entry name. With a single connected server, mentioning Hetzner also works. The worker performs a fixed GET request and passes the power state to the model. If multiple entries match, use a distinct label.

For a Composio project, edit `COMPOSIO_API_KEY` and choose **Connect all Composio profiles** to enable the [connected apps directory](CONNECTED-APPS.md). For Postiz, paste `POSTIZ_API_KEY`. For a self-hosted Postiz also paste `POSTIZ_API_URL=https://your-postiz.example/api`. Bots then see your channels and queue live. They can prepare drafts, scheduled posts, posts for now and deletions. Each shows the exact account, time, caption and media with an **Approve** button. Nothing changes in Postiz before you tap it. Attach an image or video up to 25 MB to your message, or give a public link.

Ask “How is our server doing?” for live memory, disk and uptime of the machine RGOS runs on. This is read-only. Bots cannot run commands on the server from chat.

Other entries are saved for all bots, with no live action until RGOS has a connector for that service. RGOS uses variable names as references and keeps their values out of agent processes. Models can see labels, categories, variable names and the default preference. The vault does not include passwords, token values, account details, payment digits or contact fields in agent prompts. Signed-in owner devices can view non-secret fields. The owner and bots can list names, and the owner can remove an entry after confirmation. Removing an entry does not revoke the credential at its provider. The vault has no reveal endpoint. Choose names that are safe to share with all enabled models. Prior model replies may still contain labels and past status results.

## Storage and recovery

Each installation has a separate encrypted file named `vault.enc` in the worker data directory. The Mac app creates a random key in the login Keychain under **RGOS Shared Vault**. Standalone workers can use a unique base64-encoded 32-byte random key in `RGOS_VAULT_KEY` supplied privately at launch. Keep it stable across restarts. Without a key the vault is disabled. Keep keys out of source control and use a different key for each installation.

Keep an independent recovery copy of the original credentials in a password manager. RGOS chat backups exclude the vault and its key. Losing either the file or its key can make entries unrecoverable. A new installation needs its own credentials. The running worker and administrators of its host are trusted with access. The feature does not change provider permissions or grant shell access.

## Verify

Run `npm --prefix rgos run check:mvp` and `npm --prefix rgos run test:vault` with the project's headless Chromium installed. Tests use temporary storage, a simulated API response and generated test data.
