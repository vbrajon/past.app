# Drive

A personal E2EE drive. One file tree. Files are the truth. You read; the host does not.

Pitch: your files, one tree, every device. Lives in *your* store (folder, Storage Box, or S3). Phone and computer see a disk, not an app. Unlock is Face ID. A paper recovery code if everything burns. Camera roll uploads, then the phone deletes **only** what is re-checked present on the drive. No always-on machine at home for S3/box. No database.

Pieces: authorizer (`server/index.ts`), client (`www/drive.js`), frontend (`www/app.js`), iOS/Android shells.

## Language

**Drive** — the one file tree, source of truth. Index, thumbnails, gallery derive from it and can be rebuilt.
_Avoid_: cloud, library

**Frontend** — any consumer of the drive: web gallery, WebView shells. None is privileged.
_Avoid_: app (ambiguous), client (network sense)

**Shell** — the minimal native app (WebView + OS dialogs) that hosts the web gallery on iOS/Android. A feature is written once, in the web.
_Avoid_: native app, wrapper

**Photo library** — the photos frontend (timeline, thumbnails). A view of the drive, not the product.
_Avoid_: gallery (the screen), photo app (someone else's product)

**Archive** — the historical ingest (photos 2009→now). Currently a single copy on the Mac.

**Vault** — the drive encrypted at rest. The storage host cannot read or serve plaintext.
_Avoid_: locker, encrypted bucket

**Store** — the blob backend, one at a time: local folder, WebDAV (Storage Box), or S3. Frontends see get/put/delete; the journal lists.
_Avoid_: backend, rclone remote, cloud

**Authorizer** — the only server component: passkey → narrow access to the store. Never sees file bytes.
_Avoid_: backend, API, auth server

**Share** — read-only capability on a subtree, carried by an opaque revocable link. Survives renames.
_Avoid_: album, public link

**Thumbnail** — disposable encrypted cache (`/.thumbs/<path>`, DRV1), written at upload and rebuilt by the gallery if missing. The original is the only truth.
_Avoid_: server-side generation, plaintext cache

**Recovery code** — 32 machine-generated hex chars, printed, shown once; carries an envelope of the master key; revocable like a device.
_Avoid_: human-chosen phrase, secret question

**Free space** — delete a local media file only after per-file re-check that it is on the drive.
_Avoid_: cleanup

**Journal** — metadata truth: one small encrypted file per mutation (`j/…`, append-only, never deleted). Writers never collide — random names.
_Avoid_: application log, audit trail

**Index** — compacted cache of the journal, one encrypted object. Frontends list through it. Losing it is painless: replay the journal.
_Avoid_: database, catalog, source of truth

**Envelope** — the master key encrypted for one device passkey (PRF). Add or revoke envelopes; the master key never moves or transits.
_Avoid_: copy of the key

**Enrollment** — adding a device: WebAuthn hybrid (QR from a member device), then that device's own envelope.
_Avoid_: pairing, key sync

## Decisions

**Private store + authorizer + N frontends.** Survive without a trusted machine always on. S3 (MinIO → R2/B2), or `fs` / `webdav`. Authorizer authenticates with passkey and mints access; frontends talk to storage. Client-side crypto from day one.

Rejected: always-on gateway that encrypts and proxies (single point of failure/trust, doubled bandwidth). SaaS (Google Photos, Ente, managed Immich) — lock-in, price at volume, or Postgres-as-truth. Tailscale-only — no third-party sharing, no multi-ecosystem.

**Files are the truth.** No database. Index, thumbnails, gallery are disposable caches. Each piece of the system lives in one source file, no extra deps (Bun/TS, WebCrypto, native views). Anything that needs non-regenerable state is refused, or stored as files in the drive.

**One master key, many envelopes.** File keys under one master, plaintext only on the client. Envelopes: passkeys (PRF) and one machine-generated paper code (128 bits, shown once — lose all passkeys and the paper = data dead, on purpose). Revoking an envelope does not kick a device that already copied the key; rotation re-wraps the 64-byte DRV1 header, bodies untouched. The provider sees names/sizes/dates until opaque keys + journal.

**Journal is truth, index is a cache.** Objects at opaque keys (`o/<id>`, thumbs `t/<id>`). Metadata (id → path, date, size) is append-only encrypted journal entries (`j/<timestamp>-<rand>`). Index (`.index`) is a compaction; lose it, replay. Boot: local cache, else index, else full replay, then journal delta. Rejected: index-as-truth (write conflicts, non-regenerable) and plaintext-name cache.

**One web app, WebView shells.** Features live in the E2EE gallery. iOS/Android are one-screen WebViews (native `prompt`/`alert`, system-gesture exclusion). Native file pickers come back when they speak DRV1. Crypto needs a secure context (`localhost` via `adb reverse` today, HTTPS tomorrow).

**Native passkey ceremonies, web crypto.** WebViews have no WebAuthn. Shells expose `webauthnCreate`/`webauthnGet` — OS ceremony (Credential Manager / ASAuthorization+PRF), same WebAuthn JSON. Protocol, envelopes, HKDF, DRV1 stay in `www/drive.js`. Rejected: system-browser handoff; dual native crypto. Cost: iOS associated domain (HTTPS AASA; dev: `server/tls.ts` on :443, `drive.localhost`); Android Google account for GMS passkeys. Recovery code is the universal path.

**One store, three drivers.** `STORE=s3|fs|webdav`. Gallery: get/put/delete; journal lists.

| Driver | Bytes | Env |
|---|---|---|
| `s3` (default) | presign, client↔bucket | `S3_*` as today |
| `fs` | authorizer pumps `/o/` (5 min cap) | `DRIVE_ROOT` (default `.data`) on the authorizer host |
| `webdav` | shell talks WebDAV after `GET /store`; bun `/o/` for bare web / `.auth` | `WEBDAV_URL` `WEBDAV_USER` `WEBDAV_PASS` |

No dual-mount. Switching store = copy the objects.

## Status

- [x] Passkey → master key (PRF)
- [x] Enrollment, per-device revoke
- [x] Paper recovery code (envelope N+1)
- [x] Machine envelope codes (CLI)
- [x] Signer: bytes client↔store
- [x] E2EE gallery (timeline, search, upload)
- [x] Encrypted thumbnails, self-healing cache
- [x] Encrypted index: journal-truth + compacted cache
- [x] Opaque names at the store
- [x] iOS + Android WebView shells (adaptive lock, masked code, emulator-proven)
- [x] Thumbnails: lazy months + encrypted cache (3.3 s → 0.06 s on unlock)
- [x] Native passkeys in shells (iOS proven to system sheet; Android to GMS-account wall)
- [x] Enroll this device from the gallery (🔑 after code unlock)
- [x] Camera-roll backup + free space (⬆️/🧹, verified before delete, proven Android)
- [x] Store drivers: s3 / fs / webdav
- [x] One web app (`/` switcher, `/photos`, `/drive`)
- [x] Phone ingest: granted folders (SAF / Files) + streaming DRV1 PUT
- [x] Backup large files + foreground-service / background-task while the page encrypts
- [x] File Provider / DocumentsProvider (list/open/write after unlock)
- [ ] Rest of archive → R2/B2 (36 GB, credentials required)
- [ ] Real HTTPS domain: AASA + assetlinks → passkeys everywhere without dev scaffolding
- [ ] QR enrollment on real phones
- [ ] fsck: store orphans vs journal
- [ ] Share v2 (grants)
- [ ] Device to device
- [ ] Immich (calibration of the photo view, not a replacement)

## Run

Authorizer (S3 / MinIO):

```sh
bun server/index.ts          # :8090
```

Local folder:

```sh
STORE=fs DRIVE_ROOT=~/Drive bun server/index.ts
```

Storage Box:

```sh
STORE=webdav WEBDAV_URL=https://uXXXX.your-storagebox.de \
  WEBDAV_USER=… WEBDAV_PASS=… bun server/index.ts
```

iOS passkeys in sim: `server/tls.ts` on :443, inject `server/tls/cert.pem`, `DRIVE_URL=https://drive.localhost`.


## Shells

Same web page. Shells add: WebView, native dialogs, passkey bridge (ceremony on the OS — crypto stays in the page), file picker, system-gesture exclusion.

Need `minio` (if S3), `authz` (:8090), and for iOS passkeys `authz-tls` (:443).

**iOS sim:** `SIMCTL_CHILD_DRIVE_URL=https://drive.localhost`, AASA cert once (`xcrun simctl keychain booted add-root-cert server/tls/cert.pem`), Face ID enrolled. Unlock → native passkey sheet → paper code → in. Then Unlock = native passkey.

Web: `/?code=<recovery>` recovers and strips the param. Same code as the paper envelope.

```sh
cd ios && xcodegen
xcodebuild -project Drive.xcodeproj -scheme Drive \
  -destination 'platform=iOS Simulator,id=<booted UDID>' build
xcrun simctl install booted <compiled .app> && xcrun simctl launch booted com.vbrajon.drive
```

Proof (native passkey only): `TEST_RUNNER_DRIVE_CODE=<code> xcodebuild test -project Drive.xcodeproj -scheme Drive -destination 'platform=iOS Simulator,id=<UDID>'`

**Android emulator:** Credential Manager reached; **creating** a passkey needs a Google account + lock screen. Recovery code is the automatic fallback.

```sh
cd android && gradle -q assembleDebug
adb install -r app/build/outputs/apk/debug/app-debug.apk
adb reverse tcp:8090 tcp:8090   # authorizer
adb reverse tcp:9000 tcp:9000   # signed MinIO URLs — both required for S3
adb shell am start -n com.vbrajon.drive/.ExplorerActivity
```

**⬆️ Backup** (shells only): OS lists the roll (DCIM/Pictures on Android, Recents on iOS); the page encrypts and uploads what the index lacks (name+size). v1: files ≤ 64 MB.

**🧹 Free space:** delete locally only what is re-verified on the drive, after two confirms (page then system). Never on local state alone.

Pixelated timeline shots in `docs/img/` (private photos).

**Stuck:** "Connect" / `file does not exist` = leftover old native app. Uninstall `com.vbrajon.drive`. WebAuthn-in-WebView message = stale page. Empty Android after `install -r` → `adb shell pm clear com.vbrajon.drive`.

## Notes

- Bun `S3Client` strips trailing-slash keys; empty-dir markers must be a real key inside the prefix.
- `Bun.write(dest, Response)` stalls on some PUT bodies — pump with `writer()`.
- WebView `crypto.subtle` needs a secure context: `http://localhost` via `adb reverse`, never `10.0.2.2`. Reverse every port the page hits (authorizer **and** signed-URL host).
- `isUVPAA` lies in WebViews. Native ceremony via the bridge.
- A recovery code exists only if `/recover` returns 200. The unlabeled `recovery` slot is a singleton; named `code:<label>` slots coexist.
- Client cache must never seed compaction; truth is server `.index`+journal. Namespace cache by MK fingerprint.

File Provider / DocumentsProvider list and open DRV1 after unlock (`publishDisk`); writes journal a new object. Crypto in the extension is the DRV1 subset of `drive.js`.
