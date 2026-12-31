# RGOS for one Mac

Build a local Mac app for the Mac and macOS account that will run RGOS. It has one native window with a local WebKit view, uses the installed Node executable and includes the production client and server. Opening it starts neither a browser nor Terminal. A browser shortcut by itself cannot start a stopped Node server.

Use **Tab** and **Shift–Tab** in the Mac window to reach buttons and switches. RGOS enables [full Tab navigation](https://developer.apple.com/documentation/webkit/wkpreferences/tabfocuseslinks) in its own window. In Safari, try [Option–Tab](https://support.apple.com/guide/safari/cpsh003/mac) if Tab skips a control.

## One personal setup

This Mac runs one private worker. Your bots, group chats, local task board, approvals and notifications continue to work together. A [paired phone](../PHONE.md) uses this same worker and its data. There is no connection to anyone else’s installation.

After upgrading, quit older copies and restart the worker from this app. The launcher leaves old network workspace and task-service Keychain entries untouched. It neither reads them nor copies records from those services. Previously stored local data stays in place. If you see **Using existing server**, that process still controls its own configuration. Stop it before expecting the new launcher’s behavior.

## Keep a private worker available

Choose **RGOS → Private host**. All three options start off. The Mac can run tasks with its browser closed. Keep the app open and the account signed in. Lock the screen when away.

| Option | Behavior |
| --- | --- |
| **Open RGOS at login** | On macOS 13 or later, asks [Service Management](https://developer.apple.com/documentation/servicemanagement/smappservice/mainapp) to open RGOS after this user logs in. Confirm the installed copy in [Login Items](https://support.apple.com/guide/mac-help/open-items-automatically-when-you-log-in-mh15189/mac). Check approval again after replacing the app. If macOS flags a login launch, the worker starts without opening the browser. |
| **Restart after unexpected exit** | Restarts only the app’s own worker after a crash. Retries wait 3, 15 and 60 seconds, with at most three attempts in five minutes. **Open RGOS** lets you retry manually. Intentional quit stops recovery. Inspect interrupted work before resuming it. |
| **Prevent idle sleep on AC power** | Requests an [idle sleep hold](https://developer.apple.com/documentation/foundation/processinfo/activityoptions/idlesystemsleepdisabled) while the app owns a running worker and macOS reports AC power. Power is checked about every 15 seconds. Display sleep remains available. Switch it off or quit to release it. |

**Check host readiness…** checks the local listener, ownership, login item, power and local settings status. Check accounts and disk space in **Settings → General → Launch checks**. A closed lid, manual sleep, logout, power loss, lost network connection or failure of the launcher itself can stop work. These options do not change network exposure. For work that must continue with the Mac off, see [Private Linux hosting](../hosting/README.md).

## Protect your chats

Choose **RGOS → Private host → Create encrypted backup…**. Store your password separately. Use **Verify backup…** to check the saved file. **Restore a copy…** creates a new decrypted folder with schedules paused. [What is included and how to switch to the copy](../BACKUPS.md)

## Install

Have Node.js 24 or later, Apple Command Line Tools with Swift and the [project dependencies](../README.md#first-install-and-checks) installed. From the checkout root, run

```sh
cd rgos
npm run build
node mac/test.mjs
node mac/window-test.mjs
./mac/install.command
```

The last command creates `~/Desktop/RGOS.app`. On an iCloud Desktop, the signed app lives in `~/Applications/RGOS.app` and the Desktop holds a launch link. This keeps the machine-specific bundle outside the synced folder. To use a different existing folder, pass its absolute path, for example `./mac/install.command "$HOME/Applications"`. The installer builds and ad hoc signs the app locally. It never starts RGOS or replaces an existing app. Keep the app in a trusted folder. This is a build for this Mac, without distribution signing or notarization.

**Double-click RGOS.app.** The chat opens in one Mac window. Reopening it brings the same window forward. Closing the window leaves the worker in the menu bar. Select **RGOS → Open RGOS** to return. Use **RGOS → Open in Default Browser** for saved browser projects or features that need a browser. A site link you click opens in the default browser. Provider sign-in may also open a browser.

### Changing from the browser launcher

- Quit the earlier menu bar app once its tasks finish. Starting two builds together can leave the previous worker serving its older interface. Check **Settings → General → About** after switching.
- Chats, tasks, attached files and accounts remain on this Mac’s private worker. The new window has its own WebKit storage. Drafts, local photos, Studio projects, voice choices and preferences saved in an existing browser stay there. Finish unsent work and export any projects you need from that browser before switching. Keep original media files.
- **Settings → General → Notifications → Manage alerts** opens the menu for Mac task alerts on the app’s own worker. Names stay hidden by default. Enable permission, then test a recent chat. A notification can open a reply in the current window without replacing an unsent draft. Finish or close any active editor to follow a deferred link.
- Use the attachment picker to select one or more documents. Downloads ask for a new filename. Finish one save before starting another. Closing, hiding or minimizing the window interrupts screen capture and private control. Reopening keeps the bot paused until handback. Save edits before quitting the entire app.
- Availability of recording and speech depends on macOS, WebKit and permissions. On a restricted device use a supported browser through the explicit menu command. The automated Mac window test uses an isolated, invisible web view and substituted file destinations. Verify real file dialogs, print preview, dictation, external sign-in and notification delivery on the target Mac.

## Open, restart and quit

- **Open RGOS** checks [the local server](http://127.0.0.1:4317). It reuses a responding RGOS instance, starts the bundled copy if the port is free and refuses an unrelated response. It brings the window forward if it already exists.
- **Restart local server** works only for the worker this app started. Let active jobs finish before restarting. Interrupted work can pause for manual resume.
- **Recent activity** shows the latest 20 startup and shutdown events in memory. It never includes worker output, task details or chat names.
- **Quit RGOS** stops the worker the app started. Closing the chat window leaves that worker running. A server started separately stays under its original controls. For example, stop `npm start` with Control-C in its own Terminal, then choose **Open RGOS**.
- If you received **Update RGOS.app** with your local build, follow the instructions below. For a manual reinstall, quit the previous app, move that app and any Desktop link aside, rebuild the client and run the installer again. Do the same if Node moves. The app records the Node path when it is built.

The worker binds to 127.0.0.1 and uses the same private `~/.rgos/data` as the default command-line server. Keep this account private. Other local processes can reach the server. Never forward the unauthenticated port. Opening at login and preventing idle sleep on AC power are optional and off by default. There is no public phone endpoint. The interface and local data stay available without a provider connection. External requests such as model responses and new account connections require service access.

## Update the Mac app

1. Save drafts, export local projects and finish active work. Keep a separate backup of your private data. Choose **Quit RGOS** from the menu bar. Closing the window leaves RGOS running.
2. Leave **Update RGOS.app** beside its matching **RGOS.app** in the new build folder. Open **Update RGOS.app**, check the version numbers and choose **Update RGOS**.
3. Open RGOS from your usual shortcut and check **Settings → General → About**. If prompted by macOS, review any new permission requests.

This optional tool updates an older signed copy at `~/Applications/RGOS.app`. It checks both app signatures, the new build’s code hash and the local Node path. It stops if the app is running, the local port is busy or either copy changes during review. It never quits RGOS or edits your profile. The Desktop link continues pointing at the same path.

Choose **Show Previous App** at the end to reveal the saved version. It lives in a hidden `.rgos-update-…` folder in your personal Applications folder. Keeping an old app does not undo data changes after launching a newer app. Avoid opening the older version against upgraded data.

To package an update on the target Mac, create a fresh local build folder, pass its absolute path to `rgos/mac/install.command`, then pass the same path to `rgos/mac/build-updater.sh`. The second command tests an upgrade in a disposable folder and signs the companion app. Both apps are for local use on that Mac.

## Reading text and pairing an iPhone

The installer compiles and signs the Vision text reader inside the app. Choose **Read a document** in the chat menu and review the scan before using it. Recognition happens on this Mac. A paired phone sends the file privately to this Mac only if you choose to scan it.

For a phone, open **Settings → General → Set up iPhone**. See [pairing from this Mac](../PHONE.md#pair-from-the-mac-app) for the Tailscale requirements, certificate notice and how to revoke access.

## Local task alerts

**Group details → Members → Notifications** defaults to **Summary**. Choose **By bot** to allow all replies, only replies to your requests or none from each member. A muted chat stays silent on that device. Enabling names may show the bot and group on the lock screen.

### With the window closed

1. Double-click **RGOS.app**. Check for **Local server running** in the Mac menu bar. If you see **Using existing server**, wait for any active work to finish, stop the separate server where you started it and choose **Open RGOS**. The native alert connection belongs to the worker the menu bar app starts.
2. Choose **RGOS → Mac task alerts → Enable Mac alerts**. Confirm, then allow notifications when [macOS asks for permission](https://developer.apple.com/documentation/usernotifications/asking-permission-to-use-notifications). Launching the app alone leaves alerts off on a new install.
3. Choose **Test alert**. Clicking that test opens RGOS. Clicking a task alert opens the matching reply when available, otherwise its conversation. The launcher reuses the chat window.
4. To check a specific conversation, run a task with Mac alerts enabled and choose **Mac task alerts → Test recent chat**. Choose an unmuted entry, check the notification and open it. This checks the Mac menu bar app separately from browser alerts. It never includes the chat text.

Keep the menu bar app running and the Mac awake. Closing the browser is fine. Quitting RGOS stops new alerts. A [local notification](https://developer.apple.com/documentation/usernotifications/scheduling-a-notification-locally-from-your-app) reports a completed, paused or failed task. The default alert contains generic text. It never includes messages, prompts, files or provider errors.

- **Show chat names** adds a chat name to new alerts. This can expose names on the lock screen. Turning it off clears existing RGOS notifications.
- **Mute chats** lists chats seen since alerts were enabled in this session. Choose a chat to mute it. A checkmark means muted. Choose it again to unmute. Muted IDs survive a restart. Until another task arrives, a muted chat can appear with only its short ID. The menu keeps up to 24 recent chats and 256 mutes.
- **Turn off Mac alerts** stops delivery, hides names and clears existing RGOS notifications. Your mutes stay in place.

The worker passes status, opaque chat and run IDs, a short chat name and, when available, a reply ID and bot name through an inherited pipe. It opens no new network listener. RGOS stores only the two switches and muted chat IDs in this Mac account’s app preferences. It keeps recent chat names and up to 256 alert identifiers in memory. The [notification click handler](https://developer.apple.com/documentation/usernotifications/handling-notifications-and-notification-related-actions) uses validated chat and optional message IDs to open a local route.

If a test doesn’t appear, check **System Settings → Notifications → RGOS** and Focus. If permission was denied or revoked, allow notifications in System Settings and choose **Enable Mac alerts** again.

### Browser alerts

Browser and native Mac alerts have separate switches and mute lists. Enabling both can produce two alerts. To use only the menu bar app, leave **Settings → General → Task alerts** off in each local browser.

For browser delivery, enable **Settings → General → Task alerts** in RGOS. Approve the browser prompt, then use **Test alert**. Keep at least one RGOS window or tab open in that browser. The browser keeps a short list of task IDs and statuses to suppress duplicates across tabs.

If nothing appears, check browser permission, macOS notification settings and Focus. This mode uses the browser’s [local notification API](https://developer.mozilla.org/en-US/docs/Web/API/ServiceWorkerRegistration/showNotification). For a hosted installation with [Web Push](https://developer.apple.com/documentation/usernotifications/sending-web-push-notifications-in-web-apps-and-browsers), use the [private HTTPS setup](../README.md#one-private-host-for-phone-and-desktop). On iPhone or iPad, launch the [Home Screen web app](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/) before turning on alerts.

## Native images and scene videos

On supported Macs with Apple Image Playground, **+ → Create visuals** and **Edit avatar → Generate** can open a signed local helper to generate stills. A foreground window is required. The worker uses one private, marked Studio scratch folder for the description and PNG, removes it after each attempt and sweeps interrupted work on startup under the exclusive lock. Source-only workers do not include the helper. Phones may assemble MP4s from photos on a host with FFmpeg. No outside video model or paid generation API is called.

## Optional Orgo computer

A direct chat’s [Bot computer](../COMPUTERS.md) can reserve an existing machine for that bot, pause capture for a dashboard login and resume with an owner note. An approved visit needs Control write on an eligible Linux machine. The general viewer below remains read-only.

1. Start the local worker from **RGOS.app**. Finish active work before saving changes. A restart can pause tasks.
2. Choose **RGOS → Connect Orgo…** in the Mac menu bar. Paste the **Computer ID** of an existing Orgo computer and its **Orgo API key**. Use a key scoped to the computer’s workspace. The ID is a UUID. The key begins with `sk_`.
3. Choose **Save and Restart**. This replaces the **RGOS Orgo** item in the local Keychain. Open **Computer** in RGOS to check access. Saving alone makes no Orgo request and provisions no computer.
4. To rotate a key, save the new pair and verify it before revoking the previous key in Orgo. **RGOS → Remove Orgo settings…** deletes this Mac’s Keychain item and restarts the app-owned worker. It leaves the remote computer, billing and API key unchanged.

The launcher never imports an older key from `computer.sqlite`. If RGOS reports a previously saved key, choose **Computer → Remove saved key → Confirm removal** and consider rotating that key. If a Keychain item is locked or damaged, chat still opens. Restore Keychain access and restart the server, or replace the pair. A separately started worker keeps its own settings.

## Optional Composio setup

1. Let the app start its own local worker. Wait for active tasks to finish.
2. Choose **Set up Composio** in **Connect apps → Apps via Composio**, or **RGOS → Connect Composio…** in the menu bar. Supply the project API key and a stable, private user ID unique to this owner. Keep the same ID when replacing a key.
3. Choose **Save and Restart**. The two values are saved together in the local **RGOS Composio** [Keychain item](https://developer.apple.com/documentation/security/adding-a-password-to-the-keychain). macOS may ask for access again after a rebuild. If access is denied, local chat can still open with Composio unavailable.
4. Open **Connect apps → Apps via Composio** inside RGOS to check the connection. Saving the settings alone does not verify the key or authorize an external app.
5. Choose **RGOS → Remove Composio settings…** to erase this local entry and restart an app-owned worker. Revoke keys or linked accounts separately in Composio. A separately started server uses its own settings.

## How saved connections reach the worker

The app uses separate Keychain items for **RGOS Orgo** and **RGOS Composio**. It launches Node with a limited environment. A one-time pipe supplies the configured values for `ORGO_API_KEY`, `RGOS_ORGO_COMPUTER_ID`, `COMPOSIO_API_KEY` and `RGOS_COMPOSIO_USER_ID`. The Orgo pair goes directly to the computer connection in memory and stays out of the process environment. The launcher keeps keys out of command arguments, browser storage and logs. Never put keys in the checkout. For other host environment settings, use the [server setup](../README.md#one-private-host-for-phone-and-desktop) instead.

## Verify locally

`node mac/test.mjs
node mac/window-test.mjs` builds in a temporary folder, verifies the bundle and icon, runs the bundled worker on a disposable port, and exercises repeated opens, restarts, port conflicts and settings changes with a fake store. It checks all four connections independently, including locked or invalid Orgo and task settings and the one-time Orgo handoff. A synthetic task with no connected provider verifies the alert pipe before and after restart. A mock backend checks permission, privacy, duplicates, mute settings and click routes. The helper leaves live profiles, Keychain and Notification Center alone. The native dialogs, actual alert delivery, browser handoff and real Keychain prompt still require a foreground check on the intended Mac.
