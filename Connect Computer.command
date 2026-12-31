#!/bin/zsh
# Let RGOS bots use this Mac when the owner asks. See rgos/COMPUTERS.md.
set -eu
here="${0:A:h}/rgos/noca/install.mjs"
has_node() {
  command -v node >/dev/null && node -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)'
}
if ! has_node; then
  for node_dir in "$HOME"/.nvm/versions/node/v*/bin(NnOn) /opt/homebrew/bin /usr/local/bin; do
    if [[ -x "$node_dir/node" ]]; then
      export PATH="$node_dir:$PATH"
      if has_node; then break; fi
    fi
  done
fi
if ! has_node; then
  print 'RGOS needs Node.js 24 or newer.'
  exit 1
fi
node "$here" "$@"
