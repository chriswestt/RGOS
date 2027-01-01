#!/usr/bin/env bash
# Sets up the bot computer. Safe to run again: it is also how you update it.
set -euo pipefail
umask 022
fail() { printf '%s\n' "$1" >&2; exit 1; }

apply=no
case "$#:${1:-}" in
  0:) ;;
  1:--apply) apply=yes ;;
  *) fail "Usage: bash install.sh [--apply]" ;;
esac
[[ $(id -u) == 0 ]] || fail "Run this as root."
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH

here=$(cd -P "$(dirname "$0")" && pwd)
account=rgos-computer
group=rgos-computer
home=/var/lib/rgos-computer
workspace=$home/workspace
link=/workspace
target=/opt/rgos/computer
unit=rgos-computer.service
socket_unit=rgos-computer.socket
socket=/run/rgos-computer/exec.sock
node=/opt/rgos/node/bin/node
packages=(curl ripgrep jq ffmpeg python3-venv python3-pip sqlite3 unzip zip poppler-utils whisper.cpp)
transcriber=/usr/local/bin/rgos-transcribe
# Speech models for rgos-transcribe, each with the SHA-256 it must have.
models=/opt/rgos/models
model_url=https://huggingface.co/ggerganov/whisper.cpp/resolve/main
GGML_BASE_SHA256='60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe'
GGML_SMALL_SHA256='1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b'

check_folder() {
  [[ ! -L $1 && ( ! -e $1 || -d $1 ) ]] || fail "$1 must be a real folder, not a file or link."
}

for file in server.mjs transcribe.py "$unit" "$socket_unit"; do
  [[ -f "$here/$file" ]] || fail "$file must sit beside this script."
done
check_folder "$home"
check_folder "$workspace"
check_folder "${socket%/*}"
check_folder "$models"
[[ -n $GGML_BASE_SHA256 && -n $GGML_SMALL_SHA256 ]] ||
  fail "A speech model SHA-256 is missing at the top of this script. No files changed."
if [[ -L $link ]]; then
  [[ $(readlink "$link") == "$workspace" ]] || fail "$link already points somewhere else. No files changed."
elif [[ -e $link ]]; then
  fail "$link already exists and is not our link. No files changed."
fi
if [[ $apply == yes ]]; then
  [[ "$(uname -s)" == Linux && -d /run/systemd/system ]] || fail "Apply requires a Linux systemd host."
  [[ -x $node ]] || fail "Node is missing at $node."
  getent group rgos-owner >/dev/null || fail "The app group rgos-owner is missing."
fi

missing=()
for package in "${packages[@]}"; do
  status=$(dpkg-query -W -f='${Status}' "$package" 2>/dev/null || true)
  [[ $status == "install ok installed" ]] || missing+=("$package")
done

step() {
  printf '%s\n' "$1"
  shift
  if [[ $apply == yes ]]; then "$@"; else printf '  would run: %s\n' "$*"; fi
}

if getent passwd "$account" >/dev/null 2>&1; then
  echo "User $account already exists."
else
  step "Create the system user $account." \
    useradd --system --user-group --no-create-home --home-dir "$home" --shell /usr/sbin/nologin "$account"
fi
if ((${#missing[@]})); then
  step "Refresh the package list." apt-get update
  step "Install packages." env DEBIAN_FRONTEND=noninteractive apt-get install -y "${missing[@]}"
else
  echo "All packages are already installed."
fi
# /usr/local/bin is on the fixed PATH used by commands.
for tool in node npm npx; do
  if [[ -e /usr/local/bin/$tool || -L /usr/local/bin/$tool ]]; then
    echo "/usr/local/bin/$tool already exists. Left as it is."
  else
    step "Make $tool available to commands." ln -s "/opt/rgos/node/bin/$tool" "/usr/local/bin/$tool"
  fi
done
# Fetched before the service stops: they are big, and a bad download changes nothing.
model_ok() {
  [[ -f $1 && ! -L $1 && $(sha256sum < "$1") == "$2  -" ]]
}
fetch_model() {
  local url=$1 file=$2 sum=$3 part=$2.part
  rm -f -- "$part"
  if ! curl -q -fsSL --retry 3 -o "$part" "$url"; then
    rm -f -- "$part"
    fail "Could not download ${file##*/}. Run this again."
  fi
  if ! model_ok "$part" "$sum"; then
    rm -f -- "$part"
    fail "${file##*/} does not match its recorded SHA-256. It was not installed."
  fi
  chmod 0644 "$part"
  mv -f -- "$part" "$file"
}
step "Create the models folder." install -d -o root -g root -m 0755 "$models"
for entry in "ggml-base.bin:$GGML_BASE_SHA256" "ggml-small.bin:$GGML_SMALL_SHA256"; do
  name=${entry%%:*}
  if model_ok "$models/$name" "${entry#*:}"; then
    echo "$name is already installed."
    step "Set the owner of $name." chown root:root "$models/$name"
    step "Set permissions on $name." chmod 0644 "$models/$name"
  else
    step "Download $name." fetch_model "$model_url/$name" "$models/$name" "${entry#*:}"
  fi
done

# Stop the old service before reloading its unit so systemd removes its old
# runtime folder. On later updates stop the socket too so it cannot restart it.
for name in "$socket_unit" "$unit"; do
  if [[ -e /etc/systemd/system/$name ]]; then
    step "Stop $name." systemctl stop "$name"
  fi
done

set_folder() {
  check_folder "$1"
  if [[ ! -d $1 ]]; then
    step "Create $1." mkdir -m 0750 "$1"
  fi
  step "Set the owner of $1." chown -h "$2" "$1"
  step "Set permissions on $1." chmod "$3" "$1"
}
# Lock the parent first, then check its child again. Never change the contents.
set_folder "$home" "root:$group" 0750
set_folder "$workspace" "$account:$group" 0750
if [[ ! -L $link ]]; then
  step "Link $link to the workspace." ln -s "$workspace" "$link"
fi
set_folder "${socket%/*}" root:root 0755
step "Remove any old socket." rm -f -- "$socket"
step "Create the program folder." install -d -o root -g root -m 0755 "$target"
step "Copy the service." install -o root -g root -m 0644 "$here/server.mjs" "$target/server.mjs"
step "Install rgos-transcribe." install -o root -g root -m 0755 "$here/transcribe.py" "$transcriber"
for name in "$socket_unit" "$unit"; do
  step "Install $name." install -o root -g root -m 0644 "$here/$name" "/etc/systemd/system/$name"
done
step "Reload systemd." systemctl daemon-reload
step "Start the socket now and at boot." systemctl enable --now "$socket_unit"
step "Start at boot." systemctl enable "$unit"
# restart also starts a stopped service, and picks up new code on an update.
step "Start the service." systemctl restart "$unit"

if [[ $apply == no ]]; then
  echo "Dry run only. Nothing was changed. Add --apply to install."
  exit 0
fi
for _ in {1..50}; do
  [[ -S $socket ]] && break
  sleep 0.2
done
disable_computer() {
  systemctl disable --now "$socket_unit" "$unit"
  fail "$1 The bot computer has been stopped and disabled."
}
[[ -S $socket ]] || disable_computer "The socket did not start."
curl -q -fsS --noproxy '*' --max-time 20 --unix-socket "$socket" -d '{}' http://computer/health ||
  disable_computer "Health check failed."
echo

# Test from inside the service. Only a failed connection or a timeout counts
# as a block. A missing tool or an unreadable reply proves nothing.
if ! "$node" --input-type=module - "$socket" <<'NODE'
import { createServer, request } from 'node:http'
import { once } from 'node:events'

let reached = false
const listener = createServer((req, res) => {
  reached = true
  res.end('ok')
})
try {
  listener.listen(0, '127.0.0.1')
  await once(listener, 'listening')
  const command = `/usr/bin/curl -q --noproxy '*' --max-time 3 http://127.0.0.1:${listener.address().port}/`
  const req = request({
    socketPath: process.argv[2], method: 'POST', path: '/run', signal: AbortSignal.timeout(15000),
  })
  const response = once(req, 'response')
  req.end(JSON.stringify({ command, exclusive: true, timeoutMs: 6000 }))
  const [res] = await response
  let text = ''
  for await (const chunk of res) text += chunk
  const reply = JSON.parse(text)
  if (reached || reply.code === 0) {
    console.error('A bot command could reach this server on 127.0.0.1.')
    process.exitCode = 1
  } else if (res.statusCode !== 200 || ![7, 28].includes(reply.code)) {
    process.exitCode = 1
  }
} finally {
  listener.close()
  listener.closeAllConnections()
}
NODE
then
  disable_computer "Could not verify that commands are blocked from this server."
fi
echo "The computer is ready. Commands could not reach the loopback listener."
