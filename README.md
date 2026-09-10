# Drive

Files, end-to-end encrypted, synced.

Pitch: Your files, safe, syncronized on every device. Camera roll uploads, folder back-up, free-up, on native file picker. Unlock with Touch or Face ID. Open-source and self-hostable.

Features: Storage, Encryption, Sync, Mount, Apps

Pieces: authorizer (`www/server/`, run by `past serve`), hosting layer (`www/hosted/`), CLI (`www/cli/past.ts`), client (`www/drive.js`), appstore (`www/app.js`), design (`www/design/`: deck, boards, marketing, tools), iOS/Android shells.

Products: Past Drive, Past Photos, Past Copy / Past Voice, Past Launcher

Competitor, Inspiration: Google Drive & Photos, Apple iCloud, Proton, Ente, Immich

## Roadmap

- [x] store fs or webdav or s3
- [x] store encryption
- [x] mobile passkey
- [x] mobile backup / freeup
- [x] mobile file picker, native
- [x] desktop file picker, cli
- [x] file explorer
- [x] photo galery
- [x] metadata search
- [x] vector search
- [x] sharing, password, device
- [x] trash, time travel 30d
- [x] drive.past.app/ - storage box, worker, do
- [x] past.app/<handle> - accounts, one sub-account each, claim, CLI
- [x] signup + stripe - welcome, household invites, portal, meter, webhook
- [x] importer - dropzone web or oauth gdrive
- [ ] sync realtime, reactive
- [ ] sync engine, rules, dispatch
- [ ] collaboration

## Decisions

- **Shape** · private store + authorizer + N frontends
  - survives without a trusted machine always on
  - authorizer: passkey in, access token out; frontends talk to storage
  - rejected: encrypting gateway (single point of trust, doubled bandwidth), SaaS (lock-in, Postgres-as-truth), Tailscale-only (no third-party sharing)

- **Layers** · optional apps are files in `www/apps/`, listed in `index.html`; each imports `app.js`'s exports and `register`s. Delete the `<script>` line and the page boots without it
  - core = authorizer, store, mobile backup, explorer, viewer, sharing, history, sync (`www/app.js`, ~1650 lines, exports its surface: `state`, `dispatch`, `render`, thumbs, `owned`/`mounted`/`trash`…)
  - photos = `apps/photos.js`: gallery, rail, virtual grid, date/camera search; removing it leaves a files-only drive. Seek decorates it: `apps/seek.js` loaded by a dynamic import, delete the file and the search pane keeps dates and cameras
  - import = `apps/import.js` (the sheet, the run, the shell bridge) + `apps/import-zip.js` (zip central directory, plan, sidecars — pure, tested): Takeout zips read by `Blob.slice`, sealed in 64 KiB parts, resumed by path+size; the journal carries the records, the next boot compacts
    - **Import from Google Drive** (`apps/import-gdrive.js`, desktop browsers): Takeout writes the export into Drive; the page's Picker (scope `drive.file`: only the picked zips, no Google security assessment) hands the zips to the same planner as a drop - a Drive file is a `{ size, slice(a, b) }` source read by `Range` on `files/<id>?alt=media`, sealed and uploaded as it streams; nothing leaves the page. Google's scripts load at the click. Tokens last an hour: renewed by GIS in a popup, and when the popup blocker refuses it mid-import, the Takeout screen shows `Continue with Google` and the fetches wait on the click. Needs a Google Cloud project (Drive + Picker APIs, Web OAuth client, API key): `GOOGLE_CLIENT_ID` + `GOOGLE_API_KEY` as worker vars or `past serve` env → `<meta name="google">` in the page; absent, no button. Google One for the export's quota is the user's cost; the Box's ~30 MB/s the floor: about an hour per 100 GB
    - photos land in `/photos/<year>/<name>`; album folders repeat the year folders → `/Albums/<album>/<name>` links to the year entry's object (same name+size, in the batch or on the drive), album-only files take their sidecar's taken year; a name clash in one year → `name (2).jpg`, never a supersede; a size shared with an entry carrying `h` is hashed once and linked, not uploaded
    - sidecars (`x.jpg.json`, `.supplemental-metadata.json`, truncations, `x.jpg(1).json`) give `t`/`ll` and `mtime` to the record; the record stays lean. Everything else Google said is kept verbatim, one file per zip, `/takeout/sidecars/<zip>.jsonl` (`putBundles`, before a shell may delete the zip): line 1 the zip's listing — every file's origin folder and size — then every Google Photos JSON (people, description, device, views, album `metadata.json`). ~1 MB per 2 GB zip, one entry, one object; a later tool mines them into `meta` records, no second Takeout
    - shells: the page plans, the shell executes — `nativePlan` flattens the ticked items (zip, entry offsets, destination, sidecar, twin hashes, superseded id) to `Import.swift` / `Import.kt`, the Backup loop with a zip entry as byte source: inflate → seal → PUT → journal, one checkpoint per item in `plan.json`, three tries then an error. Foreground first, then `BGProcessingTask` / JobScheduler when the app is put away, an OS notification at the end; zips are copied into the app by the native picker (`importPick`, Google Drive included) and read by ranges for the plan (`importRead`). Restores are journaled by the page at once; album links wait in `localStorage` until their photo — or a twin by `h` — is on the drive (`tick` on the registry). Rules never cross: Swift and Kotlin parse a sidecar and nothing else
    - rejected: a server importer (sees the MK and the photos; Takeout links need the Google cookie; no machine runs code), a per-platform planner (three copies of the year/album/clash rules), Background Fetch (opaque cross-origin responses), the web importer streaming inside the shell (WKWebView is suspended the moment the app is put away)
    - speed: the Storage Box takes ~30 MB/s per account (6 parallel streams measured at 29), whatever the client — the browser, the Mac, a server. 100 GB ≈ 1 h; that is the number to tell users. Not built, kept: a **ciphertext staging buffer** — the page PUTs sealed objects into Hetzner Object Storage (FSN1, same site as the Boxes, 4.99 €/month with 1 TB, S3 the code already speaks via `STORE=s3`) at line speed, a Bun mover on a CX22 streams them into the Box over Hetzner's free internal network and deletes them, the worker reads Box-then-bucket meanwhile. Trustless (ciphertext only), the tab closes when the upload ends; only pays off above a 30 MB/s uplink (fibre ≥ 500 Mbit), ~9 €/month of infra, ~200 lines. Rejected variants: R2 (paid ops, egress through the internet), a VM with a 1 TB volume (52 €/month and a storage service to run), a server-side importer holding a temporary recovery code (sees the photos)
  - transfer = `apps/transfer.js`: `Keep a copy` of a followed share
  - members = `hosted/members.js`, injected by the worker after `app.js`: the same contract from outside the repo's page
  - core only iterates the registry, never names an app; the registry contract (`title`, `paint`, `act`, `commands`, `extra`, `find`, `tick`, `flags`, `lightbox`, `warm`…) is listed at the top of `app.js`
  - cost for 9k entries, 8k photos:
    - `j/` journal · 300 B per record · listed every 15 s, records dropped up to the oldest kept snapshot
    - `x/<day>` snapshots · one index per day, 30 kept · time travel
    - `.index` · 300 KB gzipped · one GET cold, painted from Cache API warm
    - `.keys` · 90 B per file · read only when sharing
    - `t/` thumbs · 40 KB per image, 2 % of the originals · gallery 20 s → 1 s, best investment
    - `ph` blur + EXIF · 110 B per entry, inside `.index` · grid paints with zero requests, biggest index item
    - `s/` vectors + `.seek` · 31 MB, models 280-370 MB in OPFS · opt-in, downloaded once per device
    - `ocr/` text · — · built on desktop idle
    - `share/` and follows · 150 B per file per share · one GET per minute per follow
    - trash · one entry copy for 30 d · objects deleted when unreferenced and their store mtime is older than 30 d

- **Files are the truth** · no database
  - index, thumbnails, gallery: disposable caches
  - one source file per piece, no extra deps: Bun/TS, WebCrypto, native views

- **One master key, many envelopes** · plaintext only on the client
  - envelopes: passkeys (PRF), one paper code (128 bits, shown once)
  - lose every passkey and the paper: data dead, on purpose
  - no MK rotation: who has the MK has the file keys, revoking does not un-read. Compromised MK = new drive
  - MK cache: today `localStorage`; target Keychain/Keystore under biometrics, none on the web
  - the provider sees object sizes, counts and write times; names, paths, dates, hashes live in the sealed index and journal

- **One web app, WebView shells** · features live in the E2EE gallery
  - iOS/Android: one-screen WebViews, native `prompt`/`alert`, gesture exclusion
  - macOS (`ios/Mac`, target `Past`, same bundle id so the AASA already names it): the iOS shell's bridges recompiled — `Bridges.swift` (passkeys, WebDAV, PhotoKit), `Files.swift` (`NSOpenPanel` behind `#if os`), `Import.swift` (no BG task: the app keeps running, `beginActivity` against App Nap). Session in `~/Library/Application Support/Past`, no sandbox yet, no File Provider yet. Registering the Mac in the developer account is the one manual step before passkeys sign
  - Mac only, `Takeout.swift`: the archive page's address pasted on the Takeout page (`apps.import`: palette → Import Takeout, or opened by a drop of zips or links; `importLinks`, `drive.hasLinks`) or handed by `past://takeout?url=` is fetched by a WKWebView holding the user's Google session, one navigation at a time, as many zips landed ahead of the import (`Takeout.dir`) as the disk holds with 8 GB to spare — the page (`manage/archive/<id>`, behind AccountChooser if pasted so) first expands into its `takeout/download?…&i=N` anchors, rendered by JS and relative, polled for a minute; the zip is a `WKDownload`; a landed zip moves into `Import.dir` as soon as the plan has fewer items left than workers, `drive-import` has the page plan it with every group ticked and `importStart` appends it to the running plan, so the next zip's files fill the tail of the last; a zip whose items are all over is deleted at once. The page shows the run (`importState`): a percentage (zips over + each importing one's share), files · photos · videos · GB as planned so far (`takeoutNext { stats }`), elapsed and an ETA, Google's session (the SID cookie and its expiry, or "wants you"), `Download all now` (every queued zip, enabled when the disk holds `links × largest zip + 2 GB`), Stop, and the zips behind a summary (`Zip N` · file · waiting, %, downloaded, `importing n/N` from `byZip`, imported, or the page's own error via `takeoutNext { ok, why }`), polled every 2 s while a run is on, from any screen: the page opens itself on the Takeout screen once per load while a run is on and whenever Google wants the user; the shell's only window is Google's, shown while Google wants the user and closed by itself once the bytes flow. `takeout-links.json`, `takeout-run.json` (source, clock, zips over) and the landed zips survive a relaunch; links a run already fetched are not fetched twice on a re-paste; an offer the page never answered is made again after two minutes; the queue starts at the page's first `importState`, after its unlock, so Google's passkey prompt never fights the drive's Touch ID
    - a zip starts only if free space ≥ its size + 2 GB, else the link waits and retries every 5 min; by default the lead stops 8 GB short of a full disk (`reserve`), "Download all now" keeps only the 2 GB. One download at a time; the lead is what matters: Google asks for the password again about hourly whatever its cookie's expiry says, so the more zips a sign-in buys, the fewer sign-ins. While the lead waits on the disk, the archive page is visited every ten minutes: Google closes an idle session ("no activity")
    - `Import.run` takes the plan six items at a time (`workers`), each inflated straight into a streaming sealer (`DriveCrypto.Sealer`, one temp on disk), temps under the free disk minus 2 GB (`Budget`, a bigger item runs alone), `/o/` caps signed 32 at a time (`POST /sign`, `Caps`, a batch dropped after 4 of its 5 minutes); a worker out of items waits while others are on theirs, since `start` appends. Measured: the uplink does 64 MB/s, the worker path and the Storage Box direct both ~30 MB/s, the app 22-29 MB/s sustained; one item at a time did 2-3 MB/s
    - the page never locks on the hour: `drive.api` re-mints the 1 h token from the device code it holds since the launch's Face ID (`remint`, the File Provider's move), so a running import only stops for a revoked code
    - no ranged fetch: the download endpoint `vary`s on `Sec-Fetch-*` and is `cross-origin-resource-policy: same-site`, so a `fetch` (with or without `Range`) fails and only a navigation gets the bytes. Streaming the zip in by ranges, the way the web importer reads a local file with `Blob.slice`, is therefore impossible — the part is downloaded whole
    - Google caps how many times one archive may be downloaded: past that the link redirects to the page with `quotaExceeded=true`. That link is dropped, never retried — retrying spends the rest of the quota. A fresh export resets it
  - native file pickers return when they speak DRV1
  - CLI (`www/cli/past.ts`, npm `pastapp`, `bunx pastapp`): `drive.js` under Bun, nothing new on the server. `login <origin> <code>` with a code from the palette's **Add a computer** (`makeRecovery("cli-<name>", credId)`: its own envelope, tied to the passkey that minted it, revoked from Devices), kept in `~/.config/past/session.json` 0600 — full access, like an ssh key; tokens re-minted from it on 401. `ls`, `get`, `export <dir>` (every file decrypted into a folder, 4 wide, resumable by size: Leaving without a browser), `mount`, `logout`, `serve` (the self-host authorizer + the page, ex `server/index.ts`: `STORE=fs|s3|webdav`, `DRIVE_ROOT`, `PORT`). Every open loads `.index` + the journal delta and compacts on the page's rule. Next: the Bun binary for the Download button
  - **`past mount [dir]`** · a WebDAV server on the loopback (`PORT`, 8091), the OS's own client is the explorer: macOS `mount_webdav` at `dir` (default `$TMPDIR/Past`, made and removed with the mount: `/Volumes` wants root; Finder reaches the volume through its server entry anyway), Windows `net use`, gvfs `dav://`. The URL's host is `Past.localhost` (macOS resolves `*.localhost`), which is what Finder's sidebar shows; `Past` alone needs a `/etc/hosts` line, taken when it resolves. Class 2 (LOCK in memory, or Finder mounts read-only); reads stream and honour Range through `decryptRange`; a PUT is sealed to a temp file then goes up as the page's parts, one `put` record with `k`; MOVE → `mv`, DELETE → `rm`, COPY → `linkRec`. Finder's `._*`/`.DS_Store` and a folder made empty live in the process, never in the journal. **Freshness on demand**: a listing older than 2 s replays the journal delta first (one `/ls`), so a phone's write shows at the next Finder click and an idle mount costs nothing; own records are skipped on replay (`mine`). Rejected: FUSE (a kernel extension per OS), a background poll (a DO request every 2 s for a volume nobody is looking at)
  - **Sync cadence** · the page lists the journal every 15 s while visible (`setInterval`, `syncTick`), at unlock, on foreground and on the shell's `drive-journal`; on past.app each tick is one DO request, ~5.8k a day per device in front

- **Journal is truth, index is a cache**
  - an entry names its bytes: object `o/<e.o>`, thumb `t/<e.o>`; several entries may name one object (album link, copy, twin found by `h` = sha-256 of the plaintext) — `linkRec` makes one, `maintain` reaps objects nothing names. `o` is a random name; `design/tools/migrate-o.ts` gave every pre-`o` entry `o = id`
  - metadata: append-only encrypted journal `j/<ts>-<rand>`, records `put` | `rm` | `meta`
  - `meta` is a batched per-id merge; likes/tags ride it later
  - `.index` is a compaction; lose it, replay. A transient boot error throws, never compacts a partial view
  - boot paints the MK-namespaced local cache, then loads store `.index` + journal delta; the local cache never seeds compaction
  - rejected: index-as-truth (write conflicts), plaintext-name cache

- **Trash** · `rm` or `put` over a live path moves the entry to `trash[id]`, object stays
  - restore = `put` with the same id
  - painted read-only under `/Trash/<path>`
  - entries age out after `RETENTION` (30 d) at compaction
  - **Empty Trash** / **Delete permanently** = `{ op: "purge", ids }` (`drive.purge`): the entries leave `trash`, then `o/`+`t/` nothing else names go at once — an album link or an `h` twin keeps its object. A history Restore of a purged file names an object that is gone

- **Retention, one number** · first compaction of the day writes `x/<day>`
  - snapshots older than `RETENTION` go, never the newest
  - journal records up to the oldest kept snapshot go, 2000 per pass
  - unreferenced `o/`/`t/` with store mtime older than `RETENTION` go: bytes die here or in a purge, nowhere else
  - mtime guard spares an upload this device has not replayed
  - idempotent: racing devices repeat 404-safe deletes
  - seek keeps a dead vector for a gc'd photo; hits filtered by the live index

- **Time travel** · `stateAt(t)` = newest `x/<day>` ≤ t + journal up to t
  - boot compacts at least daily so the window exists on a quiet drive

- **Activity + revert** · the journal is the log
  - "before" = `stateAt(t − 1)` painted read-only as `state.past`
  - per-file Restore = `put` of the old fields, EXIF included
  - "Revert everything" = `revertRecords(now, past)`: `rm` what appeared, `put` what is missing or moved
  - a revert is an event, undoable the same way

- **Phone media, unattended**
  - app visible: every `AUTO_MS` (6 h) backs up new photos, silent
  - monthly per device: frees local media older than `LOCAL_RETENTION` (30 d) after a `GET` re-verified it
  - iOS/Android confirm each deletion batch with a system dialog, so one batch a month

- **`.keys` sidecar** · compaction moves `k`/`tk` out of `.index`
  - 90 incompressible bytes per file would triple a big index on the boot path
  - keys never change, so the union across devices is the merge

- **One store, three drivers** · `STORE=s3|fs|webdav`, no dual-mount
  - switching store = copy the objects
  - `s3`: presign, client↔bucket, `S3_*`
  - `fs`: authorizer pumps `/o/` with 5 min caps, `DRIVE_ROOT` required
  - `webdav`: shell talks WebDAV after `GET /store`; bun `/o/` for bare web and `.auth`; `WEBDAV_URL` `WEBDAV_USER` `WEBDAV_PASS`

- **DRV1** · `"DRV1" | nonce | fileKey under wrap | AES-GCM 64 KiB chunks`
  - chunk = unit of encryption and of partial read (Range GET), not of storage
  - one file = one object; one PUT where the transport allows it (S3 presign, direct WebDAV), else **parts through the pump**: Cloudflare caps a request body at 100 MB, so a client PUTs `?part=n&of=N&size=S&psize=P` (64 MiB) under the same cap, `createObjects` stores them at `<dir>/.p/<name>/<n>` — a dot segment, invisible to `/ls` and `maintain` — and writes `{"parts","psize","size"}` at the key; GET reassembles, Range spans parts, DELETE takes the parts along. A manifest is told from an object by its first byte (`{`) and size, so the data plane peeks one chunk on every GET. Clients: `drive.xfer`, `DriveStore.upload`, `DriveDocumentsProvider.upload`
  - bodies are never rewritten

- **Sharing** · a link is a sealed manifest plus an id list, `https://…/s/<sid>#<key>`
  - every `put` carries `k`/`tk`; compaction folds them into `.keys`, so a share is a journal read
  - owner writes `share/<sid>` = `{ name, files: { id → path, size, mtime, ph, k, tk } }` sealed under the link key (`wrap` parameter)
  - authorizer stores `.auth/share/<sid>.json = { ids, exp?, uses?, seen?, at }`, signs GET on those ids for `Authorization: Share <sid>`; it learns opaque ids and reader IPs, nothing else
  - `share` / `unshare` journal records are the owner's truth; `shares` rides in `.index`
  - `src = { prefix } | { ids }` resolved by `shareIds`, where albums plug in
  - owner's tab republishes shares whose id set moved: a folder link follows the folder
  - password: sealing key = PBKDF2(password, salt = fragment key, 200k); a follow stores the derived key
  - `uses` = devices (hashed ip+ua) allowed to open the manifest, `410` past that; `seen` sits in the ACL file, not kv, and a re-POST keeps it — the cap is the host's, a password cannot count; wifi → cellular is a new device
  - access trace: `sh:<sid>` in kv, visits/reads/last/hashed ip+ua (cap 64), served on `GET /share?id=`; lost with the DO
  - revocation closes the ACL, does not rotate copied keys; same doctrine as passkeys
  - rejected: re-wrapping headers under a share key (no partial write on WebDAV/S3), public bucket prefix, decrypting proxy
  - per-recipient accounts = "collaboration": same manifest, key sealed to a recipient public key

- **Following** · mounts someone else's link into my drive
  - `{ op: "follow", sid, key, host, name }` in my journal
  - painted read-only under `/Shared/<name>`, clash → `<name> (2)`
  - only owned entries reach the journal, the index cache and the shells
  - host authorizer answers CORS `*` for share-scoped requests and `/o/` only
  - **Keep a copy** (palette, inside `/Shared/<name>`): ciphertext copied as is, the 64-byte head re-wrapped under my MK (`rewrap`), `k`/`tk`/`ph`/EXIF carried over, new ids, landed at `/<name>/…`; a path already there with the same size is skipped
  - a move between two accounts = keep a copy, then the owner deletes: pull only, the owner never sees my MK, bytes cross twice (host → me → my store), plaintext never

- **Seek** · vectors are a cache, the model runs where the plaintext is, `www/apps/seek.js`
  - SigLIP2-384, ONNX, WebGPU/wasm at **f32**, in a client Worker, fed by decrypted 384px thumbs; zero original downloads. transformers.js's q4f16/fp16 WebGPU vision answers vectors at cos ≈ 0.6 to the model, int8 wasm 0.84 — a space the faithful text tower never shared; measured 2026-09, `vis: "f32"` tags the fixed vectors
  - 5 int8 vectors per photo (global + 4 quadrant crops), ~3.9 KB, ~31 MB for 8k photos
  - queries ensembled: raw + "a photo of {q}" + "une photo avec {q}", one batched forward, max-fused
  - bench, 6 queries, 8k photos: mean best-rank 157 → 11.8
  - warm query ≈ 90 ms (28 ms text embed fp16, 62 ms scan), ~215 ms keystroke → tiles
  - queued keystrokes skipped before embedding; an in-flight forward finishes, its scan is skipped
  - photo→photo similarity: int8 dot on global views, no model load
  - vectors in the drive: append-only chunks `s/<ts>-<rand>` compacted to `/.seek`, journal doctrine
  - `model+quant+vis+vpp` guards make a format change a clean re-embed, never a merge; an older client skips, never deletes, chunks it cannot read
  - opt-in propagates account-wide (the page publishes it to the shell); phone pages never embed, never take the GPU text path
  - **two writers, one index**: a desktop page (seek.js) or a shell (`ios/Drive/Index.swift`, iOS and Mac) — the SigLIP2 vision tower on Core ML (`ios/Drive/SeekVision.mlpackage`, `design/tools/seek-vision-coreml.py`, cos 0.9999 to stock; 0.98 on the simulator's CPU, 0.998 on a Mac, to the page's f32 vectors on the same thumbs), five views, same int8 rows and chunk bytes. iOS: a BGProcessingTask on the charger; Mac: NSBackgroundActivityScheduler, a minute after launch then half-hourly while idle; both from the palette too ("Index N photos now", `indexNow`/`indexState` bridge). OCR there is Apple Vision (fr+en, accurate) into the same `ocr/` chunks; chunk keys never collide

- **Split text tower** · `design/tools/seek-export.py`, `seek-models` R2 bucket
  - 256k-vocab Gemma embedding matrix is a lookup table: 196 MB int8 in OPFS, ~64 row reads per query
  - only the 12 encoder layers enter ORT: fp16 on WebGPU (SDPA re-export, 172 MB) or int8 on wasm (86 MB)
  - stock 283 MB tower peaked ~850 MB RAM and jetsam-killed WKWebView
  - model files versioned by filename (`-b3`, `-fp16`): OPFS treats any non-empty entry as final

- **OCR sidecar + RRF fusion** · text in model-independent chunks `ocr/<ts>-<rand>` compacted to `/.seek-ocr`
  - a model swap re-embeds vectors, never re-reads text
  - initial import: Apple Vision on the local full-res copy, `design/tools/seek_ocr_vision.py`, 7.9k photos in 111 s on M4
  - tools never see the MK; a web session packs the JSONL into chunks
  - incremental: Tesseract fra+eng in its own worker, on 2x thumbs, desktop idle, visible tab only
  - fusion: exact token/phrase hits + vector rank by RRF (K=60)
  - tokens matching >20 % of texts (min 8) dropped, so "coucher **de** soleil" stays visual
  - rejected: server-side embedding, sign-binarized vectors (top-5 → rank 60-90), PRF (tail exploded, "rib" 33 → 4362), fp16 index vectors, a vector DB, Cache API for models (WKWebView rejects 300 MB bodies)

- **Billing** · Stripe web checkout, card + Link only
  - one headline, one number: **1 TB for $4/mo, billed $48 a year**; monthly $5/mo for the hesitant, Stripe's Checkout upsell shows the annual one more time; `+$4/mo per TB` beyond, measured, never in the headline. Same numbers in €: the site shows dollars, euros to a clock set in the euro zone (`[data-price]`, `site.js`); Stripe gets one price per currency
  - annual is the operator's plan: one Stripe fee a year (~1 € vs ~3.7 €), the box paid twelve months ahead, one card failure a year instead of twelve. Rejected: `annual = 10 months` (a calculation nobody does), Stripe's embedded pricing table (its JS on the landing page)
  - a customer filling the terabyte costs 3.84 €/mois against ~3.05 net after Stripe and charges: a loss carried by the many at 2 %, like every storage plan
  - 30-day trial, card required, no free tier; the pricing table is ours (two buttons, `$4/mo` and `$5/mo`, a badge under each naming the period, no toggle state), each a Payment Link; wording `1 TB, $4/mo` everywhere; the link's redirect is `past.app/welcome?session_id={CHECKOUT_SESSION_ID}`, where the handle is chosen and the account made — no email to send
  - overage is one metered line, `$4 / TB-month`, added to the subscription at `welcome` (`storage-tb-<interval>` by lookup key: a subscription's items share one interval, so one metered price per interval); a monthly cron sums the household's bytes and posts `ceil(TB) − 1` to meter `storage_tb_months`, idempotent by `<customer>-<month>`. Rejected: `custom_fields` for the handle (Stripe checks length only; the form would still be needed after paying)
  - micro-entreprise first, SASU when revenue asks
  - new legal entity = new Stripe account: cards and Link migrate, Google Pay does not, Apple Pay by hand, SEPA needs a new mandate; so those stay off until the SASU

- **Hosted is a layer** · `www/hosted/`, deletable as a directory; `server/`, `cli/` and the page never name it
  - `account.ts` DO per account, `worker.ts` router + data plane, `fleet.ts` + `fleet.html` the operator surface at `fleet.<apex>`
  - core seams: `createAuthz` returns `{ fetch, session }` (a layer gates its own routes), takes `user` (WebAuthn handle per account on a shared rpId), exports `wellKnown` (the apex serves AASA/assetlinks); the app honours `<base href>` (`BASE` in `drive.js`)
  - `self-host carries no hosting` in `authorizer.test.ts`: the Bun bundle never reaches `hosted/`

- **Account = `past.app/<handle>`** · DO `idFromName(handle)`, one Storage Box sub-account, `name` = `home` = handle
  - path like github.com/<user>, not subdomain: one rpId, one AASA, seek models downloaded once per device; accounts share an origin, so every per-account browser key carries the base (`driveSession@/vbrajon`, `driveCredId@…`, `forget` scoped) and `user.id` = handle keeps passkeys apart on one Keychain
  - the worker strips `/<handle>`, serves pages (`<base href="/<handle>/">`), app files and `/o/` itself, forwards the API with `x-handle`, and remembers the handle in a cookie (`Domain=past.app`): `drive.past.app/` → this device's drive; `past.app/` is always the marketing site at the root (`/site.css`, `/img/*`, `/variants/*` map onto `www/marketing`)
  - aliases: `drive.past.app/<h>` → 308 `past.app/<h>`, `photos.past.app/<h>` → 308 `past.app/<h>/photos`; redirects, never content — two hosts would be two rpIds. Both are Workers custom domains, so wrangler owns their DNS
  - `copy.past.app` is another product (the Clipboard, Pages project `pastx`): a scriptless `copy.past.app/*` route keeps this worker out, its `/api/*`, `/Past*`, `/models/*` routes are mirrored there; on the apex those three prefixes still belong to it, so `api`, `models` are reserved handles
  - handles are lowercase labels not in `RESERVED` (worker paths, core routes, app files, alias hosts, marketing dirs, the Clipboard's prefixes)
  - rpId moved from `drive.past.app` to `past.app`: passkeys enrolled before are dead, recover with the paper code and enrol again — once, for the owner, before any other account existed
  - `placement = { url, user, pass }` in DO storage, written by `place`; nothing else places a drive — no env fallback, the owner and the demo are accounts like the others
  - `kind: fs`: clients go through `/o/` caps; the worker pumps ciphertext. The box never sees a client
  - 100 sub-accounts per box, 10 connections each: the sub-account is the connection pool, the reason to keep one per account. The box root holds homes only, so an account's `list("")` is its own drive
  - revoke a device = `DELETE /cred` on its passkey, which takes its `code:device-<id>` along (`for`)
  - a token is bound to its credential **and** its revision: `session()` answers `401 revoked` the moment either is gone. On that signal only, the app forgets `localStorage`, the `drv-*` caches and the shell's Keychain code (`forget`, `sessionForget`)
  - your own credential cannot be deleted (409); rotate it with `POST /recovery` on the same slot. One concurrent rotation wins (`rev` compared under `withCreds`), and the winner gets a token for the new revision

- **DO = micro authorizer, worker = data plane** · the DO signs, the worker moves bytes
  - Workers Free caps Durable Objects at 100 k requests and 100 k rows written per day; a DO on every thumb, object and page hit it in an afternoon (`1101` until midnight UTC)
  - `route(handle)` → `{ placement, capKey }`, cached per isolate: one DO call per handle per isolate, then `/o/`, pages and app files never touch the DO. What remains per DO request: `/challenge`, `/login`, `/sign` (one batch per screenful), `/ls`, `/share`
  - `capKey = HMAC(capSecret, store.label)`: the worker never holds the secret that signs sessions, and a cap minted after a re-place fails a stale key — the worker re-resolves, at most once per 10 s per handle, so forged caps cannot pump the DO
  - rejected: `frozen` asked of the DO on every write (an 8k-photo import = 24k DO requests), placement sealed inside every cap URL (150 KB per sign batch, creds in logs)
  - Workers Free also caps the worker at 100 k requests a day — ~150 active accounts at the 15 s journal poll — and the cap is an outage (`1027`), not a bill: Workers Paid ($5, then $0.30/M) before ~50 payers. Bytes could later move to a Bun pump on a VPS next to the boxes, same caps and `capKey`, the worker kept as fallback — past ~5k accounts or when the 100 MB body cap hurts, not before

- **Hetzner is the registry, `fleet.past.app` the console** · no fleet DO, no tables, no jobs, no CLI
  - one door: **Cloudflare Access** (team `pastapp`, OTP on the owner's email). The worker verifies the edge's JWT itself — issuer certs, `ACCESS_AUD`, `exp` — so a misconfigured or removed Access policy fails closed, not open. Writes also require `Sec-Fetch-Site: same-origin`: the Access cookie would ride a cross-site form
  - the view: boxes (used, subs, snapshots, delete protection, status) and sub-accounts from the Hetzner API (`HETZNER_TOKEN`, the project holds the boxes and nothing else); bytes per account from its own DO (`usage()`, one walk of its own sub-account, cached a day, `Measure now` refreshes). A sub-account whose name ≠ home is flagged, not an account
  - **create**: the box with the most free bytes that still has sub-accounts (or the one picked), sub-account `name` = `home` = handle, password born in the worker and handed to the DO with a **claim**; the claim link is shown once. A refused placement drops the sub-account again. The new host resolves 1-3 min later: `unmeasured` until then
  - **reset**: new password, the DO follows, WebDAV creds shown once — the only way to ever hold an account's creds (the demo, for `demo-push.ts`)
  - **remove**: the drive answers 404 first, then the sub-account goes; the home stays on the box for the main account to drop — bytes never go on one click
  - claim: `/?claim=<token>` sets an HttpOnly cookie; `/challenge?type=create` and `POST /register` require it until the first passkey lands. Layer-only: the client is unchanged, the core's `already set up` takes over after. Unused 7 days it answers `410 claim expired`; the console shows `unclaimed · N d left` / `claim expired` and mints a new link (`POST /api/accounts/<h>/claim`), refused once a passkey owns the account
  - blast radius of a compromised worker or Access login: the Hetzner token is project-wide — every sub-account, and in two calls (drop protection, delete) the box with its snapshots; never the bytes' keys. The off-site HDD is the backup that survives it. Rejected: a bearer + CLI (two doors, the operator's laptop as a second secret store); a read-only token now and a read-write one at signup (the same change twice)
  - **grow, don't move**: Hetzner upgrades a box in place (BX21 → BX31 → BX41, `change_type`, data kept, no downtime, no way back), so a box fills to ~90 % and takes the next size; a new box opens only when the last one is a BX41. Cost per TB is the fill rate more than the size (BX21 at 80 % = 2.7 €/TB-mo, BX41 full = 2.0, BX11 = 3.2): the target is 80 % over a box's life, 10-30 payers per box at 0.5-0.7 TB each — the 100 sub-accounts are never the ceiling, the terabytes are. `create` still picks the box with the most free bytes; it only matters once a second box exists, and the right rule (fullest box with headroom vs. emptiest) waits for the first upgrades and the measured bytes per account
  - **towards zero hands**, in this order, none built yet: a daily `grow` cron — `change_type` at 90 %, a new box (snapshots, delete protection) when the last one is a BX41 at 90 % — and a placement that skips BX41s past ~60 % so residents can grow; then, with the VPS pump, moves become one `rclone` between two boxes. Until then move = a human, when a BX41 overflows: create on the new box, copy with the main accounts, re-place. The old `copy → verify → cut` machine, its alarms and jobs, stays removed: the design already tolerates a re-place (stale caps fail, the worker re-resolves), so it can come back as a streaming copy + write freeze if ever needed
  - box snapshots + delete protection on; off-site copy = home HDD, rsync monthly, unplugged in between
  - **signup** `signup.ts`: `/welcome` reads the Checkout session (`complete`, subscription `trialing|active`), shows the handle form, runs `create`, tags `subscription.metadata.handle`, adds the metered line, and answers `303` into the claim link — the user is on the device, nothing to copy. Stripe is the registry: a reload finds the handle again and reclaims while unclaimed, or points at the door once a passkey owns it. Webhook `/stripe` (`customer.subscription.deleted`, HMAC-verified, 5 min skew) marks the household `ended`: every drive answers reads, sign-in and GET caps, refuses writes with `402` (`GRACE_MS` = 14 days, shown in Members); the daily cron `reap` lists Stripe's canceled subscriptions and dissolves those ended 14 days ago — members first, then the payer. Refunds: none after the trial, except if we end or change the service (`terms.html`). Secrets `STRIPE_KEY`, `STRIPE_WEBHOOK_SECRET`; live-mode prices, links, meter and portal configuration have to be recreated when the key goes live

- **Household = the payer and up to nine more** · each their own account, one subscription pays
  - the payer's DO holds `plan { sub, customer }`, `members`, `invites`; a member's DO holds `payer`. No fleet DO, no table
  - an invitation is a 7-day, single-use link `past.app/join/<payer>?invite=<token>`: the invitee picks the handle (it is theirs, and the payer would guess a taken one), the same form and `create` as `welcome`; the account remembers its payer, the payer's account the handle behind the link — reopening a taken link reclaims that account. Inviting for a child = open your own link, pick, forward the claim link
  - owner routes the worker answers (`/<h>/members`, `/<h>/invite`, `/<h>/members/<m>`, `/<h>/billing`), gated by the account's DO (`owner(authorization)` = a live session); a member is told who pays and nothing else. Remove = `removeAccount` + off the list; Billing = a Stripe portal session (card, cancel, invoices)
  - the UI is `members.js`, a module of the hosted layer: the worker injects `<script src="members.js">` after `app.js` (HTMLRewriter) and serves it from its bundle (a wrangler Text rule); it registers through `register(name, app)` exported by `app.js` — the core's one seam, which names no layer. `www/` still never says hosted

- **Onboarding = one link** · the claim link is the whole procedure, on the phone first
  - browser: `Unlock` → Face ID → passkey → drive; the recovery code is shown right then, once (`makeRecovery("paper")`), later rotated from the palette
  - the same link opens the app when it is installed: AASA `applinks` (everything but the site, `/s/*`, the demo, asset dirs and files) + `applinks:past.app`; Android `autoVerify` intent-filter on `past.app/*` — no exclusions in a manifest, so the shell hands a share page, the site or the demo back to the browser (`NOT_A_DRIVE`). The shell remembers `past.app/<handle>` (`UserDefaults.driveURL`, `SharedPreferences.url`) and loads the link as given so the claim cookie lands; without a link it opens `drive.past.app/` — the cookie's drive, else the public demo
  - the app uses the passkey Safari/Chrome created: same rpId `past.app`, same keychain. Other devices in the same ecosystem: passkey synced, no code. Across ecosystems: recovery code once, then `Add a passkey on this device?`

- **Ideas = the repo's issues, votes = the worker's** · `past.app/ideas` (`wish.ts`, `wish.html`), no account, no product on top
  - a visitor leaves one line and an email; the worker opens the issue as a GitHub App installed on this repo alone (Issues read & write, one-hour tokens minted from the App key, `GITHUB_APP_*`), label `idea` or `bug`. Triage is GitHub's: milestone = `planned` on the board, closed = `shipped`, PRs and `closes #n` as usual
  - votes live in the `Wish` DO (SQLite, one row per `(issue, email)`), painted most-wanted first, and mirrored as the issue's first line `**Votes: n**` so they show on GitHub. Emails never reach GitHub and none is sent; a `wish` cookie (HttpOnly, `Path=/ideas`) remembers the email so the next vote is one click
  - Turnstile fronts every write; its hostname check is the CSRF guard, so no `Sec-Fetch-Site` here (old Safari would be refused). The board works while the repo is private (the App reads it); the issue links do not, until it is public
  - rejected: GitHub Discussions (upvotes, but a GitHub account to post or vote), a fine-grained PAT (expires, acts as the owner), Fider/Quackback (a service and a database to run), UserJot/Canny (billed per voter, third-party script on the page)

## Notes

- Bun `S3Client` strips trailing-slash keys; empty-dir markers must be a real key inside the prefix.
- `Bun.write(dest, Response)` stalls on some PUT bodies — pump with `writer()`.
- `Bun.file().writer()` never truncates: overwrite = truncate first, or a shorter `.index` keeps its old tail and fails its GCM tag.
- OPFS sync access handles are exclusive per file across the origin: acquire with retries, hold transiently — a handle held for the session blanks every other tab.
- WebView `crypto.subtle` needs a secure context: `http://localhost` via `adb reverse`, never `10.0.2.2`. Reverse every port the page hits (authorizer **and** signed-URL host).
- `isUVPAA` lies in WebViews. Native ceremony via the bridge.
- A recovery code exists only if `/recover` returns 200. The unlabeled `recovery` slot is a singleton; named `code:<label>` slots coexist.
- WebViews have no background: the shells' refresh tasks trigger `syncTick`.

File Provider / DocumentsProvider list and open DRV1 after unlock (`publishDisk`); writes journal a new object. Crypto in the extension is the DRV1 subset of `drive.js`. A publish from another origin (the demo, a second account) drops and re-adds the domain: a fresh paged enumeration, never a diff of one drive against another. `publishDisk` carries the journal `version`: an enumeration (Files opened, pulled to refresh) first replays the journal past it itself (`DriveStore.pull`, `apply` = drive.js's for entries, one `/ls` per 2 s at most), so a Mac's write reaches Files with the app closed; the app's next publish overwrites the session and the extension re-replays from the page's version, records being idempotent.
