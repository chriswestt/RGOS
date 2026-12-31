#!/bin/zsh -f
# For local packaging only. The owner opens the resulting native app in Finder.
set -euo pipefail
umask 077
if (( $# != 1 )) || [[ "$1" != /* || ! -d "$1" || -L "$1" ]]; then
  print -u2 "Supply the absolute path of a local build folder containing RGOS.app."
  exit 1
fi
cd "${0:A:h}"
input="$1/RGOS.app"
destination="$1/Update RGOS.app"
[[ -d "$input" && ! -L "$input" && ! -e "$destination" && ! -L "$destination" ]] || {
  print -u2 "Use a fresh folder with RGOS.app and no existing updater."
  exit 1
}
/usr/bin/codesign --verify --strict --deep "$input"
hash=$(/usr/bin/codesign --display --verbose=4 "$input" 2>&1 | /usr/bin/awk -F= '/^CDHash=/ { print $2 }')
[[ ${#hash} == 40 && "$hash" != *[^0-9a-f]* ]] || exit 1
work=$(/usr/bin/mktemp -d "$1/.local-update.XXXXXXXX")
trap '[[ -n "$work" && "$work" == "$1"/.local-update.* ]] && /bin/rm -rf "$work"' EXIT
/usr/bin/xcrun swiftc -parse-as-library -D UPDATE_TEST Update.swift UpdateTests.swift -o "$work/test"
"$work/test" "$input" "$work" "$hash"
app="$work/Update RGOS.app"
/bin/mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
/usr/bin/xcrun swiftc -O -parse-as-library Update.swift -o "$app/Contents/MacOS/Update"
/bin/cp "$input/Contents/Resources/RGOS.icns" "$app/Contents/Resources/"
info="$app/Contents/Info.plist"
/usr/bin/plutil -create xml1 "$info"
/usr/bin/plutil -insert CFBundleIdentifier -string local.rgos.update "$info"
/usr/bin/plutil -insert CFBundleExecutable -string Update "$info"
/usr/bin/plutil -insert CFBundlePackageType -string APPL "$info"
/usr/bin/plutil -insert CFBundleName -string 'Update RGOS' "$info"
/usr/bin/plutil -insert CFBundleIconFile -string RGOS.icns "$info"
/usr/bin/plutil -insert CFBundleVersion -string 1 "$info"
/usr/bin/plutil -insert RGOSBuildHash -string "$hash" "$info"
/usr/bin/codesign --force --sign - "$app"
/usr/bin/codesign --verify --strict --deep "$app"
/bin/mv -n "$app" "$destination"
[[ ! -e "$app" ]] || exit 1
print "Created $destination"
