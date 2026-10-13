# Past

Files, end-to-end encrypted, synced.

Pitch: Your files, safe, synced on every device. Camera roll uploads, folder back-up, free-up, on native file picker. Unlock with Touch or Face ID. Open-source and self-hostable.

Features: Storage, Encryption, Sync, Mount, Apps

Pieces: authorizer (`www/server/`), hosting layer (`www/hosted/`), CLI (`www/cli/`), client (`www/drive.js`), file explorer core (`www/app.js`), apps (`www/apps/`: media, photos, backup, history, import, transfer, settings — each deletable; an app with libraries of its own is a folder), design (`www/design/`), iOS/Android shells.

Products: Past Drive, Past Photos, Past Copy / Past Voice, Past Launcher

Competitor, Inspiration: Google Drive & Photos, Apple iCloud, Proton, Ente, Immich, PolarSteps

## Roadmap

- --- DATA ---
- [x] **DATA-01** - Mobile passkeys, recovery, devices
- [x] **DATA-02** - Storage fs, WebDAV, S3
- [x] **DATA-03** - File encryption
- [x] **DATA-04** - Mobile file picker
- [x] **DATA-05** - Desktop mount, CLI
- [x] **DATA-06** - Trash, history 30 days
- --- SYNC ---
- [x] **SYNC-01** - Phone backup, free space
- [x] **SYNC-02** - Cross-device refresh
- [x] **SYNC-03** - Takeout ZIP resumable
- [x] **SYNC-04** - Offline on web, iOS, Android, CLI
- [x] **SYNC-05** - Sharing links, passwords, device limits
- [ ] **SYNC-06** - Edition, Collaboration
- --- APPS ---
- [x] **APPS-01** - File explorer
- [x] **APPS-02** - Photo gallery
- [x] **APPS-03** - Metadata search
- [x] **APPS-04** - Vector search, for photos & videos
- [ ] **APPS-05** - OCR, audio transcripts, summaries
- [ ] **APPS-06** - Photo layer, object & people recognition
- [ ] **APPS-07** - Photo map, polarsteps
- [x] **APPS-08** - Mobile notifications & widgets
- --- HOST ---
- [x] **HOST-01** - Storage Box, VPS
- [x] **HOST-02** - Accounts, handles, claim links
- [x] **HOST-03** - Signup, billing, household invites
- [ ] **HOST-04** - App Store, Play Store, CLI, Version Updater
- [ ] **HOST-05** - Bot - Automatic storage growth
- --- SITE ---
- [x] **SITE-01** - Landing page, pricing, demo
- [x] **SITE-02** - Ideas, Bugs, Votes
- [ ] **SITE-03** - Company, Legal, Terms, Licence
- [ ] **SITE-04** - Marketing, Branding
- [ ] **SITE-05** - Analytics, Sentry

## Decisions

- **DATA** - No provider recovery; lost keys mean lost access.
- **DATA** - Journal is truth; index is a cache; no database.
- **DATA** - A device is a random id, not a passkey (passkeys sync); every put carries it, names are journaled rows resolved at render.
- **SYNC** - Thumbs and search first; originals later. Free-up verifies before deleting.
- **SYNC** - Client-side import, one planner, original metadata kept.
- **SYNC** - Takeout is read by range, never downloaded: one click is all Google counts, five per part.
- **SYNC** - Revocation cannot erase copies already downloaded.
- **APPS** - Models run on devices, never on the server.
- **APPS** - Memories are picked on the phone, widget and the notification read plain files, never the key.
- **HOST** - Hosting stays optional; grow boxes before moving accounts.
- **HOST** - The account's state (placement, cap secret, household, share counters) keeps what changes; passkeys and recovery live on the box.
- **HOST** - The worker answers what repeats: pages, `/ls`, `/sign` in batches of 512 and `/o`.
- **HOST** - One VPS in the box's datacenter (fsn1): Bun runs the worker and its objects over SQLite, Litestream streams it to the box, Caddy sits behind Cloudflare's proxy. No per-request caps, a box round trip in milliseconds.
- **HOST** - A handover between two accounts moves bytes, never copies them. One box per household.
- **SITE** - AGPL-3.0: anyone self-hosts; a hosted fork publishes its changes.

## Options

- **HOST** - A home mirror is $1k for the box, then $2k per 90 TB vdev.
- **HOST** - A colocated rack is the same hardware plus $150/mo rent and always-on power; service not available ATM.
