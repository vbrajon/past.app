# Reconnect

A device opens a drive that already has a library: a new browser, a cleared cache, a second phone. Today, measured. Then the ideal. Then what to measure to get there. Every "today" line cites the file or the run.

Runs: `past.app/vbrajon`, Brave 2026-09 headless on an M4 Pro, recovery code, passkey declined. 30,706 entries, 29,748 media, 26,344 gallery items (Live Photo clips folded), 13,134 thumbs on the store. Run 1 is the code before the gap fixes below; run 2 the same device after them, deployed `99af62e5`.

## Today

### Open

1. Lock screen paints in 0.3 s (`app.js:284-297`). Same screen for a device with a passkey and one without (`onboarding.md`).
2. Code → drive: 2.8 s, `boot:index-paint` (`app.js:538`). Before it: `/recover` 0.25 s, `/members`, 3 `/sign`, 3 `/ls` (0.6 s each, 346 KB), 16 `/o/` reads, 5 MB (index, journal). Files root paints; the pill says "Loading…".
3. A returning device paints from the sealed index cache before the network (`app.js:525-539`, `boot:cache-paint`). Not measured here.

### Catch-up

4. Warm pass at unlock (`app.js:981-1001`): one `/ls /t`, signatures per 512, 4 GETs in flight (`app.js:1027`). Measured 14 thumbs/s, 27 KB each: 5,874 in 6 min 47, 156 MB. 12,355 to pull → ~15 min, ~330 MB.
5. Mint starts at t+27 s, beside the warm pass: the 60 s interval and `paintPhotos` call it blind (`photos.js:233,464`), though core meant it after (`app.js:996`). Two originals in flight (`photos.js:416`). Both passes share the line.
6. Mint reads whole originals: 565 `/o/` reads, 968 MB in 6 min 47. Made and failed are not counted by the run: the pill resets each pass, the row said 263 failed at 4 min 36; PUTs were not observed. `embedded()` returns null without `p.k` (`app.js:890`); compaction strips `k` from every entry (`drive.js:1051-1056`), so 0 of 29,748 has it. `plainRange` reads the key from the 64-byte head anyway (`drive.js:1246,1340-1350`): the gate is wrong, not the data.
7. HEIC on Chromium: the whole 3 MB original into `createImageBitmap` → "The source image could not be decoded." Checked in the page: `heifThumb` finds a 320×240 `hvc1.3.e.L60.B0` item of 5–18 KB in each of the 4 tried, and `VideoDecoder.isConfigSupported` says yes. Run 2 proved the path: 861 HEIC made and on the store in 6 min. 3,133 HEIC in the backlog, 6 GB: in run 1 every one tried failed, and every one is retried at every reload, `_noThumb` is RAM (`photos.js:440,447`).
8. Mint order is newest first: the 2026 iPhone HEIC go first, so the first hour is failures.
9. Backlog: 16,275 without a thumb, 185 GB of originals. 15,603 have neither `ph` nor `tk`. Of the 14,320 still bare at the end of run 2: 11,863 carry the sidecar time `t` and 7,002 a place `ll` — Takeout imports; 2,457 carry only the record's basics. None carries `by`, which at the time only the app's uploader wrote (and it mints at upload): none came from it. [INFERENCE] Which importer left them bare, the records cannot say: the web path passes no `thumb` (`import.js:170`), and the CLI's `mintThumb` is caught to null when sips or ffmpeg fails (`import-zip.js:250`); 14,755 thumbed entries are equally without `by`, so the CLI did mint for a large part of the library. 7,470 JPG 8 GB, 3,133 HEIC 6 GB, 5,469 clips 170 GB (range reads, `app.js:1088`), 132 PNG.
10. Ghosts: ~48 entries of 2011, 2012 and 2015 whose object is gone (15 of 15 sampled there, 0 of 65 elsewhere). 404 at every mint, "cannot be made here" for ever, no way out.
11. Device storage after 5 min: 620 MB. `navigator.storage.persist()` asked (`app.js:984`).

### What the user sees

12. Pill: "making thumbnails 25/12816" (`photos.js:884`). Raw counter, resets to 0 at each pass (`photos.js:426`), will run for hours. In Settings it sits on the row beneath (screenshot: the Photo search line under it).
13. Settings › Photos › Thumbnails (`photos.js:844`): one 400-character sentence: "2,769 of 26,344 on this device · 96.8 MB · 9,597 to download · 12,795 not made yet, making · 263 cannot be made here: IMG_0163(1).HEIC (The source image could not be decoded.), …". File names and decoder strings inline. The act says "Fetch now" while the fetch runs.
14. The count behind it lists `/t` afresh every 10 s while busy (`photos.js:806,848`): 33 `/ls` in the run, 1 s each.
15. Gallery: a tile with no thumb and no blur is blank. The viewport mints on demand (`app.js:1055-1062`): one original per tile, 2–3 MB, HEIC blank on Chromium.
16. Search: "Off" until enabled; indexing waits for the warm pass, then the mint (`photos.js:919`). Right order, no word about it.

### Returning device (run A: the run-2 profile opened again, 7 min later)

17. Cache paint **131 ms** after the unlock click, `/recover` (50 ms) included: the sealed index decrypts, gunzips and parses 30k entries in ~80 ms.
18. Journal converged **3.9 s** later: 2 `/ls` (0.55 s), 6 records, then `/o/.index` again — **4.9 MB, 1.2 s** — because a compaction ran since (the mint's meta patches pushed the delta past 50); then 49 records, 477 KB, in batches, 3.1 s. The cache painted, so nothing waited on it; the bytes were spent all the same.
19. Fetch found 51 cold thumbs (another device minted since): 2.5 MB, 4 s.

### Search (run B: Photo search enabled on that device)

20. The store already held an index from the iPhone: 1,069 `/s/` chunks 77 MB, 204 `/f/` 4 MB, 314 `/ocr/` 1 MB. Enabling did not load it: `kickSeek` waits for the mint (`photos.js:919`), hours away. The row said "22,774 to index" beside the vectors nobody read.
21. A query loaded it: `/o/.seek` snapshot **29.5 MB in 5 s** (11,888 ids, current header), delta chunks 3.7 MB in 10 s, `.seek-ocr` 0.6 MB. Coverage: 12,882 left of 22,774 — 9,892 gallery images adopted, the phone had indexed 43 %. Then the text tower, **~280 MB, ~100 s** (the worker's fetch: not in the page's resource timing). "sunset" answered 56 hits at ~110 s. Renderer heap peaked 706 MB during the load.
21b. Of the 1,069 chunks, read by hand: **651 (42.5 MB, Aug 27 – Sep 5) are older generations** — `siglip2-…-224` model, then 384 without `vis` — and `unpackIndex` refuses them (`seek.js:125`), rightly. 418 (35 MB) are current and folded in the snapshot. Nothing reads the dead ones after a snapshot exists (1 chunk newer than it, 0.1 MB), so they cost storage, not time: 42.5 MB maintenance could retire.
22. Settings › Search model kept saying "Not downloaded" after the download: the row is filled once, at paint.
23. Making the index on the web waits for the mint, so it was not measured here; the iPhone makes it natively on the charger. Device storage after both runs: 1,629 MB — thumbs ~340 MB, model ~280 MB, index ~35 MB; the rest is not accounted for.

## Ideal

Principle: the drive opens in one screen; the device catches up behind it, in the order the eye needs, one worker on the line at a time. One sentence says what runs and when it ends. A thumbnail is made once, where the bytes already are. Numbers on request, names on a page, never in a sentence.

### Open

- **Lock** · As `onboarding.md`: passkey, or "No passkey on this device yet" and the code field.
- **Paint** · ≤ 3 s cold, ≤ 1 s from the cache. Files or Photos, whichever the address names. No "Loading…" once the index is in.

### Catch-up, in order

- **Viewport** · The tiles on screen first, always. Already so (`app.js:1022`).
- **Fetch** · Thumbs the store has, newest first. 8 in flight on a desktop, 4 on a phone; 429/503 halves it. Target 12k in 5 min.
- **Make** · Only once the fetch is through: `backfillThumbs` gated on `thumbsWarm()`, the interval and the grid no longer start it blind. Cheapest first: HEIC from its own preview (12 KB), clips from one sample (≤ 1 MB), then JPEG and PNG whole. Newest first within each. Desktop: 2 at a time. Phone: on the charger and Wi‑Fi, or "Make now".
- **Index, load** · Right after the fetch, before the make: the vectors another device made (33 MB here) answer a search at once. Today they wait for the mint (`photos.js:919`): hours.
- **Index, make** · After the fetch, beside the make on a desktop — it reads the device cache, not the line; on a phone, natively, on the charger. Then the text tower, on the first query or "Download".

### One pill

- **Text** · Stage and time left: "Fetching thumbnails · 12 min", "Making thumbnails · 2 h", "Indexing · 40 min". Time from the last 30 s of rate. No `x/y`.
- **Rhythm** · A stage change repaints; a number never interrupts. Dismiss hides until the stage changes. As today.
- **Place** · Never over content: the view reserves its height while it shows.

### Settings › Photos › Thumbnails

- **Meta** · One line, state first. "All here · 26,344 · 700 MB" · "Fetching · 9,597 left · 12 min · 300 MB" · "Making · 12,795 left · 2 h · 14 GB to read on this device" · "Paused · 12,795 to make".
- **Act** · Pause / Resume. "Make now" only where the mint waits for the charger.
- **Trouble** · A second line only when non-zero: "263 cannot be made here · 48 originals missing", each a link.
- **Page, cannot be made here** · Grouped by cause, one sentence and one act each. HEIC without a decoder: "Open the drive once in Safari or the iPhone app; it makes them." Corrupt: the names, Download. Originals missing: "Listed, but the bytes are gone", Remove from the drive.
- **Count** · From the device cache and one `/ls`, once per screen. The row follows the pass's own counters, not a new listing every 10 s.

### Gallery while catching up

- **Empty tile** · Already a flat tile in the tint of its id (`app.css:125-128`), blur once the mint stages `ph`. Nothing to build.
- **On demand** · The viewport mints what it shows, HEIC included; on a phone four originals in flight, so the first tiles land in seconds (`photos.js`, `MAKE_PAR`). The background mint yields to tiles on screen before they are queued.

### Made once, where the bytes are

- **Import** · The web Takeout import tees the stream to `genThumb` like the CLI does; the CLI says how many it could not make at the end of a run instead of swallowing them. The backlog never forms in silence.
- **Failure** · A mint that fails is journaled as a `meta` patch `nt: <cause>`: `heic` (no preview, no decoder), `gone` (404), `bad` (the decoder refused). Keyed by cause so a Safari device still tries a Chromium HEIC. No device retries the same cause; the page above lists them.
- **Ghosts** · Surface on the page with Remove. No automation: the maintenance pass cannot list `/o` behind the worker cap.

## Variants

- **Phone, shell** · Fetch on any network; make and index on the charger and Wi‑Fi (`bgOn`). The pill on a phone says the same words.
- **Safari** · Decodes HEIC natively; the preview path still wins on bytes. Same screens.
- **Returning device** · Cache paints, fetch finds nothing cold, no pill. Only new thumbs since the last open.
- **Offline** · Cache paints; the pill says nothing; the pass resumes on `online`.
- **Two devices open** · Both fetch; the mint is one PUT per thumb, the second device finds it and skips. As today.
- **Library without a backlog** · Fetch, then index. The Thumbnails row reads "All here".

## Gaps ranked

1. ~~`embedded()` never runs on a compacted drive~~ · Fixed: the `k` gate is gone (`app.js`), `plainRange` reads the key from the head. Run 2: 1,270 HEIC and JPEG made in 7 min 49, thumbs on the store 13,134 → 14,413.
2. ~~Make beside fetch~~ · Fixed: `backfillThumbs` waits for `thumbsWarm()`; only the user's "Make now" bypasses. Run 2: 0 original reads during the fetch; the fetch went from 14/s to 35/s.
3. A Takeout import can leave a file without a thumb: the web path never mints, the CLI's failed mint is silent. 15,603 entries, the backlog exists at all.
4. HEIC without a `thmb` item: 11 of 80 sampled (14 %), Portrait and depth captures, tile grids. On Chromium the whole file is read (1.3 MB average) and fails. Failures live in RAM: read again on every open of every Chromium device. A fail-fast learnt from the first failing file was tried and withdrawn: a corrupt file on Safari would refuse every later one. Needs a known-valid probe, or the journaled failure memory below.
5. Settings row is a sentence with file names and decoder strings; the act duplicates running work.
6. Pill: raw counter, resets per pass, covers a row. The fetch pass has no pill at all: six minutes of network with no word.
7. ~~Blank tiles for thumbless entries~~ · Wrong: tiles are tinted. What is slow is the on-demand read of a whole original per visible tile on a phone — capped at four in flight, shipped.
8. Ghost entries: 404 for ever, no act.
9. `/ls /t` every 10 s while busy, 1 s and 346 KB each; grows with the library.
10. Enabling search loads nothing: 77 MB of vectors on the store, "22,774 to index", until the mint ends or a query is typed. Search model row stale after the download.
11. A returning device re-reads `.index` (4.9 MB, 1.2 s) after every compaction; a busy mint compacts often. The cache painted first, so it costs bytes, not time.
12. 1.6 GB on the device after two runs; thumbs, model and index account for ~650 MB. The rest is unexplained.
13. 651 index chunks of past model generations, 42.5 MB, sit on the store for good, and so do the 35 MB the snapshot already folds: `maintain` (`drive.js:1079-1094`) retires `/x` by retention, `/j` up to the oldest snapshot's version, and orphans under `/o` and `/t` — `/s`, `/f` and `/ocr` are outside its scope, by design not by omission. Nothing else deletes there. The same rule the journal has — every `/s/` chunk older than `.seek`'s version goes, dead or live — would close it; `/f/` and `/ocr/` have their own snapshots to anchor on.

## Decisions

Open. Default named; say otherwise.

- **Fetch in flight** · 8 on desktop, 4 on phone; halve on 429/503. The box sub-account allows 10 connections (`webdav.ts:4`) and the worker fronts them. Measure before raising.
- **Thumb packs** · One object per month instead of one per thumb would cut 12k GETs to ~120. Big change to compaction and readers. Not now.
- **JPEG on Chromium** · Whole originals, 8 GB here. Desktop mints; phone waits for the charger. Nobody else has these bytes.
- **Failed mint memory** · Journal, keyed by cause. Not device-local.
- **HEIC without a preview on Chromium** · 14 % of the HEIC, 1.3 MB each, read for nothing at every open. Either a capability probe on a known-valid 300-byte HEIC shipped with the app, or the journaled failure memory alone. Default: the journal; the probe only if a session's waste stays over 100 MB after it.
- **Ghosts** · Page and a Remove act. No automatic trash.
- **Pill** · Stage and time left. Counts on the Settings row only.
- **Perf surface** · One Settings row and the existing Copy report. A timeline page only if the row is not enough.

## Metrics

All from the page, the `catchup` counters (app.js), kept for the session. Run 1 is the baseline; run 2 the same device after gaps 1 and 2.

| Metric | Run 1 | Run 2 | Target |
|---|---|---|---|
| Unlock → paint, cold | 2.8 s | 1.5 s | ≤ 3 s |
| Unlock → paint, cached (run A, Mac) | — | 131 ms | ≤ 100 ms |
| Unlock → paint, cached, iPhone 15 Plus (owner's readings) | 9.9 s: decrypt 9.4 s — the Cache API opening on 14k thumbs, with or without an index cache | < 0.5 s, of which unlock (Face ID, keychain) 0.4 s — boot index in OPFS, no Cache API call before the paint, gzip + batched decrypt | ≤ 100 ms after unlock ✓ |
| Journal converged, cached (run A) | — | 3.9 s, `.index` 4.9 MB re-read | < 1 s, delta only |
| Fetch rate | 14/s, 4 in flight | 35/s, 4 in flight | ≥ 40/s |
| Fetch, this library | ~15 min, 330 MB (extrapolated) | 5 min 57, 307 MB, 12,563 | ≤ 5 min |
| Original reads during the fetch | 565, 968 MB | 0 | 0 |
| Make rate | not counted | 2.7–3.0/s | — |
| Make, bytes per item | 1.7 MB | 0.11 MB (0.08 made, 1.3 failed) | ≤ 64 KB for a HEIC with a preview |
| Make, failed | 263 at 4 min 36 | 10–15 %, all HEIC without a preview | 0 with a preview |
| Bytes read for a known failure, per reload | whole file | whole file | 0 |
| Index load (run B) | — | 33 MB, 17 s, only on a query | at enable, before the mint |
| Text tower (run B) | — | ~280 MB, ~100 s, once | once |
| Index make, web | — | not run: gated behind the mint | after the fetch, beside the mint |
| `/ls /t` per minute while busy | 6 | 6 | 0 after the first |
| Pill text | `making thumbnails 25/12816` | same | stage · time left |
| Thumbnails row | 400 chars, names inline | same | ≤ 60 chars, one act |
| Device storage | 620 MB at 5 min | 1,629 MB after A+B | thumbs + model + index, nothing else |

- **Counters** · `catchup` in app.js: `unlockAt`, `paintAt`, `fetch { at, end, n, bytes }` counted where a thumb lands, `originals { n, bytes }` from resource timing on `/o/o/` (wire bytes, same origin), `make { at, end, made, failed }` from the mint. Failed by cause: next.
- **Row** · Settings › This device › Catch-up, shipped: "Opened in 1.5 s · 12,563 thumbnails fetched, 306.8 MB in 5 min 57 · 3,517 reads of originals, 392.5 MB · 1,325 made, 146 failed, making". Copy report carries it.
- **Test** · `reconnect.test.ts`, the `onboarding.test.ts` harness against `past serve` on a seeded `fs` store: JPEG with and without an EXIF preview, HEIC with a preview, one MP4, half without thumbs, one ghost. It prints the table and asserts: paint ≤ 3 s; no `/o/` read while the fetch runs; a HEIC thumb costs ≤ 64 KB; a failed mint reads 0 bytes after reload; the pill text has no `/`; the row is one line.

## Tests

- **`reconnect.test.ts`** · Above.
- **`drive.test.js`** · `plainRange` without `k` reads the key from the head once and caches it.
- **`import-zip.test.js`** · The web path mints: an imported JPEG has `ph` and `tk`, `/t/<id>` exists.
- **`onboarding.test.ts`** · Unchanged: the journey ends where this one starts.
