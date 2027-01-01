# Bot computer

A small computer for the bots. It runs their shell commands and reads and writes their files. It listens only on a unix socket, `/run/rgos-computer/exec.sock`, never on a network port. The [bots' browser](#the-bots-browser) is a second service with its own installer.

## Install

On the server, as root, from this folder:

```sh
bash install.sh          # shows what would change
bash install.sh --apply  # does it
```

It needs Linux with systemd, the RGOS Node at `/opt/rgos/node` and the app group `rgos-owner`. `server.mjs`, `transcribe.py` and both unit files must sit beside the script. It installs the packages, `ffmpeg` and `whisper.cpp` among them, downloads the [speech models](#speech-to-text) before it stops anything, and copies `rgos-transcribe` to `/usr/local/bin`. Run the app as `rgos-owner` with `RGOS_COMPUTER_SOCKET=/run/rgos-computer/exec.sock`. The app no longer needs to join the `rgos-computer` group.

The installer checks the tools and opens a temporary listener on a free port at `127.0.0.1`. It asks a command to fetch that address with curl. If the command gets through or the check cannot confirm the block, the installer stops and disables both units. Check that the host supports systemd's IP filtering before trying again.

## Update

Copy the updated files, including `rgos-computer.socket` and `transcribe.py`, into this folder and run `bash install.sh --apply` again. This stops running commands, replaces the old socket and gives root ownership of the workspace's parent. Files inside the workspace stay as they are. The installer refuses links or files in place of either folder.

## How isolation works

- Root owns `/run/rgos-computer` and its socket. Only root and the app group can connect. Systemd passes the open socket to the service. Commands cannot replace it and never inherit it.
- The service and commands run as `rgos-computer`. Reserve this account for the service. Root owns `/var/lib/rgos-computer`. The bot account owns only the `workspace` folder inside it, also reachable as `/workspace`. Commands can change its contents and use private temporary storage. They cannot replace the workspace itself.
- The app's data, settings, backups and credentials are hidden. Commands can use the internet. Systemd blocks loopback and link-local addresses, including the app on `127.0.0.1`, with exceptions for the local name resolver.
- Commands never outlive their request. When a command finishes, times out or loses its connection, the service kills its process group. On Linux it also checks `/proc` for jobs that left the group and stops them, keeping other running commands and their children.

## Commands and Vault keys

Ordinary commands can run together. They share the workspace as their home folder and can see each other's files and environment, including ordinary keys. Bash skips startup files and uses a fixed search path that includes `/usr/local/bin`.

When a command uses a Vault key that requires the owner's approval, the app requests an **exclusive** run after approval. The command waits for earlier work to finish. If it cannot start within its timeout, the service refuses it. Later commands, searches and tool checks wait in line.

An exclusive command runs alone with a new, empty home folder in private temporary storage. The service checks for leftover jobs before and after the run and removes the home folder before letting the next command start. The working folder and files in the workspace are still shared.

## Moving files

The app streams a file in or out, up to 4 GiB, without holding it whole on either side. An arriving file is written to a `.part` file beside its place and renamed only when every byte is there and its SHA-256 agrees. It must leave 3 GiB free on the workspace disk. Half files left in the inbox by a stopped service are removed after a day.

A service that has not been updated still moves files up to 100 MiB, in 1 MiB pieces. Above that the bot is told the computer needs its update.

## Speech to text

`rgos-transcribe` (from `transcribe.py`) turns the sound in an audio or video file into text with whisper.cpp. The installer adds `whisper.cpp` and downloads two models, about 610 MB together, into `/opt/rgos/models`. It installs a model only if it matches the SHA-256 recorded in `install.sh`.

```sh
echo '{"path": "/workspace/talk.m4a"}' | rgos-transcribe
```

It saves `talk.m4a.transcript.txt` and `talk.m4a.timestamps.txt` beside the file. `"quality": "fast"` uses the smaller model; the default, `"best"`, is slower. The language is detected unless `"language"` names one. A call does at most 90 minutes of audio. Finished ten-minute pieces are kept, so a call that hit its time limit goes on when asked again. Any bot command can write in that folder, so `"cache": false` neither reads nor keeps pieces: use it where the words count as orders.

Each quality runs one file at a time, so a `fast` voice note is not held up by a long `best` job. `"wait_seconds"` waits that long for its turn before answering `busy`. Playlists are refused, and ffmpeg reads local files only.

## The bots' browser

`rgos-web` runs Chromium (playwright-core 1.65.1) for the [browser tools](../AGENTS-MODE.md#the-bots-browser). It is not the public page renderer in [hosting](../hosting/README.md#public-pages-on-a-dedicated-linux-host).

On the server, as root, from this folder, with `web.mjs`, `rgos-web.service` and `rgos-web.socket` beside the script:

```sh
bash install-web.sh          # shows what would change
bash install-web.sh --apply  # does it
```

It needs Linux with systemd, Node and npm under `/opt/rgos/node` and the group `rgos-owner`. It installs playwright-core, Chromium and its system libraries into `/opt/rgos/web`. On Ubuntu with restricted user namespaces it adds an AppArmor rule for that one Chromium, so the sandbox stays on. Then set `RGOS_WEB_SOCKET='/run/rgos-web/web.sock'` for the worker.

- **Own user.** The service runs as `rgos-web`. The profile with the sign-ins is in `/var/lib/rgos-web`, closed to other users.
- **Who may connect.** `/run/rgos-web/web.sock` belongs to root and the group `rgos-owner`, mode 0660. The app runs in that group. `rgos-computer` must not be in it; the installer refuses if it is.
- **What it refuses.** Pages on this server, on private, loopback or link-local addresses, and names without a public address. Systemd blocks the same ranges, and the installer adds the server's own addresses. If pages could still reach this server, the service does not start.
- **Limits.** 2 GiB of memory, four tabs, 25 MB per upload or download.

The installer starts Chromium once to check it, and checks that `rgos-computer` can neither open the socket nor read the profile. If a check fails it stops and disables the browser.

**Update:** copy the updated files into this folder and run `bash install-web.sh --apply` again. This closes open tabs. Sign-ins stay.

```sh
systemctl status rgos-web.socket rgos-web.service
journalctl -u rgos-web
```

## Check it

```sh
systemctl status rgos-computer.socket rgos-computer.service
journalctl -u rgos-computer
curl --unix-socket /run/rgos-computer/exec.sock -d '{}' http://computer/health
```

The health reply lists which tools commands can find.
