# Past — marketing copy v2

Angle: **privacy, leave the big clouds**. Audience: privacy-aware public first, tech below the fold. Language: English.

Rules. One idea per sentence. A number beats an adjective. Every claim traces to `README.md` or `www/importer/import.js`. Never claim a certification, a customer, or a quote we do not have.

Thesis. Apple and Google hold your photos and can read them. Proton and Filen encrypt them but still hold them. Past encrypts them **and** lets them live in a store with your name on it, without a server at home. For a family it is half the price of iCloud.

Price fact. Apple and Google sell 200 GB (2,99 €) then 2 TB (9,99 €). Nothing between. A family at 300 GB–1 TB pays 9,99 € for 2 TB shared between 6 people, one pool. Past: 1 TB, 5 €, up to 10 accounts, each its own encrypted drive, billed together. At 2 TB we are level (10 €). Below, half. **Assumes** the payer's bill is 5 € × TB used across all accounts, floor 5 €; confirm.

Open choices are marked `[?]`.

## Decisions, applied to every variant

- **Price wording** - `1 TB, $4/mo`, everywhere: the button, the H2, the nav. A spec, not a sentence: storage, price, period; the comma reads faster than `for` and fits a button. `1 TB` with the space (SI, Apple). Never `1 TB for $4` alone: it reads as a one-off.
- **Primary button** - `1 TB, $4/mo` (BUTTON A, global label); in the hero it scrolls to the CTA where the interval is chosen: Checkout has no toggle, its upsell only goes monthly → yearly. No arrow. Hrefs `[?]` placeholders `buy.stripe.com/past-yearly` and `past-monthly` until the links exist.
- **CTA** - D is the pick: `1 TB, $4/mo.`, two buttons `$4/mo` (blue) and `$5/mo` (ghost), badge **under** each (`yearly · $48`, `monthly`), fine print `Above 1 TB, $4 more per TB`. B keeps the badges inside, E one button + a text link, F two mini cards. README: annual is the plan, monthly for the hesitant.
- **Pricing tables** - G the big one, one column per cloud (Past, iCloud+, Google One, Dropbox, Proton, Filen), rows plan / per month / per TB / smallest plan above 200 GB / people / can they read it / disks / photos / leaving / login. H our two plans as cards with the market as a strip of per-TB prices. Google One 2 TB = $99.99/yr ($4.17/TB), iCloud+ has no yearly plan; `[?]` verify Dropbox, Proton, Filen before shipping.
- **Nav B** - Drive · Photos · Pricing; GitHub (icon) · Sign in · primary. Sticky: `nav.sticky` on the page, the enclosing block in preview.
- **Photos search** - one box: text to photo as you type, photo to look-alikes, words inside photos (OCR). Video/audio transcription is not in the README: `[?]`, not claimed.
- **Currency** - written in $, Apple and Google list the same numbers in $ (2.99 / 9.99). `site.js` swaps every `$N` text node to `N€` when the clock is set to a euro-zone city (`EURO`, time zone, not language). Same numbers both sides. Stripe: one price per currency. The board runs the runtime before the blocks land, so the board shows dollars.
- **Storage list** - "in Germany or self-hosted". "Your own bucket" dropped: self-hosted covers it.
- **Price in hero subs** - none. The two price-led heroes (F, G) and PRICE keep it.
- **Logo** - triforce mark, global pick. B, Drive palette (`--m1 #fbbc04 · --m2 #34a853 · --m3 #4285f4`), is the default and the app's mark too (`www/app.js` `slot()`, `www/icon.svg`).
- **Nav** - B, sticky (`nav.sticky`).
- **Footer** - micro: mark, © 2026 Past · Privacy · Terms.
- **Spacing** - CTA blocks and footers get 96 px above; a bordered block never touches the previous one.
- **Links** - every in-page link names a group (`data-to="g-leave"`), resolves to the picked block, disappears when none is picked. External: app at drive.past.app, docs on GitHub, mail at hello@past.app. Privacy and Terms are pages to write.
- **Demo** - two iframes on drive.past.app, laptop and phone, same origin: unlock in one, the other follows. Chips (Unlock · Files · Photos · Search · Share) are URLs into the app. `DEMO.code` in `site.js`, a recovery code of a disposable demo drive, boots them unlocked.

## Files

- `variants/<group>.html` - the blocks, one file per group, `<div class="v" id="hero-f">` each; `manifest.json` gives titles and the default group order.
- **Order** - `state.picks` is the page order. Drag an entry of the sidebar's Picked list to move a block anywhere, across groups. A new pick lands after the last picked block of its group or of an earlier group. Dragging a group heading reorders the board itself and where new picks land, not the page.
- `../board/` - the board module, shared with `www/design/`: picks, stars, removals, comments, report, **Export**. Configured by the shell's `<body>`: `data-board` (localStorage key), `data-picks` (defaults), `data-runtime` (production script). `board.css` here compacts the blocks on the board only.
- **Export** - copies `index.html` to the clipboard: this file's head, body = picked blocks in picks order, `data-to` resolved, `data-cta` labelled, global picks as body class, every `board.css` link dropped, `data-runtime` as the script. Paste over `index.html`.
- `site.css` · `site.js` - production styles and runtime (mark, demo, carousels). No state.
- `index.html` - the board until exported (`body.board` + `../board/board.js`), the page after. Serve from `www/`: `/marketing/`, `/design/`.

---

## Nav

- Mark + **Past**
- Photos · Files · Security · Pricing · Leave iCloud · FAQ
- **Open Past** (ghost) · **Start 30-day trial** (blue)

## Hero

`[?]` pick one headline:

1. **Leave the cloud. Keep the drive.**
2. **Your photos. Nobody else's.**
3. **The drive Apple and Google can't read.**

Sub (same for all): Every photo and file encrypted on your phone before it leaves. Stored in Germany, or in a bucket you own. Face ID to open, a paper code if everything burns. 5 € per terabyte. Leave any time; take the bytes with you.

CTA: **Start 30-day trial** · **How it's different →**

Right side, two windows. Window 1 tabs: `iPhone · Android · Mac · Web`. Window 2, "what each side sees":

```
you                                  the host
─────────────────────────────────    ─────────────────────────────────
Photos/2024/08/IMG_2048.HEIC         o/3f9a1c…      4.1 MB   2024-08-12
Documents/lease.pdf                  o/b1c47e…      212 KB   2026-02-03
Shared/Marie — Corsica/  (link)      j/1725370491-k2x9       300 B
                                     .index  .keys
```

## Strip: what they see vs what we see

*Replaces the logo bar. Four cells, mono.*

- **iCloud** — photos, faces, places, text in them. Readable by Apple and by subpoena.
- **Google Photos** — the same, plus training material.
- **Proton, Filen, Ente** — encrypted. Bytes stay on their disks; leaving means downloading everything.
- **Past** — encrypted on your phone. Bytes in Germany or in your own bucket. Leaving is a copy.

Note under strip: iCloud Advanced Data Protection exists and is opt-in. Most people never turn it on.

## Three promises

- H3: **Three things a cloud should promise.** / None of the big ones do.
- **They can't read it** — One key per file, generated on your phone. Wrapped under a master key that never leaves your devices. The host stores blobs, sizes and dates. Not names, not faces, not text. *(img: feat-encrypt)*
- **You can leave** — Your files are objects in a store: ours, a Hetzner Storage Box, or an S3 bucket you own. The format is documented. Leaving is `cp`. *(img: feat-nodb)*
- **It still feels like a disk** — iPhone and Android mount it in the Files app. Mac and Windows mount it over WebDAV. No sync folder, no “upload” button. *(img: feat-devices)*

## Photos

*The emotional core. Big section, replaces "Computer Use".*

- H3: **Your camera roll, backed up and searchable.** / Without a server reading it.
- Big illustration `[?]` real screenshots of the Photos grid + Seek results once we have them; `desktop.png` placeholder until then.
- **Backs up by itself** — Every 6 hours while the app is open. New photos only. Silent.
- **Frees your phone, safely** — Once a month, deletes local photos older than 30 days, and only after it re-downloaded each one to check. One system dialog per batch. Never a photo it has not verified.
- **Search by what's in them** — “boat at sunset”, “handwritten note”, “passport”. The model runs on your phone or laptop, on decrypted thumbnails. Nothing leaves. Warm query 90 ms.
- **Text in photos** — Receipts, boards, signs. OCR runs on your Mac while the tab idles; results are encrypted like everything else.
- Row of three "Get started": iPhone & iPad · Android · Mac, Windows, Linux.

## Unlock

*Replaces "Programmatic Control" list + code window.*

- H3: **No password. Face ID and a sheet of paper.**
- **Passkeys** — Each device opens the drive with its own passkey. Face ID, Touch ID, Windows Hello. Nothing to remember, nothing to phish.
- **One paper code** — 128 bits, shown once, when you create the drive. Print it, put it in a drawer. It is the only way back if every device is gone.
- **Lost phone** — Open the drive from another device, revoke the phone. It is locked out at its next request.
- **Lose everything** — Every device and the paper: the data is gone. Nobody, including us, can hand it back. That is what “nobody can read it” costs.
- Code window: master key → envelopes (passkey · iPhone / passkey · MacBook / paper code) → file keys → `DRV1 | nonce | wrapped file key | 64 KiB AES-GCM chunks`. Authorizer: passkey in, token out, never sees a key.

## Leave iCloud

*New section, anchor `#leave`. Replaces "Human in the Loop".*

- H3: **Leaving takes an afternoon.** / Not a weekend.
- **Google Takeout** — Drop the zips in the browser. They are read locally and encrypted before upload, never uploaded raw. Crash mid-way, drop them again: what is already there is skipped. *(www/import.js)*
- **iCloud** — Export from Photos on the Mac, drop the folder. Same importer. `[?]` confirm folder drop is supported by importer.html; otherwise "export, then upload".
- **Leaving Past** — Your files are plain objects in a store. Point rclone or the CLI at it, or copy the bucket. No export request, no 48-hour wait.
- Terminal text:

```
$ past import ~/Downloads/takeout-*.zip
  scanning 7 zips … 8,412 photos, 1,231 videos, 96 GB
  sealed on this Mac · uploading 4 at a time
  ████████████░░░░░░░░  61 %   resumable
```

## Where it lives

*Tech second screen. Replaces "More than a sandbox" 2+2 grid.*

- H3: **Where your bytes live is your call.**
- **Hosted, in Germany** — One Hetzner Storage Box, one sub-account per customer, at 5 €/TB. We hold the box, not the keys. *(img: globe)*
- **Your own store** — Point Past at your Storage Box, S3, R2, B2 or a folder on a NAS. The authorizer signs requests; it never proxies bytes. *(img: cube-green)*
- **No server at home** — Nothing needs to stay on. Phones talk to the store directly. *(img: loop)*
- **30 days of history** — A snapshot a day, trash for 30 days, every change in a journal. Restore one file or revert the whole day. *(img: snapshot)*

## Sharing

- H3: **Share a folder. Keep the keys.**
- **A link** — The key rides in the link after `#`; the host never receives it. It sees an id and the reader's IP, nothing else. *(img: ssh)*
- **A password** — Optional. The link alone opens nothing. *(img: vscode)*
- **A follow** — Paste someone's link into your drive; it appears under `/Shared`, read-only, kept fresh. *(terminal)*

## Pricing

- H3 candidates: **Half the price of iCloud.** / Ten people, not six. Each with their own keys. — or — **The plan Apple doesn't sell.** / 1 TB. 5 €. The whole family.
- Table (vs iCloud+ · Google One · Past):
  - 1 TB, family — no such plan, 200 GB or 2 TB · same · **5 €/month**
  - 2 TB, family — 9,99 € · 9,99 € · 10 €
  - People — 6, one shared pool · 6, one shared pool · **10, each their own encrypted drive**
  - Can they read it — yes unless ADP · yes · **no**
  - Whose disks — Apple's · Google's · Hetzner sub-account, or your own bucket
  - Leaving — by hand · Takeout, 48 h · a copy
  - Login — password + 2FA · password + 2FA · Face ID, a paper code
- Gap strip variant: `200 GB 2,99 €` → `2 TB 9,99 €` at Apple/Google; `1 TB 5 €` at Past, in green between them.
- `[?]` encrypted competitors row (Filen 2 TB 8,99 $ is cheaper per TB, but 1 user, no family). Honest to show; filters price shoppers.
- Under table: $4 per TB used, all accounts together, billed $48 a year; $5 month to month. 30-day trial, card required, no free tier. 10 devices per account.
- *(img: hardware)*

## Doctrine

*Quote carousel, attributed `README · Decisions`. Reworded for a reader who did not write the README.*

1. Files are the truth. There is no database to leak, corrupt, or migrate.
2. Lose every key and the paper: the data is dead. On purpose.
3. Revoking a share closes the door. It does not un-read what was read. We do not pretend otherwise.
4. One file, one object, one upload. Bytes are never rewritten.
5. Search runs where the plaintext is: on your device. The server never sees a thumbnail.
6. Works with no machine of yours switched on.

## Format

*Tech. Keep 1+2+2 grid.*

- H3: **Open format. Nothing to export.**
- One file, one object · 64 KiB chunks, range reads · Append-only journal · `.keys` sidecar · Index is a cache. (Copy as v1.)

## CTA block

- **Read how it works →** · **Email us →** | **Start with Past →**

## FAQ

- **Can you read my photos?** — No. Keys are made on your phone and never sent. We store encrypted blobs, their sizes and dates.
- **Can Apple or Google?** — Not if they are in Past. Backup runs on the phone; iCloud Photos can be turned off once the drive holds the roll.
- **Where are my files?** — In a Hetzner Storage Box in Germany, in a sub-account with your name on it. Or in your own S3 bucket.
- **What if I lose my phone?** — Open the drive on another device, revoke the phone. Done.
- **What if I lose everything?** — Every device and the paper code gone means the data is gone. There is no reset.
- **How do I leave?** — Copy the objects. The format is documented; the journal replays anywhere.
- **How do I move in from Google?** — Takeout zips, dropped in the browser. Read locally, encrypted, resumable.
- **What happens if I stop paying?** — The hosted box closes after the trial or the last paid month. Your own bucket does not care.
- **Is it open source?** — `[?]` decide. Say nothing until decided.

## Footer

- Product: Photos · Files · Security · Pricing · Changelog
- Switch: From iCloud · From Google Photos · Bring your own bucket
- Support: Docs · Contact · Status
- Legal: © 2026 Past · Privacy · Terms
