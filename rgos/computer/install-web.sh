#!/usr/bin/env bash
# Sets up the bots' browser. Safe to run again: it is also how you update it.
set -euo pipefail
umask 022
fail() { printf '%s\n' "$1" >&2; exit 1; }

apply=no
case "$#:${1:-}" in
  0:) ;;
  1:--apply) apply=yes ;;
  *) fail "Usage: bash install-web.sh [--apply]" ;;
esac
[[ $(id -u) == 0 ]] || fail "Run this as root."
PATH=/usr/sbin:/usr/bin:/sbin:/bin
export PATH

here=$(cd -P "$(dirname "$0")" && pwd)
account=rgos-web
group=rgos-web
home=/var/lib/rgos-web
target=/opt/rgos/web
browsers=$target/browsers
unit=rgos-web.service
socket_unit=rgos-web.socket
socket=/run/rgos-web/web.sock
node=/opt/rgos/node/bin/node
npm=/opt/rgos/node/bin/npm
playwright=1.65.1
profile=/etc/apparmor.d/rgos-web-chromium
dropin=/etc/systemd/system/$unit.d
userns=/proc/sys/kernel/apparmor_restrict_unprivileged_userns

check_folder() {
  [[ ! -L $1 && ( ! -e $1 || -d $1 ) ]] || fail "$1 must be a real folder, not a file or link."
}

for file in web.mjs "$unit" "$socket_unit"; do
  [[ -f "$here/$file" ]] || fail "$file must sit beside this script."
done
check_folder "$home"
check_folder "$target"
check_folder "${socket%/*}"
if [[ $apply == yes ]]; then
  [[ "$(uname -s)" == Linux && -d /run/systemd/system ]] || fail "Apply requires a Linux systemd host."
  [[ -x $node && -x $npm ]] || fail "Node or npm is missing under /opt/rgos/node."
  getent group rgos-owner >/dev/null || fail "The app group rgos-owner is missing."
fi
if id -nG rgos-computer 2>/dev/null | tr ' ' '\n' | grep -qx rgos-owner; then
  fail "The user rgos-computer is in the group rgos-owner, so bot commands could open the browser. Run: gpasswd -d rgos-computer rgos-owner"
fi

step() {
  printf '%s\n' "$1"
  shift
  if [[ $apply == yes ]]; then "$@"; else printf '  would run: %s\n' "$*"; fi
}

free_mb() { df -Pm /opt | awk 'NR == 2 { print $4 }'; }
before=$(free_mb)

if getent passwd "$account" >/dev/null 2>&1; then
  echo "User $account already exists."
else
  step "Create the system user $account." \
    useradd --system --user-group --no-create-home --home-dir "$home" --shell /usr/sbin/nologin "$account"
fi

# Stop before the files change. The socket too, so it cannot start the old service again.
for name in "$socket_unit" "$unit"; do
  if [[ -e /etc/systemd/system/$name ]]; then
    step "Stop $name." systemctl stop "$name"
  fi
done

step "Create the program folder." install -d -o root -g root -m 0755 "$target" "$browsers"
if grep -qs "\"version\": \"$playwright\"" "$target/node_modules/playwright-core/package.json"; then
  echo "playwright-core $playwright is already installed."
else
  step "Install playwright-core $playwright." \
    env PATH="/opt/rgos/node/bin:$PATH" "$npm" install --prefix "$target" --ignore-scripts --no-audit --no-fund --save-exact "playwright-core@$playwright"
fi
# Skips what is already there. Full Chromium only, with the system libraries it needs.
step "Install Chromium and its system libraries (this can take a few minutes)." \
  env PLAYWRIGHT_BROWSERS_PATH="$browsers" DEBIAN_FRONTEND=noninteractive \
  "$node" "$target/node_modules/playwright-core/cli.js" install --with-deps --no-shell chromium
step "Let other users read the program files." chmod -R a+rX "$target"
step "Copy the service." install -o root -g root -m 0644 "$here/web.mjs" "$target/web.mjs"

# Ubuntu stops programs from making user namespaces, which Chromium's sandbox needs.
# This allows it for this one Chromium. The sandbox stays on.
write_profile() {
  cat >"$profile" <<PROFILE
# Written by install-web.sh.
abi <abi/5.0>,
include <tunables/global>
profile rgos-web-chromium $browsers/chromium-*/chrome-linux*/chrome flags=(unconfined) {
  userns,
  @{exec_path} mr,
}
PROFILE
  chmod 0644 "$profile"
}
if [[ -r $userns && $(cat "$userns") == 1 ]]; then
  step "Allow Chromium its sandbox (AppArmor rule $profile)." write_profile
  step "Load the AppArmor rule." apparmor_parser -r "$profile"
else
  echo "This system needs no AppArmor rule for Chromium."
fi

for name in "$socket_unit" "$unit"; do
  step "Install $name." install -o root -g root -m 0644 "$here/$name" "/etc/systemd/system/$name"
done
# The server's own addresses, so a page cannot reach what listens on them.
own=$(ip -o addr show scope global 2>/dev/null | awk '{ sub(/\/.*/, "", $4); print $4 }' | tr '\n' ' ' || true)
write_dropin() {
  printf '[Service]\nIPAddressDeny=%s\n' "$own" >"$dropin/own-addresses.conf"
  chmod 0644 "$dropin/own-addresses.conf"
}
if [[ -n ${own// /} ]]; then
  step "Create $dropin." install -d -o root -g root -m 0755 "$dropin"
  step "Keep pages away from this server's own addresses: $own" write_dropin
fi
step "Reload systemd." systemctl daemon-reload
step "Start the socket now and at boot." systemctl enable --now "$socket_unit"
step "Start at boot." systemctl enable "$unit"
step "Start the service." systemctl restart "$unit"

if [[ $apply == no ]]; then
  echo "Dry run only. Nothing was changed. Add --apply to install."
  exit 0
fi

disable_web() {
  systemctl disable --now "$socket_unit" "$unit"
  fail "$1 The bots' browser has been stopped and disabled. See: journalctl -u $unit -n 50"
}
for _ in {1..50}; do
  [[ -S $socket ]] && break
  sleep 0.2
done
[[ -S $socket ]] || disable_web "FAILED: the socket did not start."

echo "Check: start Chromium with its sandbox on."
curl -q -sS --fail-with-body --noproxy '*' --max-time 60 --unix-socket "$socket" -d '{"start":true}' http://web/health ||
  disable_web "FAILED: Chromium did not start."
echo
systemctl is-active --quiet "$unit" || disable_web "FAILED: the service is not running."

if getent passwd rgos-computer >/dev/null 2>&1; then
  echo "Check: bot commands cannot open the browser."
  if runuser -u rgos-computer -- curl -q -s --noproxy '*' --max-time 10 --unix-socket "$socket" -d '{}' http://web/health >/dev/null; then
    disable_web "FAILED: the user rgos-computer can open the browser socket."
  fi
  if runuser -u rgos-computer -- test -r "$home"; then
    disable_web "FAILED: the user rgos-computer can read $home."
  fi
fi

after=$(free_mb)
echo
echo "The bots' browser is ready."
echo "  Program and Chromium: $(du -sh "$target" | cut -f1) in $target"
echo "  Profile (sign-ins):   $(du -sh "$home" 2>/dev/null | cut -f1) in $home"
echo "  Disk used by this run, system libraries included: $((before - after)) MB. Free now: $after MB."
