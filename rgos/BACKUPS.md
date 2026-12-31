# Recover your private RGOS data

## On your Mac

1. Finish active tasks and let this copy of RGOS start its own worker. Choose **RGOS → Private host → Create encrypted backup…**. Pick a new file outside the app's data folder.
2. Save a unique random password in a password manager that you can reach if you lose this Mac. Use 16–256 characters on one line. Spaces matter. RGOS cannot reset the password.
3. Choose **Verify backup…** and open your file. Compare the counts. Keep another verified copy on a separate protected drive. A backup stored only on this Mac can disappear with it.
4. To test recovery, choose **Restore a copy…** and select a private local folder outside cloud sync. RGOS creates a new **RGOS Recovery …** folder. It contains **decrypted** data. Protect that folder as carefully as the original.

The running installation stays in place. The app pauses routines and interrupted tasks in the restored copy. It does not start the copy, replay actions or merge histories. Restore only your own trusted archives.

Restored [webhook routines](WEBHOOKS.md) keep their history and start paused without working keys. Create a fresh key for each one, update the sender and resume only when ready. Removed webhooks stay removed and are excluded from the routine count.

### Orgo after recovery

Backups omit computer assignments, sign-in pauses, control proofs and Orgo credentials. Use the updated restore helper even for older archives. It creates a new private `bot-computers.sqlite` in the recovered folder that blocks shared previews from saved host keys. Keep this file with the restored data. A copy already restored by an older helper needs a fresh restore to get this protection.

Close private pages in Orgo first. For a dedicated computer, reopen the bot’s direct chat, choose **Bot computer** and assign it again. For shared viewing, open **Connections → Orgo** on the local host, enter the saved computer ID and choose **Allow shared previews**. Choose **Check status** when ready. Each approval persists for that computer in this installation. Paired devices cannot approve access. An active bot assignment always blocks shared previews. A temporary key you enter yourself creates a separate session connection.

## What travels with the backup

| Included | Keep separately |
| --- | --- |
| Bots, roles, groups, chats, saved skills, documents, local task history and routines | Account logins, Keychain, provider tools, connection settings, mobile pairing, push subscriptions and host configuration |
| Attachments saved to messages | Pending uploads, device drafts, unsent edits and external files |
| Imported notes, recall exclusions and references to connected memory | The connected Optimal Engine, its sealing keys and its records |

An archive can contain sensitive content you pasted in chat, historical receipts, excluded messages and file contents. An exclusion limits recall. It leaves the original conversation in history. Later changes, including new exclusions, will be missing from older copies.

## Switch to a recovery copy

Use the same release that made the backup for the first recovery. Inspect it offline, on an isolated account or machine. Keep the old installation and a separate verified backup until you have checked the new one.

1. Save unsent work. Stop the original worker and any automatic restart. For Linux, also stop the gateway and backup timer. Never run two copies of the same work.
2. Keep the old data directory intact under a separate name. Place the **entire recovered folder** in the empty location for the worker's data directory. On Mac the default is `~/.rgos/data`. On the default Linux host it is `/var/lib/rgos-owner/data`. Keep ownership with that worker and restrict folders to mode 0700 and files to 0600. Do not mix in old database sidecars.
3. Open the recovered installation privately. Review tasks, exclusions, bot roles, saved documents and a sample of attachments. Reconnect the right accounts, memory workspaces and devices as needed. Check the actual state of any pending external action with its provider before resuming. Re-enable routines individually.
4. If the checks fail, stop the worker and set the recovered folder aside. Return the previous intact directory to its original location before restarting.

## Local command

From `rgos/` after [setup](README.md#first-install-and-checks), run as the worker's user. Use a private, owner-only, single-line UTF-8 password file, mode 0600. Keep it separate from the archive. The example expects an existing, private recovery directory and a new output name. For automation, use [nightly backups on Linux](hosting/backups.md).

```sh
vault="$HOME/private-recovery"
file="$vault/rgos-$(date +%Y%m%d-%H%M%S).age"
node server/backup.mjs create --data "$HOME/.rgos/data" --file "$file" --password-file "$HOME/.backup-password"
node server/backup.mjs verify --file "$file" --password-file "$HOME/.backup-password"
node server/backup.mjs restore --file "$file" --into "$vault/recovered" --password-file "$HOME/.backup-password"
```

Use `--stdin` for a secret supplied through a private pipe. Never put a password on the command line, in chat or in a script. A successful command returns the inventory with `ok` set to true. An error returns a nonzero exit status. A new archive needs a filesystem that supports hard links. Retry when the worker is quiet if data changes during capture.

The helper checks the current chat and task schemas and [copies live SQLite databases](https://nodejs.org/docs/latest-v24.x/api/sqlite.html#sqlitebackupsourcedb-path-options). It streams an [archive](https://github.com/mafintosh/tar-stream) through [age passphrase encryption](https://github.com/FiloSottile/typage). Verification reads the whole file, checks both databases and matches the attachment inventory to actual files. It cannot confirm the contents are the ones you intended to keep.

Allow room for two database copies, the archive and 1 GiB of working space. Verification needs room to unpack the whole archive. Private temporary folders contain plaintext during the operation. A crash or power cut may leave one behind. Keep the temporary and destination volumes private and encrypted. Check for incomplete recovery folders before relying on a copy.
