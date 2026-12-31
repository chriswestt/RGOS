#!/bin/zsh
# Local single-owner launcher. The hosted service uses node server/index.mjs.
set -eu
cd "${0:A:h}/rgos"
if [[ -n "${RGOS_ORIGIN:-}" || -n "${RGOS_OWNER_KEY:-}" ]]; then
  print 'Use npm start for a private HTTPS deployment.'
  exit 1
fi
export RGOS_PORT=4317
url=http://127.0.0.1:4317
is_ready() {
  local result
  result=$(curl -q --silent --noproxy '*' --max-time 2 -o /dev/null \
    -w '%{http_code}:%header{x-rgos-build}' "$url/manifest.webmanifest") || return 1
  [[ "$result" == "200:$build_id" ]]
}
# Finder can omit the native provider clients as well as npm / nvm.
if [[ -d "$HOME/.local/bin" && ":${PATH}:" != *":$HOME/.local/bin:"* ]]; then
  export PATH="$PATH:$HOME/.local/bin"
fi
has_rgos_node() {
  command -v node >/dev/null && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'
}
if ! has_rgos_node; then
  for node_dir in "$HOME"/.nvm/versions/node/v*/bin(NnOn) /opt/homebrew/bin /usr/local/bin; do
    if [[ -x "$node_dir/node" ]]; then
      export PATH="$node_dir:$PATH"
      if has_rgos_node; then break; fi
    fi
  done
fi
if ! has_rgos_node; then
  print 'RGOS needs Node.js 24 or newer.'
  exit 1
fi
# An existing listener might belong to a different checkout or another app.
if ! node -e '
  const probe = require("node:net").createServer()
  probe.once("error", () => process.exit(1))
  probe.listen(Number(process.env.RGOS_PORT), "127.0.0.1", () => probe.close())
'; then
  print 'Port 4317 is unavailable. Quit the other copy of RGOS or the app using that port, then try again.'
  exit 1
fi
if [[ ! -f dist/index.html || ! -f dist/rgos-build.txt || ! -d node_modules ]] || ! node build-id.mjs --check; then
  if ! command -v npm >/dev/null; then
    print 'Install Node.js 24 or newer with npm, then open RGOS again.'
    exit 1
  fi
  print 'Setting up RGOS. Installing dependencies and building the app can take a few minutes.'
  if ! node setup.mjs; then
    print 'Setup failed. Check the messages above, then open RGOS again to retry.'
    exit 1
  fi
fi
build_id=$(<dist/rgos-build.txt)
if [[ ! "$build_id" =~ '^[0-9a-f]{64}$' ]]; then
  print 'Could not verify this RGOS build. Run node rgos/setup.mjs from the checkout and try again.'
  exit 1
fi
print 'Keep this window open to run RGOS. Press Control-C to stop.'
node server/index.mjs &
worker=$!
trap 'kill -TERM "$worker" 2>/dev/null || true' EXIT
trap 'exit 0' INT TERM HUP
for attempt in {1..60}; do
  if ! kill -0 "$worker" 2>/dev/null; then wait "$worker"; exit 1; fi
  if is_ready && kill -0 "$worker" 2>/dev/null; then
    open "$url"
    wait "$worker"
    exit 0
  fi
  sleep 0.2
done
print 'RGOS did not start on port 4317. Check the server messages above.'
exit 1
