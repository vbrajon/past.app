#!/bin/sh
# Ship www/ to the VPS and restart the hosted layer. version.json first: the commit deployed (a "+" when the tree
# had uncommitted changes) and the moment — Settings › Debug › Version shows it, sw.js keys its snapshot on it.
set -eu
HOST="${PAST_HOST:-root@<vps-ip>}"
cd "$(dirname "$0")/../.."
printf '{"v":"%s%s","at":"%s"}' "$(git rev-parse --short HEAD)" "$(git diff --quiet HEAD -- . || printf +)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > version.json
rsync -az --delete --exclude node_modules --exclude .wrangler --exclude '*.test.*' --exclude design/tools --exclude design/deck/mockups ./ "$HOST:/srv/past/app/"
ssh "$HOST" 'chown -R past:past /srv/past/app && install -m 644 /srv/past/app/hosted/deploy/past.service /etc/systemd/system/past.service && install -m 644 /srv/past/app/hosted/deploy/Caddyfile /etc/caddy/Caddyfile && systemctl daemon-reload && systemctl restart past && systemctl reload caddy && sleep 1 && systemctl is-active past'
