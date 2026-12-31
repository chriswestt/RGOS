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
socket=/run/rgos-computer/exec.sock
node=/opt/rgos/node/bin/node
packages=(ripgrep jq ffmpeg python3-venv python3-pip sqlite3 unzip zip)

# Every check comes before the first change.
[[ -f "$here/server.mjs" && -f "$here/$unit" ]] || fail "server.mjs and $unit must sit beside this script."
if [[ -L $link ]]; then
  [[ $(readlink "$link") == "$workspace" ]] || fail "$link already points somewhere else. No files changed."
elif [[ -e $link ]]; then
  fail "$link already exists and is not our link. No files changed."
fi
if [[ $apply == yes ]]; then
  [[ "$(uname -s)" == Linux && -d /run/systemd/system ]] || fail "Apply requires a Linux systemd host."
  [[ -x $node ]] || fail "Node is missing at $node."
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
step "Create the home folder." install -d -o "$account" -g "$group" -m 0750 "$home"
step "Create the workspace." install -d -o "$account" -g "$group" -m 0750 "$workspace"
if [[ -L $link ]]; then
  echo "$link already points to the workspace."
else
  step "Link $link to the workspace." ln -s "$workspace" "$link"
fi
if ((${#missing[@]})); then
  step "Refresh the package list." apt-get update
  step "Install packages." env DEBIAN_FRONTEND=noninteractive apt-get install -y "${missing[@]}"
else
  echo "All packages are already installed."
fi
# Commands run in a login shell, which does not look in the RGOS Node folder.
for tool in node npm npx; do
  if [[ -e /usr/local/bin/$tool || -L /usr/local/bin/$tool ]]; then
    echo "/usr/local/bin/$tool already exists. Left as it is."
  else
    step "Make $tool available to commands." ln -s "/opt/rgos/node/bin/$tool" "/usr/local/bin/$tool"
  fi
done
step "Create the program folder." install -d -o root -g root -m 0755 "$target"
step "Copy the service." install -o root -g root -m 0644 "$here/server.mjs" "$target/server.mjs"
step "Install the unit." install -o root -g root -m 0644 "$here/$unit" "/etc/systemd/system/$unit"
step "Reload systemd." systemctl daemon-reload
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
[[ -S $socket ]] || fail "The service did not create $socket. See: journalctl -u $unit"
echo "Socket ready at $socket."
if command -v curl >/dev/null; then
  curl -sS --max-time 20 --unix-socket "$socket" -d '{}' http://computer/health || fail "Health check failed."
  echo
fi
