# Bot computer

A small computer for the bots. It runs their shell commands and reads and writes their files. It listens only on a unix socket, `/run/rgos-computer/exec.sock`, never on a network port.

## Install

On the server, as root, from this folder:

```sh
bash install.sh          # shows what would change
bash install.sh --apply  # does it
```

It needs Linux with systemd, the RGOS Node at `/opt/rgos/node` and the app group `rgos-owner`. Run the app as `rgos-owner` with `RGOS_COMPUTER_SOCKET=/run/rgos-computer/exec.sock`. The app no longer needs to join the `rgos-computer` group.

The installer checks the tools and opens a temporary listener on a free port at `127.0.0.1`. It asks a command to fetch that address with curl. If the command gets through or the check cannot confirm the block, the installer stops and disables both units. Check that the host supports systemd's IP filtering before trying again.

## Update

Copy the updated files, including `rgos-computer.socket`, into this folder and run `bash install.sh --apply` again. This stops running commands, replaces the old socket and gives root ownership of the workspace's parent. Files inside the workspace stay as they are. The installer refuses links or files in place of either folder.

## How isolation works

- Root owns `/run/rgos-computer` and its socket. Only root and the app group can connect. Systemd passes the open socket to the service. Commands cannot replace it and never inherit it.
- The service and commands run as `rgos-computer`. Reserve this account for the service. Root owns `/var/lib/rgos-computer`. The bot account owns only the `workspace` folder inside it, also reachable as `/workspace`. Commands can change its contents and use private temporary storage. They cannot replace the workspace itself.
- The app's data, settings, backups and credentials are hidden. Commands can use the internet. Systemd blocks loopback and link-local addresses, including the app on `127.0.0.1`, with exceptions for the local name resolver.
- Commands never outlive their request. When a command finishes, times out or loses its connection, the service kills its process group. On Linux it also checks `/proc` for jobs that left the group and stops them, keeping other running commands and their children.

## Commands and Vault keys

Ordinary commands can run together. They share the workspace as their home folder and can see each other's files and environment, including ordinary keys. Bash skips startup files and uses a fixed search path that includes `/usr/local/bin`.

When a command uses a Vault key that requires the owner's approval, the app requests an **exclusive** run after approval. The command waits for earlier work to finish. If it cannot start within its timeout, the service refuses it. Later commands, searches and tool checks wait in line.

An exclusive command runs alone with a new, empty home folder in private temporary storage. The service checks for leftover jobs before and after the run and removes the home folder before letting the next command start. The working folder and files in the workspace are still shared.

## Speech to text

`rgos-transcribe` (from `transcribe.py`) turns the sound in an audio or video file into text with whisper.cpp. The installer adds `whisper.cpp` and downloads two models, about 610 MB together, into `/opt/rgos/models`. It installs a model only if it matches the SHA-256 recorded in `install.sh`.

```sh
echo '{"path": "/workspace/talk.m4a"}' | rgos-transcribe
```

It saves `talk.m4a.transcript.txt` and `talk.m4a.timestamps.txt` beside the file. `"quality": "fast"` uses the smaller model; the default, `"best"`, is slower. The language is detected unless `"language"` names one. A call does at most 90 minutes of audio. Finished ten-minute pieces are kept, so a call that hit its time limit goes on when asked again. Any bot command can write in that folder, so `"cache": false` neither reads nor keeps pieces: use it where the words count as orders.

Each quality runs one file at a time, so a `fast` voice note is not held up by a long `best` job. `"wait_seconds"` waits that long for its turn before answering `busy`. Playlists are refused, and ffmpeg reads local files only.

## Check it

```sh
systemctl status rgos-computer.socket rgos-computer.service
journalctl -u rgos-computer
curl --unix-socket /run/rgos-computer/exec.sock -d '{}' http://computer/health
```

The health reply lists which tools commands can find.
