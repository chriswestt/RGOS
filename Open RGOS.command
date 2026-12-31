#!/bin/zsh
# Local single-owner launcher. The hosted service uses node server/index.mjs.
set -eu
cd "${0:A:h}/rgos"
if [[ ! -f dist/index.html || ! -d node_modules ]]; then
  print 'Complete first install in rgos/README.md before launching.'
  exit 1
fi
if [[ -n "${RGOS_ORIGIN:-}" || -n "${RGOS_OWNER_KEY:-}" ]]; then
  print 'Use npm start for a private HTTPS deployment.'
  exit 1
fi
export RGOS_PORT=4317
url=http://127.0.0.1:4317
is_ready() {
  curl --silent --fail --noproxy '*' --max-time 2 "$url/manifest.webmanifest" 2>/dev/null | grep -q '"name":"RGOS"'
}
if is_ready; then
  open "$url"
  exit 0
fi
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
print 'Keep this window open to run RGOS. Press Control-C to stop.'
node server/index.mjs &
worker=$!
trap 'kill -TERM "$worker" 2>/dev/null || true' EXIT
trap 'exit 0' INT TERM HUP
for attempt in {1..60}; do
  if ! kill -0 "$worker" 2>/dev/null; then wait "$worker"; exit 1; fi
  if is_ready; then
    open "$url"
    wait "$worker"
    exit 0
  fi
  sleep 0.2
done
print 'RGOS did not start on port 4317. Check the server messages above.'
exit 1
