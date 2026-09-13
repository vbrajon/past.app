#!/bin/sh
# past.app/cli.sh — the Past command line: Bun, then the `pastapp` package (its bin is `past`).
#   curl -fsSL past.app/cli.sh | sh
set -eu
case ":$PATH:" in *":$HOME/.bun/bin:"*) onpath=1 ;; *) onpath=0 ;; esac
export PATH="$HOME/.bun/bin:$PATH"
if ! command -v bun >/dev/null 2>&1; then
  echo "Installing Bun (bun.sh)…"
  curl -fsSL https://bun.sh/install | bash >/dev/null
fi
bun install -g pastapp@latest
echo
echo "Past CLI installed."
[ "$onpath" = 1 ] || echo "Open a new terminal, or: export PATH=\"\$HOME/.bun/bin:\$PATH\""
echo "Then, with the code from the page (palette › Add a computer):"
echo "  past login https://past.app/<handle> <code>"
