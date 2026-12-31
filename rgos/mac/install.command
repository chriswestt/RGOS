#!/bin/zsh -f
# Build locally. Never install dependencies, open the app, or replace an existing app.
set -euo pipefail
umask 077
cd "${0:A:h}"
if (( $# > 1 )); then print -u2 "Usage: ./install.command [absolute destination directory]"; exit 1; fi
destination="${1-$HOME/Desktop}"
if [[ "$destination" != /* || ! -d "$destination" || ! -w "$destination" ]]; then
  print -u2 'Choose an existing, writable directory with an absolute path.'
  exit 1
fi
# iCloud tags newly created Desktop bundles during signing. Keep the
# machine-specific app local and put only a launch link on that Desktop.
desktopLink=""
if [[ "$destination" == "$HOME/Desktop" ]] && /usr/bin/xattr -p com.apple.icloud.desktop "$destination" >/dev/null 2>&1; then
  desktopLink="$destination/RGOS.app"
  if [[ -e "$desktopLink" || -L "$desktopLink" ]]; then
    print -u2 "RGOS.app already exists on the Desktop. Move it aside before installing."
    exit 1
  fi
  destination="$HOME/Applications"
  /bin/mkdir -p "$destination"
fi
target="$destination/RGOS.app"
if [[ -e "$target" || -L "$target" ]]; then
  print -u2 "RGOS.app already exists. Quit RGOS and move the previous app aside first."
  exit 1
fi
bundler=../../web/node_modules/.bin/esbuild
for dir in "${path[@]}" /opt/homebrew/bin /usr/local/bin "$HOME"/.nvm/versions/node/v*/bin(NnOn); do
  if [[ "$dir" = /* && -x "$dir/node" ]] && "$dir/node" -e 'process.exit(Number(process.versions.node.split(".")[0]) < 24 ? 1 : 0)'; then
    export PATH="$dir:$PATH"
    break
  fi
done
if ! command -v node >/dev/null || ! node -e 'process.exit(Number(process.versions.node.split(".")[0]) < 24 ? 1 : 0)'; then
  print -u2 'RGOS requires Node.js 24 or newer.'
  exit 1
fi
if [[ ! -x "$bundler" || ! -f ../node_modules/web-push/package.json || ! -f ../node_modules/age-encryption/package.json || ! -f ../dist/index.html || ! -f ../dist/rgos-build.txt ]] || ! node ../build-id.mjs --check; then
  print -u2 'Install dependencies and build RGOS first. See rgos/README.md.'
  exit 1
fi
/usr/bin/xcrun --find swiftc >/dev/null
work="$(/usr/bin/mktemp -d "$destination/.rgos-build.XXXXXXXX")"
trap '[[ -n "$work" && "$work" == "$destination"/.rgos-build.* ]] && /bin/rm -rf "$work"' EXIT
bundle="$work/RGOS.app"
content="$bundle/Contents"
resources="$content/Resources"
/bin/mkdir -p "$content/MacOS" "$resources/server" "$resources/dist/assets"
/usr/bin/xcrun swiftc -parse-as-library -O Composio.swift Orgo.swift TaskAlerts.swift MacNotifications.swift \
  LocalServer.swift PrivateHost.swift Backups.swift ChatDownloads.swift ChatWindow.swift RGOS.swift -o "$content/MacOS/RGOS"
/usr/bin/xcrun swiftc -parse-as-library -O ReadText.swift -o "$content/MacOS/RGOSReadText"
/usr/bin/codesign --force --sign - "$content/MacOS/RGOSReadText"
images="$content/Helpers/RGOS Images.app"
/bin/mkdir -p "$images/Contents/MacOS"
/bin/cp Images.plist "$images/Contents/Info.plist"
/usr/bin/xcrun swiftc -parse-as-library -O CreateImage.swift -o "$images/Contents/MacOS/RGOSCreateImage"
/usr/bin/codesign --force --sign - "$images"
/bin/cp Info.plist "$content/"
/bin/cp bootstrap.mjs BackupLicenses.txt ../../web/rgos/assets/LICENSE-* "$resources/"
# Bundle only imported runtime code and generated PWA assets. Exclude accounts,
# development files, browser profiles and the live storage directory.
"$bundler" ../server/index.mjs --bundle --platform=node --target=node24 --format=esm \
  --banner:js='import {createRequire as makeRequire} from "node:module";const require=makeRequire(import.meta.url);' \
  --outfile="$resources/server/index.mjs"
# Separate private helper. No backup command or credentials on the web server.
"$bundler" ../server/backup.mjs --bundle --platform=node --target=node24 --format=esm \
  --banner:js='import {createRequire as makeRequire} from "node:module";const require=makeRequire(import.meta.url);' \
  --outfile="$resources/server/backup.mjs"
node --input-type=module - "$resources" <<'JS'
import { copyFileSync, lstatSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const dest = process.argv[2]
writeFileSync(join(dest, 'node.path'), process.execPath)
for (const folder of ['', 'assets']) {
  const root = join('../dist', folder)
  if (lstatSync(root).isSymbolicLink()) throw Error('Use a local production build.')
  for (const file of readdirSync(root)) {
    const allowed = folder
      ? /^[A-Za-z0-9_.-]+\.(?:js|css|woff2|svg)$/
      : /^(?:index\.html|sw\.js|manifest\.webmanifest|rgos-build\.txt|(?:apple-touch-icon|badge-72|favicon-32|icon-192|icon-512|icon-maskable-512)\.png)$/
    if (!allowed.test(file)) continue
    const asset = join(root,file)
    if (!lstatSync(asset).isFile()) throw Error('Unexpected bundle asset.')
    copyFileSync(asset,join(dest,'dist',folder,file))
  }
}
const png = readFileSync(join(dest,'dist','icon-512.png'))
const header = Buffer.alloc(16)
header.write('icns')
header.writeUInt32BE(png.length+16,4)
header.write('ic09',8)
header.writeUInt32BE(png.length+8,12)
writeFileSync(join(dest,'RGOS.icns'),Buffer.concat([header,png]))
JS
/bin/cp ../../LICENSE ../../NOTICE ../../THIRD_PARTY_NOTICES.md "$resources/"
/usr/bin/codesign --force --sign - "$bundle"
/usr/bin/codesign --verify --strict "$bundle"
/bin/mv -n "$bundle" "$target"
[[ ! -e "$bundle" ]] || { print -u2 'Could not install RGOS.app.'; exit 1; }
/usr/bin/codesign --verify --strict "$target"
print "Created $target"
if [[ -n "$desktopLink" ]]; then
  /bin/ln -sh "$target" "$desktopLink"
  print "Linked $desktopLink"
fi
print 'Double-click RGOS.app to open. Use RGOS in the menu bar to reopen, restart or quit.'
