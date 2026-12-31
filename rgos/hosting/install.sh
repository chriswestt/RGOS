#!/usr/bin/env bash
# Fresh single-VM installation only. No network operations, dependency installs,
# firewall changes, unit starts, upgrades, DNS changes or overwrites.
set -euo pipefail
umask 077
fail() { printf '%s\n' "$1" >&2; exit 1; }
apply=no
if [[ ${1:-} == --apply ]]; then
  apply=yes
  shift
  PATH=/usr/sbin:/usr/bin:/sbin:/bin
  export PATH
  unset NODE_OPTIONS NODE_PATH NODE_EXTRA_CA_CERTS
fi
[[ $# -eq 2 && "$1" == /* ]] || fail "Usage: bash install.sh [--apply] /absolute/private-output owner"
source_dir=$1
name=$2
here=$(cd -P "$(dirname "$0")" && pwd)
port=$(node "$here/verify-kit.mjs" "$source_dir" "$name")
printf 'Worker rgos-%s on loopback port %s\n' "$name" "$port"
if [[ $apply == no ]]; then
  echo "Dry run only. No accounts, units or network settings changed."
  exit 0
fi
[[ "$(uname -s)" == Linux && $EUID == 0 && -d /run/systemd/system ]] || fail "Apply requires a Linux systemd host and administrative privileges."
[[ "$here" == "$(realpath /opt/rgos/current/hosting)" ]] || fail "Run from /opt/rgos/current/hosting."
[[ -x /usr/bin/node && -x /usr/bin/caddy && -x /usr/sbin/nologin ]] || fail "Verify Node and Caddy paths before installing."
/usr/bin/node -e 'if (Number(process.versions.node.split(".")[0])<24) process.exit(1)' || fail "Node 24 or newer required."
getent passwd caddy >/dev/null && getent group caddy >/dev/null || fail "A dedicated caddy user and group are required."
[[ -f "$here/../dist/index.html" && -d "$here/../node_modules" && -f "$here/../../web/rgos/avatar-options.json" ]] || fail "Install the complete built release, including the sibling web/rgos directory."
for path in "$source_dir" "$source_dir/workers" "$source_dir/workers/$name.env" "$source_dir/access" "$source_dir/access/$name" "$source_dir/sites.caddy"; do
  [[ $(stat -c '%u' "$path") == 0 && $(stat -c '%a' "$path") =~ ^[46-7]00$ ]] || fail "Private output must be owned by root and inaccessible to others."
done
units=(rgos-worker@.service rgos-gateway.service)
account=rgos-$name
dropin="/etc/systemd/system/rgos-worker@$name.service.d"
for item in /etc/rgos /var/lib/rgos-gateway "/var/lib/$account" "$dropin" "${units[@]/#//etc/systemd/system/}"; do
  [[ ! -e "$item" && ! -L "$item" ]] || fail "Existing installation detected. No files changed."
done
if getent passwd "$account" >/dev/null || getent group "$account" >/dev/null; then
  fail "Account already exists. No files changed."
fi
install -d -o root -g caddy -m 0750 /etc/rgos /etc/rgos/tls
install -d -o root -g root -m 0700 /etc/rgos/workers
install -o root -g caddy -m 0640 "$here/Caddyfile" "$source_dir/sites.caddy" /etc/rgos/
useradd --system --user-group --no-create-home --home-dir "/var/lib/$account" --shell /usr/sbin/nologin "$account"
install -d -m 0700 -o "$account" -g "$account" "/var/lib/$account"
install -m 0600 -o root -g root "$source_dir/workers/$name.env" "/etc/rgos/workers/$name.env"
install -d -o root -g root -m 0755 "$dropin"
printf '[Service]\nSocketBindDeny=any\nSocketBindAllow=ipv4:tcp:%s\n' "$port" > "$dropin/ports.conf"
chmod 0644 "$dropin/ports.conf"
for file in "${units[@]}"; do install -o root -g root -m 0644 "$here/$file" /etc/systemd/system/; done
echo "Units installed and stopped. Review certificates, service checks and access tests in hosting/README.md."
