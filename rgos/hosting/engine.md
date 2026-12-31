# Private Optimal Engine memory

Your personal worker can use a dedicated Optimal Engine for selected direct chats. This is optional. Without it, existing messages and local recall remain available. Read [how chat memory works](../MEMORY.md) before linking a chat.

## Prepare the Engine

Use an authenticated Engine under your control. Keep it reachable only by this setup. The [sample systemd unit](engine.service) runs an existing Linux release on loopback port 4200 with a separate `rgos-engine` service account. The worker installer leaves this service alone. Keep the Engine off the HTTPS gateway.

For the sample unit, keep the release in `/opt/optimal-engine/current` read-only to the service, its private state in `/var/lib/rgos-engine` with mode 0700 and its own root-only settings in `/etc/rgos-engine/engine.env` with mode 0600. Follow your Engine release's setup instructions for independent sealing keys, backups and authentication. Protect the original keys with backups. Replacing sealing keys can make stored data unreadable.

Use the matching Engine CLI to check readiness and workspace scope. For a source checkout start with `bin/optimal doctor`. Use the matching release command for an installed release. Confirm that anonymous access and wrong-workspace requests fail. Verify any background processing and model costs independently.

## Link a direct chat

1. Obtain the direct chat UUID from this worker. Create a new dedicated workspace and a unique credential restricted to that workspace. Keep administrator keys out of RGOS. Use a different workspace and key for every chat.
2. In a private editor, add both settings to the protected worker credential. Replace the example UUID, workspace and placeholder key. The URL must be a bare HTTPS origin or a loopback HTTP origin. Use a single line for the JSON map. Each key must be 16–512 printable non-space ASCII characters without single quotes.
3. Run the [private installation check](prepare.md). If already installed, update the matching credential and restart the worker after active tasks finish. Test with a harmless explicit remember request, then check the receipt in **Chat memory**. Verify that an unlinked chat has no connected save.

```text
RGOS_OE_URL='http://127.0.0.1:4200'
RGOS_OE_THREADS='{"00000000-0000-4000-8000-000000000001":{"workspace":"default:private-notes","key":"<replace-with-scoped-key>"}}'
```

Linked chats can send queries and explicit remember requests to the designated Engine. Remove both settings and restart to disconnect all chats. Existing transcripts, receipts, backups and Engine records stay in place. Revoke a retired credential separately on the Engine.
