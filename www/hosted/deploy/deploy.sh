#!/bin/sh
# Ship www/ to the VPS and restart the hosted layer. version.json first: the commit deployed (a "+" when the tree
# had uncommitted changes) and the moment — Settings › Debug › Version shows it, sw.js keys its snapshot on it.
set -eu
HOST="${PAST_HOST:?set PAST_HOST (e.g. root@<vps-ip>)}"
cd "$(dirname "$0")/../.."
printf '{"v":"%s%s","at":"%s"}' "$(git rev-parse --short HEAD)" "$(git diff --quiet HEAD -- . || printf +)" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" > version.json
rsync -az --delete --exclude node_modules --exclude '*.test.*' --exclude design/tools --exclude design/deck/mockups ./ "$HOST:/srv/past/app/"
ssh "$HOST" 'set -e; cd /srv/past/app/hosted/deploy; chown -R past:past /srv/past/app /srv/past/data
install -m 644 past.service /etc/systemd/system/past.service; install -m 644 Caddyfile /etc/caddy/Caddyfile; install -m 644 litestream.yml /etc/litestream.yml
systemctl daemon-reload; systemctl enable -q past litestream; systemctl restart past; sleep 1; systemctl restart litestream; systemctl reload-or-restart caddy
systemctl is-active past litestream caddy'
