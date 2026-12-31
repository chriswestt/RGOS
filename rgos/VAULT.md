# Shared vault

In any chat, open **+ → Shared vault**. Enter a short public label and a single-line password or API key. Click **Save to vault**. Ask any bot “What’s in the vault?” to see available names and connected actions. The same vault serves direct and group chats on this installation, including newly created bots.

A paste in the main message box can open the vault before the text enters a draft or transcript. RGOS recognizes common token prefixes, 64-character tokens and labeled values such as `password: …`. Review the name and value before saving. Cancel discards the intercepted paste and leaves earlier draft text alone. For arbitrary passwords, open the vault first. Detection cannot recognize every secret. Typed text, imported notes, files and previously sent messages remain in their normal flows. If a secret reached a model or chat, rotate it at the provider.

## Connected actions

For Hetzner, use a [Read token](https://docs.hetzner.com/cloud/api/getting-started/generating-api-token/), choose **Connect Hetzner server status**, and enter the numeric server ID. RGOS checks that server with Hetzner before saving. In a chat, ask for its status using the entry name. With a single connected server, mentioning Hetzner also works. The worker performs a fixed GET request and passes the power state to the model. If multiple entries match, use a distinct label.

Other entries are stored only. The owner and bots can list names, and the owner can remove an entry after confirmation. Removing an entry does not revoke the credential at its provider. The vault has no reveal endpoint. Choose names that are safe to share with all enabled models. Prior model replies may still contain labels and past status results.

## Storage and recovery

Each installation has a separate encrypted file named `vault.enc` in the worker data directory. The Mac app creates a random key in the login Keychain under **RGOS Shared Vault**. Standalone workers can use a unique base64-encoded 32-byte random key in `RGOS_VAULT_KEY` supplied privately at launch. Keep it stable across restarts. Without a key the vault is disabled. Keep keys out of source control and use a different key for each installation.

Keep an independent recovery copy of the original credentials in a password manager. RGOS chat backups exclude the vault and its key. Losing either the file or its key can make entries unrecoverable. A new installation needs its own credentials. The running worker and administrators of its host are trusted with access. The feature does not change provider permissions or grant shell access.

## Verify

Run `npm --prefix rgos run check:mvp` and `npm --prefix rgos run test:vault` with the project's headless Chromium installed. Tests use temporary storage, a simulated API response and generated test data.
