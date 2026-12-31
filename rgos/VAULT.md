# Shared vault

Open **Vault** in the sidebar or **Chat tools → Shared vault** in a chat. Choose **Add item**, select a category and enter a display name that is safe for agents to see. Use search to find entries by name, website, variable or account information. Select an entry to edit or remove it. When editing, leave the masked field empty to keep its saved value.

| Category | What you can save |
| --- | --- |
| Logins | Website, username and masked password |
| Payments | A payment reference with provider, last four digits or wallet email. The default is a preference only. RGOS cannot charge it. Never enter a full card number or security code. |
| Contact info | A name, email, phone, company and address |
| Env secrets | A variable name, masked value and optional display name. Existing vault entries appear here. |

Click **Save to vault**. Ask any bot “What’s in the vault?” to see available names and connected actions. The same vault serves direct and group chats on this installation, including newly created bots.

A paste in the main message box can open the vault before the text enters a draft or transcript. RGOS recognizes a single uppercase variable assignment such as `SERVICE_KEY=…`, common token prefixes, 64-character tokens and labeled values such as `password: …`. Review the name and value before saving. Cancel discards the intercepted paste and leaves earlier draft text alone. For arbitrary passwords, open the vault first. Detection cannot recognize every secret. Typed text, imported notes, files and previously sent messages remain in their normal flows. If a secret reached a model or chat, rotate it at the provider.

## Connected actions

For Hetzner, use a [Read token](https://docs.hetzner.com/cloud/api/getting-started/generating-api-token/), choose **Connect Hetzner server status**, and enter the numeric server ID. RGOS checks that server with Hetzner before saving. In a chat, ask for its status using the entry name. With a single connected server, mentioning Hetzner also works. The worker performs a fixed GET request and passes the power state to the model. If multiple entries match, use a distinct label.

Other entries are stored only. RGOS uses variable names as references and keeps their values out of agent processes. Models can see labels, categories, variable names and the default preference. The vault does not include passwords, token values, account details, payment digits or contact fields in agent prompts. Signed-in owner devices can view non-secret fields. The owner and bots can list names, and the owner can remove an entry after confirmation. Removing an entry does not revoke the credential at its provider. The vault has no reveal endpoint. Choose names that are safe to share with all enabled models. Prior model replies may still contain labels and past status results.

## Storage and recovery

Each installation has a separate encrypted file named `vault.enc` in the worker data directory. The Mac app creates a random key in the login Keychain under **RGOS Shared Vault**. Standalone workers can use a unique base64-encoded 32-byte random key in `RGOS_VAULT_KEY` supplied privately at launch. Keep it stable across restarts. Without a key the vault is disabled. Keep keys out of source control and use a different key for each installation.

Keep an independent recovery copy of the original credentials in a password manager. RGOS chat backups exclude the vault and its key. Losing either the file or its key can make entries unrecoverable. A new installation needs its own credentials. The running worker and administrators of its host are trusted with access. The feature does not change provider permissions or grant shell access.

## Verify

Run `npm --prefix rgos run check:mvp` and `npm --prefix rgos run test:vault` with the project's headless Chromium installed. Tests use temporary storage, a simulated API response and generated test data.
