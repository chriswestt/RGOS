# Bot computer

A small computer for the bots. It runs their shell commands and reads and writes their files. It listens only on a unix socket, `/run/rgos-computer/exec.sock`, never on a network port.

## Install

On the server, as root, from this folder:

```sh
bash install.sh          # shows what would change
bash install.sh --apply  # does it
```

It needs the RGOS Node at `/opt/rgos/node`. The app reaches the socket once its own service has `SupplementaryGroups=rgos-computer` and `RGOS_COMPUTER_SOCKET=/run/rgos-computer/exec.sock`.

## Update

Put the new files in this folder and run `bash install.sh --apply` again. The service restarts, so any running command is stopped. Bot files stay.

## How isolation works

- Commands run as the user `rgos-computer`, with no extra rights.
- The system is read-only to them. They can write only in `/var/lib/rgos-computer` (also reachable as `/workspace`) and a private `/tmp`.
- The app's data, settings, backups and credentials are hidden from the service.
- They have internet access, but cannot reach anything that listens on this server itself, such as the RGOS app. Name lookups still work.
- All bots share this one user. A bot can see another bot's files, and keys given to a command that is running at the same time.
- The service has its own group, `rgos-computer`. The app joins that group to reach the socket, and commands get no access to the app's group.

## Check it

```sh
systemctl status rgos-computer
journalctl -u rgos-computer
curl --unix-socket /run/rgos-computer/exec.sock -d '{}' http://computer/health
```

The health reply lists which tools commands can find.
