# Drive

A personal E2EE drive. One file tree. Files are the truth. You read; the host does not.

Pitch: your files, one tree, every device. Lives in _your_ store (folder, Storage Box, or S3). Phone and computer see a disk, not an app. Unlock is Face ID. A paper recovery code if everything burns. Camera roll uploads, then the phone deletes **only** what is re-checked present on the drive. No always-on machine at home for S3/box. No database.

Pieces: authorizer (`server/index.ts`), client (`www/drive.js`), appstore (`www/app.js`), iOS/Android shells.

## Roadmap

- [x] mobile passkey
- [x] mobile backup / freeup
- [x] mobile file picker
- [x] store fs / webdav / s3
- [x] store encryption
- [x] file explorer
- [x] photo galery
- [x] https://drive.past.app/ - storage box + worker + do
- [x] metadata search
- [x] vector search
- [ ] realtime sync
- [ ] sharing
- [ ] collaboration

Layers:

- Core - Authorizer, store, mobile backup, explorer (`§ glue/services/explorer` in `www/app.js`)
- Photo App - `§ photos` in `www/app.js`
- Vector search - `www/seek.js` + `§ seek-ui` in `www/app.js`

Optional layers register into the `apps` map and are deletable: core only iterates the registry, never names them. Removing `§ photos` leaves a files-only drive; removing `seek.js` (or `§ seek-ui`) leaves date/camera search. Enforced by the `core boots without seek.js` test in `www/flow.test.ts`.

## Decisions

**Private store + authorizer + N frontends.** Survive without a trusted machine always on. s3, fs, webdav. Authorizer authenticates with passkey and mints access; frontends talk to storage. Client-side crypto from day one.

Rejected: always-on gateway that encrypts and proxies (single point of failure/trust, doubled bandwidth). SaaS (Google Photos, Ente, managed Immich) — lock-in, price at volume, or Postgres-as-truth. Tailscale-only — no third-party sharing, no multi-ecosystem.

**Files are the truth.** No database. Index, thumbnails, gallery are disposable caches. Each piece of the system lives in one source file, no extra deps (Bun/TS, WebCrypto, native views). Anything that needs non-regenerable state is refused, or stored as files in the drive.

**One master key, many envelopes.** File keys under one master, plaintext only on the client. Envelopes: passkeys (PRF) and one machine-generated paper code (128 bits, shown once — lose all passkeys and the paper = data dead, on purpose). Revoking an envelope does not kick a device that already copied the key; rotation re-wraps the 64-byte DRV1 header, bodies untouched. The provider sees names/sizes/dates until opaque keys + journal.

**One web app, WebView shells.** Features live in the E2EE gallery. iOS/Android are one-screen WebViews (native `prompt`/`alert`, system-gesture exclusion). Native file pickers come back when they speak DRV1. Crypto needs a secure context (`localhost` via `adb reverse` today, HTTPS tomorrow).

**Journal is truth, index is a cache.**
- Objects at opaque keys (`o/<id>`, thumbs `t/<id>`). Metadata (id → path, date, size, `ph` blurry placeholder, EXIF `t`/`ll`/`cam`/`w`/`h`) is append-only encrypted journal (`j/<timestamp>-<rand>`): records `put` | `rm` | `meta` (batched per-id merge — likes/tags ride the same op later). Writers never collide. Extraction: `tools/meta-push.ts` (local originals first, ranged DRV1 head as fallback).
- Index (`.index`) is a compaction; lose it, replay. Boot paints a MK-namespaced local cache, then always loads store `.index` + journal delta. Client cache never seeds compaction.
- Rejected: index-as-truth (write conflicts, non-regenerable) and plaintext-name cache. The host sees sizes and dates of opaque objects, not paths.

**One store, three drivers.** `STORE=s3|fs|webdav`. Gallery: get/put/delete; journal lists. No dual-mount. Switching store = copy the objects.
- `s3` (default) — presign, client↔bucket. `S3_*` as today.
- `fs` — authorizer pumps `/o/` (5 min cap). `DRIVE_ROOT` (default `.data`) on the authorizer host.
- `webdav` — shell talks WebDAV after `GET /store` (url/user/pass leave the authorizer); bun `/o/` for bare web / `.auth`. `WEBDAV_URL` `WEBDAV_USER` `WEBDAV_PASS`.

**Seek: vectors are a cache, the model runs where the plaintext is.** `www/seek.js`. The host never sees pixels, so SigLIP2-384 (ONNX, WebGPU/wasm) embeds in a Worker on the client, fed by already-decrypted 384px grid thumbs — zero original downloads, and 384 input uses the thumb at full detail. Each photo is **5 int8 vectors** (global + 4 quadrant crops, ~3.9 KB; ~31 MB for 8k photos). Queries are ensembled — raw + "a photo of {q}" + "une photo avec {q}", one batched forward, scores max-fused over queries × views. On a 6-query labeled bench over the real 8k library, crops+templates took the mean best-rank from 157 (global raw) to **11.8**; individual photos can still lose to crop-inflated competitors (the vitale selfie: 73 global-raw vs ~116 full stack) — scene phrasing or OCR covers those. Warm query ≈ **90 ms** end-to-end (28 ms text embed on WebGPU fp16, 62 ms scan), ~215 ms keystroke→painted tiles; queued keystrokes are skipped before embedding, an in-flight forward finishes (~28 ms) but its scan is skipped. Photo→photo similarity is an int8 dot on global views, no model load. Vectors live in the drive like everything else: append-only encrypted chunks `s/<ts>-<rand>` compacted to `/.seek` — journal doctrine; `model+quant+vpp` guards make format changes a clean re-embed, never a merge. Opt-in propagates account-wide (chunks in the store = evidence); shells (iOS/Android) never embed and never take the GPU text path (the worker is told by the main thread — `navigator.gpu` exists on iPhones too).
- **Split text tower** (`tools/seek-export.py`, `seek-models` R2 bucket): the 256k-vocab Gemma embedding matrix is a lookup table, not compute — 196 MB int8 stays in OPFS, ~64 row reads (~50 KB) per query; only the 12 encoder layers enter ORT: **fp16 on WebGPU** (SDPA re-export — eager-attention Casts break fp16 conversion — cos 1.0 vs f32, 172 MB) or **int8 on wasm** (86 MB, shells/no-GPU). The stock 283 MB tower peaked ~850 MB in RAM and jetsam-killed WKWebView on every phone query. Model files are versioned by filename (`-b3`, `-fp16`): OPFS treats any non-empty cache entry as final, so a graph change under the same name strands every existing client.
- Sync access handles are exclusive per file across the origin: acquire with retries, hold only transiently — a handle held for the session blanks every other tab.
- Rejected: server-side embedding (host sees plaintext *and* queries), sign-binarized vectors (measured: float top-5 hits fell to rank 60-90), **PRF** (measured: median rank improved but tail exploded — "rib" 33 → 4362 — a wrong top-20 locks in the wrong cluster), fp16 index vectors (8× int8 bytes for ±1 rank), a vector DB (brute-force scores in ms at this scale), Cache API for models (WKWebView silently rejects 300 MB bodies).

## Notes

- Bun `S3Client` strips trailing-slash keys; empty-dir markers must be a real key inside the prefix.
- `Bun.write(dest, Response)` stalls on some PUT bodies — pump with `writer()`.
- WebView `crypto.subtle` needs a secure context: `http://localhost` via `adb reverse`, never `10.0.2.2`. Reverse every port the page hits (authorizer **and** signed-URL host).
- `isUVPAA` lies in WebViews. Native ceremony via the bridge.
- A recovery code exists only if `/recover` returns 200. The unlabeled `recovery` slot is a singleton; named `code:<label>` slots coexist.
- Client cache must never seed compaction; truth is server `.index`+journal. Namespace cache by MK fingerprint.

File Provider / DocumentsProvider list and open DRV1 after unlock (`publishDisk`); writes journal a new object. Crypto in the extension is the DRV1 subset of `drive.js`.
