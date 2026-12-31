# RGOS on iPhone

## Pair from the Mac app

Use this path if you have the Mac app. Keep the Mac awake with RGOS running. Your phone and Mac need [Tailscale](https://tailscale.com/download) on the same private network. The pairing flow never changes your Tailscale account settings.

1. Sign in on both devices. Restrict access to the Mac’s HTTPS port to your own devices. Review [MagicDNS and HTTPS certificates](https://tailscale.com/docs/how-to/set-up-https-certificates). A certificate can put the full device name in public logs. Use a non-sensitive name. RGOS checks for the Tailscale command line tool and refuses to replace existing Serve routes.
2. On the Mac open **Settings → General → Set up iPhone**. Check the proposed HTTPS address. Choose **Start private access** to run [Tailscale Serve](https://tailscale.com/docs/features/tailscale-serve) for the new protected listener. The existing local app remains on loopback. The QR code contains only the address. The network can reach the pairing screen while sharing is on.
3. Scan with your iPhone and open in Safari. Expect **Pair with RGOS**. Stop if you see a certificate warning or someone else’s chats. Use [Share → Add to Home Screen](https://support.apple.com/guide/iphone/open-as-web-app-iphea86e5236/ios), enable **Open as Web App** if shown and launch RGOS from its icon.
4. Tap **Request pairing code**. Enter the six digits shown on your phone into the Mac app. Choose **Approve iPhone** only for the device in your hand. The code expires within two minutes and an unused link closes after five minutes. One phone gets access to the workspace, including chats, files and connected apps. Provider account and Orgo key changes stay on the host.
5. For alerts on [iOS 16.4 or later](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/), tap **Settings → General → Task alerts** from the Home Screen app and grant permission. Press **Test alert**, then test a real task with the phone locked. Push services receive the host’s HTTPS address as the application contact. Names are hidden by default. You can mute specific chats or choose to show names on the lock screen.
6. Save any background videos you need from **+ → Video exports** before signing out. Phone exports are private to the paired session and expire within 24 hours. Disconnecting, signing out or restarting the worker also removes them. On a shared device, check **Settings → Account → Studio projects** before leaving. Each remote edit starts with autosave off. Manual saves and edits with **Autosave this edit** enabled can leave filenames, captions and resized overlay images accessible to anyone using that browser profile. **Clear Studio projects** shows a count. **Delete all Studio projects** clears all bots’ saved edits and recovery copies at that site in this browser. Original media and exports remain on disk. Sign-out and revocation leave saved projects in place. Clearing from Settings requires access.
7. Choose **Stop sharing** on the Mac to disconnect, or sign out under **Account** on the phone. Signing out gives you five minutes to pair again. Access ends after seven days or when RGOS restarts. The Mac discards active phone subscriptions on revocation. Push services may still deliver previously queued alerts for up to an hour. A new pairing needs a fresh alert opt-in. Browser-local items such as appearance and saved Studio edits stay on the device.

Set group alerts under **Group details → Members → Notifications**. Choose **Summary** for one completion alert or **By bot** to choose whose replies to receive. These choices apply to this owner’s devices. A phone mute still wins. If you turn on names, a member alert can show both the bot and group on the lock screen.

Tapping a task notification in an open app switches chats without reloading the composer. When an editor is open, finish or close it to see the link to the other chat. A general **Test alert** leaves the current chat in place. To check a specific bot, choose **Check a bot alert**, select an unmuted bot and press **Send bot test**. Tap the alert to open that chat. This check targets the current device and follows its name setting. Confirm delivery on the lock screen even if the service accepted the request. If the delivery service reports an expired registration, **Task alerts** turns off. Enable it again, check name and mute preferences and send a new test. A temporary delivery error leaves the registration active.

**Drafts on the phone** are optional. Enable [draft recovery](README.md#recover-a-draft) for this login in **Settings → General**. Use **Saved draft** after a reload. Sign-out clears saved copies. After stopping private access, session expiry or a worker restart, the phone cannot unlock copies from that login. Keep important work separately before disconnecting.

This mode has been tested with a local HTTPS proxy and simulated push services. A working Tailscale account, physical Safari install and locked-device delivery must be verified on the intended devices.

## Manual owner mode

Run `npm run phone:check` from `rgos`. It checks this shell’s settings, web build files and optional [Tailscale CLI](https://tailscale.com/docs/reference/tailscale-cli?tab=macos) status. It hides addresses, account details and keys. It cannot verify a running server, network access or alert delivery.

**Never forward the local launcher.** For a separately managed deployment, run one awake host in owner mode for both the phone and the desktop. Keep the server on loopback behind private HTTPS. Restrict access to your devices, preserve `Host` and `Origin`, stream `/api/events` without buffering and rate-limit sign-ins at your proxy where possible.

## Optional Tailscale setup

1. If the check reports `NeedsLogin`, sign in on both devices to the same private network. Restrict access to the host’s HTTPS port. Enable [MagicDNS and HTTPS](https://tailscale.com/docs/how-to/set-up-https-certificates) only if you accept the certificate’s full device name appearing in public transparency logs. Use a non-sensitive device name.
2. [Build RGOS](README.md#first-install-and-checks) and stop any worker using the same data directory. Save a unique random key of at least 32 characters in your password manager. In a private macOS **zsh** terminal inside `rgos`, run the following block. Enter `https://` followed by the host’s full DNS name without a path or trailing slash. For alerts give a real `mailto:` address or HTTPS contact URL. Input stays hidden.

```zsh
(
  set +x
  set -e
  export RGOS_PORT=4318
  read -rs 'RGOS_ORIGIN?Private HTTPS origin > '
  print
  read -rs 'RGOS_OWNER_KEY?Owner key > '
  print
  read -rs 'RGOS_PUSH_CONTACT?Push contact (optional) > '
  print
  export RGOS_ORIGIN RGOS_OWNER_KEY RGOS_PUSH_CONTACT
  node server/phone-check.mjs --require-owner
  exec node server/index.mjs
)
```

3. The check gates local startup only. Wait for RGOS to start. Verify the Tailscale hostname matches, the host is connected and HTTPS port 443 is unused. In another private terminal run `tailscale serve --https=443 http://127.0.0.1:4318`. [Serve](https://tailscale.com/docs/features/tailscale-serve) keeps traffic inside your tailnet and [preserves Host for HTTP backends](https://github.com/tailscale/tailscale/blob/main/ipn/ipnlocal/serve.go#L983-L1004). Never use public Funnel. Keep both terminals open. Stop Serve with Control-C before stopping RGOS.

## Verify on the phone

Open the exact HTTPS address in Safari. Expect **Sign in to RGOS** in a fresh session. Stop if you see a certificate warning or unauthenticated chats. Choose [Share → Add to Home Screen](https://support.apple.com/guide/iphone/open-as-web-app-iphea86e5236/ios), enable **Open as Web App** if shown, then tap **Add**. Launch the icon and enter your owner key. Sessions end after seven days or server restart.

For [iOS 16.4+ Web Push](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/), turn on **Settings → General → Task alerts** and allow notifications. With the phone locked, verify that a task finishing, pausing or failing sends a generic alert and tapping it opens the right chat. Check Focus and notification settings if delivery fails. The host must stay awake and able to reach Apple’s push service. Model [sign-ins](PROVIDERS.md) remain separate on the host.

## Signed-in devices

On a private HTTPS host, open **Settings → Account → Signed-in devices**. A login covers tabs that share the same browser cookie. Browser and platform labels are estimates. Numbers distinguish simultaneous logins with the same label. **Last active** reports a request to RGOS, which can happen in the background.

1. Refresh the list and check **This device**. Check the sign-in and expiration times on the other devices.
2. Select **Sign out** next to a login or **Sign out all other devices**. Review the entries before confirming. A new login during review stays connected. If a selected login has changed, refresh the list and review again.
3. The selected sessions lose access to chats, draft recovery, video exports, computer reviews and future alerts. Connected tabs return to sign-in. Your own session stays open. A running bot can finish its task. A queued notification may still arrive.

**Lost phone?** Sign out its login. If the owner key might be exposed, [rotate the credential on the host](hosting/README.md) and restart the worker. A person who has the key can sign back in. Sign-out cannot remotely erase screenshots, downloads, Studio projects or content already displayed on an offline phone.

Owner sessions expire after seven days or when the worker restarts. Sign back in and turn on **Task alerts** again for that browser. An old stored push registration alone cannot authorize hosted alerts. To disconnect a phone paired directly to a Mac, use **Stop sharing** on the Mac instead.
