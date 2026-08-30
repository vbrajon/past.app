# Drive

A personal E2EE drive. One file tree. Files are the truth. You read; the host does not.

Pitch: your files, one tree, every device. Lives in _your_ store (folder, Storage Box, or S3). Phone and computer see a disk, not an app. Unlock is Face ID. A paper recovery code if everything burns. Camera roll uploads, then the phone deletes **only** what is re-checked present on the drive. No always-on machine at home for S3/box. No database.

Pieces: authorizer (`server/index.ts`), client (`www/drive.js`), appstore (`www/app.js`), iOS/Android shells.

## Roadmap

- [x] mobile file picker
- [x] mobile backup / freeup
- [x] mobile passkey
- [x] photo galery
- [x] file explorer
- [x] store fs / webdav / s3
- [x] store encryption
- [x] https://drive.past.app/ - r2 + durable object
- [x] https://box.past.app/ - storage box + durable object
- [x] background sync — journal polling, every device converges (app + web)
- [x] folder sync (mobile) — pick local folders, up-synced to /<folder>/<relpath>
- [ ] photo metadata search (date, location, path/filename, description, OCR, tags)
- [ ] photo vector search (similarity, text, people)
- [ ] sharing
- [ ] realtime sync & collaboration

## Decisions

**Private store + authorizer + N frontends.** Survive without a trusted machine always on. s3, fs, webdav. Authorizer authenticates with passkey and mints access; frontends talk to storage. Client-side crypto from day one.

Rejected: always-on gateway that encrypts and proxies (single point of failure/trust, doubled bandwidth). SaaS (Google Photos, Ente, managed Immich) — lock-in, price at volume, or Postgres-as-truth. Tailscale-only — no third-party sharing, no multi-ecosystem.

**Files are the truth.** No database. Index, thumbnails, gallery are disposable caches. Each piece of the system lives in one source file, no extra deps (Bun/TS, WebCrypto, native views). Anything that needs non-regenerable state is refused, or stored as files in the drive.

**One master key, many envelopes.** File keys under one master, plaintext only on the client. Envelopes: passkeys (PRF) and one machine-generated paper code (128 bits, shown once — lose all passkeys and the paper = data dead, on purpose). Revoking an envelope does not kick a device that already copied the key; rotation re-wraps the 64-byte DRV1 header, bodies untouched. The provider sees names/sizes/dates until opaque keys + journal.

**One web app, WebView shells.** Features live in the E2EE gallery. iOS/Android are one-screen WebViews (native `prompt`/`alert`, system-gesture exclusion). Native file pickers come back when they speak DRV1. Crypto needs a secure context (`localhost` via `adb reverse` today, HTTPS tomorrow).

**Journal is truth, index is a cache.**
- Objects at opaque keys (`o/<id>`, thumbs `t/<id>`). Metadata (id → path, date, size) is append-only encrypted journal (`j/<timestamp>-<rand>`). Writers never collide.
- Index (`.index`) is a compaction; lose it, replay. Boot paints a MK-namespaced local cache, then always loads store `.index` + journal delta. Client cache never seeds compaction.
- Rejected: index-as-truth (write conflicts, non-regenerable) and plaintext-name cache. The host sees sizes and dates of opaque objects, not paths.

**One store, three drivers.** `STORE=s3|fs|webdav`. Gallery: get/put/delete; journal lists. No dual-mount. Switching store = copy the objects.
- `s3` (default) — presign, client↔bucket. `S3_*` as today.
- `fs` — authorizer pumps `/o/` (5 min cap). `DRIVE_ROOT` (default `.data`) on the authorizer host.
- `webdav` — shell talks WebDAV after `GET /store` (url/user/pass leave the authorizer); bun `/o/` for bare web / `.auth`. `WEBDAV_URL` `WEBDAV_USER` `WEBDAV_PASS`.

## Notes

- Bun `S3Client` strips trailing-slash keys; empty-dir markers must be a real key inside the prefix.
- `Bun.write(dest, Response)` stalls on some PUT bodies — pump with `writer()`.
- WebView `crypto.subtle` needs a secure context: `http://localhost` via `adb reverse`, never `10.0.2.2`. Reverse every port the page hits (authorizer **and** signed-URL host).
- `isUVPAA` lies in WebViews. Native ceremony via the bridge.
- A recovery code exists only if `/recover` returns 200. The unlabeled `recovery` slot is a singleton; named `code:<label>` slots coexist.
- Client cache must never seed compaction; truth is server `.index`+journal. Namespace cache by MK fingerprint.

File Provider / DocumentsProvider list and open DRV1 after unlock (`publishDisk`); writes journal a new object. Crypto in the extension is the DRV1 subset of `drive.js`.
