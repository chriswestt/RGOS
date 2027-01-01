# Let a bot reply when an event arrives

For example, a new order can prompt a bot to flag missing details in your chat. The sender receives only an HTTP status. Keep RGOS running and awake. Each accepted event can use your model subscription.

## Create the routine

1. On the host, open one bot’s chat and choose **Chat tools → Routines → New webhook**.
2. Enter a name, the sender’s exact event name and the instructions you want the bot to follow. For Composio, the event name is the trigger slug.
3. Check the models, approve incoming events and choose **Save webhook**. **Run now** tests the instructions alone.
4. Copy **Webhook URL**. Choose **Create key**, confirm and put the key in the sender’s secret store. A paired phone cannot view or issue keys. Closing the panel hides the key. **Replace key** immediately invalidates the old one.
5. Send one harmless example. Check **History** and the bot’s reply before leaving the routine on. **Pause** blocks new runs. **Remove webhook** retires the key and leaves previous messages in chat.

The prompt includes the bot name, your instructions and the incoming event. RGOS treats the event as untrusted text, skips memory lookup, excludes the exchange from recall by default and accepts only a text response. It cannot use that response to delegate work, execute actions or start more steps. The approved model receives the event text. Chat shows the result and the routine name. Choose fields carefully. Credential filters cannot catch every secret.

## Receive events through Composio

This optional receiver runs on the same machine as RGOS. Connecting an app alone does not subscribe to triggers. Set up the [Composio account](CONNECTED-APPS.md) and an [active trigger](https://docs.composio.dev/reference/api-reference/triggers) for the same owner. Use a signed V3 subscription or the local development forwarder.

Have your secret manager supply an owner-only JSON file outside the repository, backups and sync folders. Use an absolute path without symbolic links, a private parent directory and file permissions of `0600`. Replace every example value below. Use the **Webhook key** without the Bearer prefix. Keep both secrets out of shell history, URLs, logs, screenshots and chat.

```json
{
  "signingSecret": "<Composio signing secret>",
  "owner": "<RGOS_COMPOSIO_USER_ID>",
  "workerPort": 4317,
  "listenPort": 4326,
  "routes": [
    {
      "triggerId": "<trigger ID>",
      "accountId": "<connected account ID>",
      "event": "GITHUB_COMMIT_EVENT",
      "fields": ["message", "author.name"],
      "url": "<copied RGOS webhook URL>",
      "key": "<copied RGOS webhook key>"
    }
  ]
}
```

Use the actual local port of your worker. For private HTTPS hosting, keep the copied HTTPS address in the file. The receiver uses its host header and connects only to the worker on loopback. Each trigger and destination must be unique. Select 1–12 scalar fields from the event’s `data` object using paths up to four levels deep. Arrays and missing fields are skipped. Long values are shortened. At least one usable field must remain.

From the source checkout’s `rgos` folder, check the file and then start the receiver with Node 24 or newer.

```sh
node hosting/composio-events.mjs --check "$HOME/.rgos/composio-events.json"
node hosting/composio-events.mjs "$HOME/.rgos/composio-events.json"
```

The first command validates local settings only. The second stays in the foreground. Restart it after changing keys or routes. No service starts automatically.

- **Local testing** — Have the secret manager supply the same signing value as `COMPOSIO_WEBHOOK_SECRET` to the signed-in [Composio CLI forwarder](https://docs.composio.dev/docs/setting-up-triggers/subscribing-to-events). In a second terminal run `composio dev triggers listen --forward "http://127.0.0.1:4326/composio/events"`. Stop both processes after the test.
- **Always on** — Use a separate HTTPS ingress that forwards only signed event requests to `POST /composio/events` on the local receiver. Preserve the raw bytes and webhook headers. Disable body and credential logging. Keep the RGOS app, worker and its webhook URLs private. The receiver checks the signature, a five-minute timestamp window, the owner, account, trigger ID and slug before forwarding selected data. It accepts signed bodies up to 512 KiB. Keep the host clock accurate.

## Private sender format

For a local automation or test, send a server-side POST to the exact copied URL. Use `Content-Type: application/json` and the copied **Authorization header**. [Keep credentials in the header](https://cheatsheetseries.owasp.org/cheatsheets/REST_Security_Cheat_Sheet.html). Omit cookies, browser headers and query parameters.

```json
{"id":"order-123","event":"order.created","text":"Order 123 is ready for review."}
```

Use exactly these three fields. IDs and event names start with an ASCII letter or digit and can also contain periods, underscores, colons and hyphens. Limits are 128 characters for IDs, 64 for event names, 4,000 for text and 32 KiB for the request. Use a fresh ID per event and the same ID on retries, even after a restart.

| Worker status | Next step |
| --- | --- |
| 202 | Accepted. Check chat for the result. |
| 200 | Already received or event name did not match. Stop retrying. |
| 400, 413, 415 | Correct the event, size or content type. |
| 401 | Check the key. After [recovery](BACKUPS.md), create a new key, update the sender and resume. |
| 409 | Finish the previous run, check pause status or review and save changed providers. |
| 429 | Back off. Each routine allows one event per minute and 24 in a rolling day. Too many invalid keys or concurrent requests also trigger this response. |
| 503 | Check worker health and disk space. Retry with the original ID. |

The Composio receiver also ignores unrelated signed events, rejects invalid signatures and returns 503 if the worker rejects its key. It has no durable delivery queue. If the host is offline or busy, recovery depends on the sender retrying.
