# Optional nightly backups

The [private host installer](README.md) leaves backups off. This setup is for the default `owner` worker on a dedicated Linux host. The [service](rgos-backup.service) reads `/var/lib/rgos-owner/data` with a read-only mount and verifies each new encrypted archive locally. It has no network access. Files over 100 MB are not in a backup. The receipt says how many. After a restore they show as not available. An attached file that is lost, not deleted, fails the backup, and the journal says how many are missing. Keep separate recovery plans for host configuration, provider logins and external services.

## Set up once

Choose a unique, random, single-line passphrase of 16–256 characters. Save it in a password manager you can reach if the host is lost. Anyone who controls the host can access its [systemd credential](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html#LoadCredentialEncrypted=). The credential is tied to this machine.

After the worker has run, review the units and run these commands in a private root Bash session. The [hidden prompt](https://www.freedesktop.org/software/systemd/man/latest/systemd-ask-password.html) passes the secret directly to [systemd-creds](https://www.freedesktop.org/software/systemd/man/latest/systemd-creds.html). Stop and inspect any existing setup before replacing it.

```bash
set -euo pipefail
umask 077
cd /opt/rgos/current/hosting
for path in /etc/rgos/backup.passphrase.cred /var/backups/rgos-owner /etc/systemd/system/rgos-backup.{service,timer}
do
  if [[ -e "$path" || -L "$path" ]]; then
    printf 'Already exists: %s\n' "$path" >&2
    exit 1
  fi
done
install -d -o rgos-owner -g rgos-owner -m 0700 /var/backups/rgos-owner
systemd-ask-password -n 'RGOS backup passphrase' |
  systemd-creds encrypt --with-key=host --name=backup.passphrase - /etc/rgos/backup.passphrase.cred
chmod 0600 /etc/rgos/backup.passphrase.cred
install -o root -g root -m 0644 rgos-backup.service rgos-backup.timer /etc/systemd/system/
systemd-analyze verify /etc/systemd/system/rgos-backup.{service,timer}
systemctl daemon-reload
systemctl start rgos-backup.service
cat /var/backups/rgos-owner/last-verified.json
journalctl -u rgos-backup.service -n 10 --no-pager
```

Copy the named `.age` file to separate protected storage. Test recovery on an isolated machine with the saved passphrase before enabling the [timer](rgos-backup.timer). Only open backups you created and trust. Always restore into a new private directory.

```bash
systemctl enable --now rgos-backup.timer
systemctl list-timers rgos-backup.timer
```

## Check and rotate

The timer runs at 03:00 UTC and [catches up](https://www.freedesktop.org/software/systemd/man/latest/systemd.timer.html#Persistent=) after downtime. Check the journal and the UTC `verifiedAt` in `last-verified.json` daily. Failed jobs leave the last successful record in place. Investigate failures and retry with `systemctl start rgos-backup.service`.

No copies are uploaded or pruned automatically. Monitor backup and temporary storage. The job refuses to start with less than 1 GiB free on the backup volume and warns below 5 GiB after success. Large archives need more space. Rotate manually after verifying a newer off-host copy. Retain old passphrases for as long as you keep those archives.

To stop future runs, use `systemctl disable --now rgos-backup.timer`. A backup already running can finish.

## Optional off-host recovery

For the dedicated owner service, [export-recovery.mjs](export-recovery.mjs) can run after a successful scheduled backup. It copies the verified chat archive and separately encrypts the encrypted vault **and its unlock key** to a recovery device's age public recipient. Keep the age identity and backup passphrase on a protected recovery device. A holder of the identity and vault archive can recover all stored secrets.

Create a protected, setgid export directory at `/var/backups/rgos-export` owned by the worker with a dedicated download group and mode 2750. Add a service drop-in with these directives, adjusting the Node path to match the installation.

```ini
[Service]
LoadCredential=vault-key:/etc/rgos/worker.key
LoadCredential=recipient:/etc/rgos/recipient
ReadWritePaths=/var/backups/rgos-export
ExecStartPost=/usr/bin/node /opt/rgos/current/hosting/export-recovery.mjs
```

The vault key file contains the same base64 key as the worker. Only install this extension when the vault exists and the backup service can be trusted with its key. Use a separate account with read-only access to the three published files. Restrict its SSH key to a forced command that serves only those files. Pin the host key on the recovery device.

Pull `ready.json`, `chat.age` and `vault.age` to fresh staging storage. Compare both SHA-256 hashes to the receipt, verify the chat archive with the backup command and decrypt the vault package on the recovery device. Version 1 contains `key` and `vault` in base64. Decode the latter into a new private directory as `vault.enc`. Test the key with the vault's list action before retaining a snapshot. Treat a mismatch as a failed copy and retry. Keep older verified snapshots. Back up the optional library separately and reconnect providers after a restore.
