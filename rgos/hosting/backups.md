# Optional nightly backups

The [private host installer](README.md) leaves backups off. This setup is for the default `owner` worker on a dedicated Linux host. The [service](rgos-backup.service) reads `/var/lib/rgos-owner/data` with a read-only mount and verifies each new encrypted archive locally. It has no network access. Keep separate recovery plans for host configuration, provider logins and external services.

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
