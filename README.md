# Drive

Files, end-to-end encrypted, synced.

Pitch: Your files, safe, synced on every device. Camera roll uploads, folder back-up, free-up, on native file picker. Unlock with Touch or Face ID. Open-source and self-hostable.

Features: Storage, Encryption, Sync, Mount, Apps

Pieces: authorizer (`www/server/`, run by `past serve`), hosting layer (`www/hosted/`), CLI (`www/cli/past.ts`), client (`www/drive.js`), appstore (`www/app.js`), design (`www/design/`: deck, boards, marketing, tools), iOS/Android shells.

Products: Past Drive, Past Photos, Past Copy / Past Voice, Past Launcher

Competitor, Inspiration: Google Drive & Photos, Apple iCloud, Proton, Ente, Immich

## Roadmap

- --- AUTH ---
- [x] **AUTH-01** - Mobile passkeys, recovery, devices
- --- DATA ---
- [x] **DATA-01** - Storage: fs, WebDAV, S3
- [x] **DATA-02** - File encryption
- [x] **DATA-03** - Native mobile file picker
- [ ] **DATA-04** - Desktop mount, CLI; binary download pending
- [x] **DATA-05** - File explorer
- [x] **DATA-06** - Photo gallery
- [x] **DATA-07** - Trash, history: 30 days
- --- SYNC ---
- [x] **SYNC-01** - Phone backup, free space
- [x] **SYNC-02** - Cross-device refresh
- [x] **SYNC-03** - Takeout ZIP: resumable, local or Google Drive
- [ ] **SYNC-04** - Offline, no sync, free
- [ ] **SYNC-05** - Sync rules, split
- --- FIND ---
- [x] **FIND-01** - Metadata search
- [x] **FIND-02** - Vector search, for photos & videos
- [ ] **FIND-03** - OCR, audio transcript, summaries
- --- LINK ---
- [x] **LINK-01** - Sharing: links, passwords, device limits
- [ ] **LINK-02** - Collaboration
- --- HOST ---
- [x] **HOST-01** - Storage Box, worker, DO
- [x] **HOST-02** - Accounts, handles, claim links
- [x] **HOST-03** - Signup, billing, household invites
- [ ] **HOST-04** - Automatic storage growth
- --- SITE ---
- [x] **SITE-01** - Landing page, pricing, demo
- [x] **SITE-02** - Ideas, votes
- [ ] **SITE-03** - Company, Legal, Terms

## Decisions

- **AUTH** - No provider recovery; lost keys mean lost access.
- **AUTH** - PRF passkeys only. The master key lives in RAM; on disk it exists only inside envelopes. No PRF, no drive.
- **DATA** - Journal is truth; index is a cache.
- **SYNC** - Thumbs and search first; originals later. Free-up verifies before deleting.
- **SYNC** - Client-side import, one planner, original metadata kept.
- **FIND** - Models run on devices, never on the server.
- **LINK** - Revocation cannot erase copies already downloaded.
- **HOST** - Hosting stays optional; grow boxes before moving accounts.
