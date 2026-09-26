#!/bin/sh
# past.app/cli.sh — the Past command line: the `pastapp` package (its bin is `past`) on Node 24+ when this machine
# has one, else on Bun, installed here.
#   curl -fsSL past.app/cli.sh | sh
set -eu
node_ok() { command -v node >/dev/null 2>&1 && [ "$(node -p 'process.versions.node.split(".")[0]')" -ge 24 ]; }
if node_ok; then
  npm install -g pastapp@latest
  hint=""
else
  case ":$PATH:" in *":$HOME/.bun/bin:"*) onpath=1 ;; *) onpath=0 ;; esac
  export PATH="$HOME/.bun/bin:$PATH"
  if ! command -v bun >/dev/null 2>&1; then
    echo "Installing Bun (bun.sh)…"
    curl -fsSL https://bun.sh/install | bash >/dev/null
  fi
  bun install -g pastapp@latest
  [ "$onpath" = 1 ] && hint="" || hint="Open a new terminal, or: export PATH=\"\$HOME/.bun/bin:\$PATH\""
fi
echo
echo "Past CLI installed."
[ -z "$hint" ] || echo "$hint"
echo "Then, with the code from the page (Settings › Devices › Add a computer):"
echo "  past login https://past.app/<handle> <code>"
