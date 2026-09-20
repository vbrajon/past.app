# Onboarding

Today, from code. Then the ideal, per persona. Then what to test. Every "today" line cites the file.

## Today

### Hosted user (web)

1. `past.app/` → CTA → Stripe Checkout. Links are test-mode (`marketing/index.html:27,112,126`). Card required.
2. Stripe → `/welcome?session_id=`. The success URL lives in the Stripe dashboard, not in code (`wrangler.jsonc:26`).
3. "Choose your address": one field `past.app/[you]`, Continue (`signup.ts:78-84`). No terms, no payer context.
4. 303 → `past.app/<handle>/?claim=<token>` (`fleet.ts:164`). The link is the only key to the drive.
5. DO sets `claim` cookie, 24 h (`account.ts:125`); the claim itself lasts 7 d (`account.ts:32`).
6. Lock screen: "Past" · handle · **Unlock** · **Recovery code** (`app.js:284-297`). First run and returning run look the same.
7. Unlock → passkey create with PRF → `/register` burns the claim (`account.ts:126-130`).
8. Drive paints empty: no rows, no copy, no next step (`app.js:2145-2157`).
9. Then `alert()` with the recovery code (`app.js:439`). No copy, no confirm, no second showing.
10. Second device: Unlock fails silently without a synced passkey (`app.js:420`). Recovery code is the hidden door.

### Hosted user (phone)

1. Fresh install opens `drive.past.app/` → demo drive, unlocked, strangers' photos (`worker.ts:135-139,169`; `app.js:14-17`). No signup, no "paste your link".
2. Claim link from Mail → universal link → app adopts the handle (`App.swift:21-26`). Same lock screen.
3. Face ID prompt reads "Unlock your drive." while creating (`project.yml:27`).
4. ~1 s after unlock, `autoMedia` asks Photos permission with no context (`app.js:510,1897`; `Bridges.swift:201`). Backup starts silently.
5. Free-up runs monthly, deletes originals after verify, OS dialog only (`app.js:1863-1904`).
6. Files app integration appears on first `publishDisk`, unannounced (`Files.swift:289-311`).
7. Android: no quick unlock (`FilesBridge.kt:71`), no cross-device passkey fallback (`ExplorerActivity.kt:78`).
8. `limitsNavigationsToAppBoundDomains = true` with no `WKAppBoundDomains` in `ios/` — [INFERENCE] every load fails at HEAD unless the build injects it.

### Self-host

1. README has no self-host section. Marketing sells it (`marketing/index.html:94-95`).
2. Bun only. `STORE=s3|fs|webdav`; `s3` is the default and points at a MinIO nobody runs (`store.ts:35-43,130`).
3. `bun www/cli/past.ts serve` binds `0.0.0.0`, prints `authz listening on :8090` (`past.ts:85-89`). No init, no state.
4. First browser on the port creates the passkey. No claim, no token: whoever reaches the port first owns the drive (`authz.ts:554-558`).
5. WebAuthn needs HTTPS on the rpId (`authz.ts:470-475`). No cert, no proxy, no doc. Plain HTTP on a LAN IP silently drops to the code screen (`app.js:410-412`).
6. Native apps: iOS is handles-only (`app.js:2344-2349`). Android navigates to any address from the lock screen (`app.js:2350-2351`) but persists only `past.app/<handle>` (`ExplorerActivity.kt:278,291`): a self-host is forgotten at the next cold start. Web has no manifest for a PWA.
7. `capSecret` lives in memory: every restart voids tokens and capability URLs (`authz.ts:372`).
8. `.auth/` holds the account and is hidden from `ls` and `sync` (`authz.ts:136-137,170`). Nothing backs it up.
9. No unit, no plist, no Dockerfile. Foreground process.

## Ideal

Principle: the claim link is the whole procedure. One link, one passkey, one code, one next step. No account before payment, no email before it is needed, no permission before its reason.

### Hosted user

- **Landing** · One CTA: Start 30 days free. Live Stripe links. Email collected by Checkout, nowhere else.
- **Address** · `/welcome`: one field, one line under it: "Your drive's address, for good." One line of terms under the button. No checkbox.
- **Claim** · 303 into `past.app/<you>/`. Cookie lifetime = claim lifetime, 7 d. Lost link: `/welcome?session_id=` from history re-issues; Stripe receipt links back to `/welcome` (dashboard: success URL and receipt footer).
- **First screen** · Not "Unlock". Title "Your drive is ready", one button "Create your passkey", one line "Face ID or Touch ID. Nothing to remember."
- **Recovery code** · A screen, not an alert, before the drive paints. Code in 4-char groups, Copy, Download `.txt`, one button "I saved it". No second showing; Settings rotates.
- **Empty drive** · Three rows, each one act: Back up a phone (QR of `past.app/<you>/`), Upload files, Import a Takeout. Rows vanish when the drive has files.
- **Phone, no account** · App opens on "Open your link" with a paste field, and "Start 30 days free" → site. Never the demo. Demo stays a site chip.
- **Phone, claim link** · Same first screen and code screen. Then one card: "Back up your camera roll?" [Turn on] [Later]. Photos permission after Turn on, never before. One line under it: "Free up space monthly: keeps 30 days on the phone, the rest stays in Past." Toggle, default off.
- **Second device** · Unlock tries the passkey; on failure the screen says "No passkey on this device yet" with the code field and "Enter your recovery code". After the code: "Add a passkey here?" [Add] [Not now]. Android: QR fallback on (`preferImmediatelyAvailableCredentials = false`).
- **Errors** · Every lock-screen error is a sentence with a next act: "This link has expired. Ask for a new one." Expired claim is a page, not JSON.
- **Files app** · One toast after the first publish: "Past is in Files" / "Past is in your file picker".

### Self-host

- **README** · A section "Self-host", five commands, one screen long. Every env var, its default, one line each.
- **Install** · `curl -fsSL past.app/cli.sh | sh` or `bun install -g pastapp`. Published.
- **Serve** · `past serve` refuses to start without a store: no MinIO defaults. `STORE=fs DRIVE_ROOT=~/drive` is the documented first line.
- **Bind** · Loopback by default. `ORIGINS` set to a public origin unlocks `0.0.0.0`.
- **Claim** · With no passkey, `serve` mints a claim token and prints `open http://localhost:8090/?claim=…`. The core gates `challenge?type=create` and `/register` on it, like the DO. Restart mints a new one. No open register route, ever.
- **HTTPS** · Startup warns when the rpId is not localhost and there is no TLS. README shows Caddy, two lines, and Tailscale as the phone path.
- **State** · Startup prints where the account lives (`<root>/.auth/`) and that it is the backup. `capSecret` persisted next to it.
- **Run** · README ships one systemd unit and one launchd plist. No Docker unless asked.
- **Phone** · Web app with a manifest, installable. Native apps: a "Server" field on the "Open your link" screen, persisted like a handle. Android's lock-screen address prompt already reaches a self-host for one session; iOS not at all. Applinks stay past.app-only.
- **Same screens** · First screen, code screen, empty drive: identical to hosted. Self-host is hosted minus Stripe and handles.

## Variants

- **Trial without card** · Not offered. Card once, ask once. Keep.
- **Yearly vs monthly** · Two links, same `/welcome`. Nothing else differs.
- **Desktop first vs phone first** · Same link. Desktop empty drive shows the QR; phone shows the backup card.
- **App installed before the link** · App shows "Open your link"; the link opens the app through applinks.
- **App installed after** · Desktop QR → `past.app/<you>/` → app adopts the handle → second-device flow.
- **Passkey without PRF** · Explain in words: "This browser cannot open a drive. Use Safari 18, Chrome 116, or the app." Link to the app.
- **No platform authenticator** · Code screen directly, with the sentence above it.
- **Offline first launch** · "You are offline. Your drive opens once you are back." One button: Retry.
- **Reload during first run** · Cookie still there, same first screen. After 7 d: expired page with the re-issue link.
- **Two drives on one device** · Lock screen "Switch drive" is a screen with the list of known handles and a field, not a `prompt()`.

## Other personas

- **Household member** · Payer: Members → Invite someone → link, 7 d, revocable, counted against 10 with pending invites. Invitee: `/join/<payer>` says "<payer> invites you to Past. Your own drive, your own passkey, storage counted together." Then address, then the same claim flow. Members see "Ended" when the plan ends, same banner as the payer.
- **Share recipient** · `/s/<sid>#key` opens read-only, no account, no cookie written. Password screen names the share. Expired link: one sentence and a link to past.app. Every file has Download; a folder has Download as zip.
- **Importer, Takeout** · Settings → Takeout, drop zips, plan sheet, one Import button. As today. Web: `/importer` reachable from the empty drive.
- **Importer, iCloud** · Folder drop and folder upload on the web (`webkitdirectory`). Copy says "Export originals from Photos on the Mac, drop the folder." Until built, the copy says "zip it first" or points at `past backup <dir>`.
- **CLI user** · Palette → Add a computer → one alert with the install line and `past login <origin> <code>`. Install line uses `location.origin` for self-hosts. `past login` prints "Logged in. Try `past ls`."
- **Operator** · Fleet console: create account → claim link shown once. As today. Add: resend claim by email when an email channel exists.
- **Leaver** · Billing → Stripe portal. On cancel: banner for payer and members, 14 d read-only, Download as zip of the whole drive, and `Add a computer` allowed during grace so `past sync` works.
- **Removed member** · Confirm copy says the drive is deleted now. Or: the same 14 d grace. Decide.

## Gaps ranked

1. iOS app-bound domains missing → app may not load. Verify the build.
2. Stripe links in test mode → nobody can sign up.
3. Self-host register route open on `0.0.0.0` → land grab.
4. Recovery code in an `alert` → the one irrecoverable artefact has the weakest UI.
5. Fresh phone install lands in the demo → no path to an account.
6. Photos permission with no context, free-up with no consent.
7. Claim cookie 24 h vs claim 7 d → invisible trap.
8. Errors are developer strings; expired claim is JSON.
9. Empty drive has no next step; "Get the app" links go nowhere.
10. Self-host has no README, no claim, no TLS story, no state backup.
11. Household cap bypass, unrevocable invites, members not told of cancellation.
12. No bulk export for a leaver; `POST /recovery` blocked in grace.

## Decisions

- **Self-host claim** · `serve` mints a token in memory and prints the claim URL. No `past init`.
- **Lost link** · `/welcome?session_id=` re-entry and the Stripe receipt. No email channel.
- **Free-up** · Opt-in at backup activation, default off.
- **Native self-host** · A "Server" field on "Open your link". iOS cannot: app-bound domains are static.
- **Removed member** · Deleted at once; the confirm says so.
- **Leaver export** · `POST /recovery` allowed in grace, so `past sync` mirrors the drive. No in-app zip.

## Tests

Integration where behavior lives, whole-object asserts, existing runners (`bun test`).

- **`onboarding.test.ts`, shipped** · The journey from the claim on, in a headless Chromium (CDP over Bun's WebSocket, no dependency) against `past serve`: lock screen → Unlock creates the passkey (virtual authenticator with PRF) → paper code alert → upload → reload opens on the passkey → second device: Unlock fails `NotAllowedError` and the screen stays → code → "Add a passkey on this device?" → the file reads back → `creds: 2`. 16 s. Skipped without a Chromium in `/Applications` or `CHROME=`. Every ideal screen above changes one line of it.
- **`hosted/signup.test.ts`** · `/welcome` re-entry after a lost link re-issues while unclaimed; the claim cookie `Max-Age` equals `CLAIM_MS`; expired claim answers an HTML page with a re-issue link; `/join` page names the payer; `joined()` refuses beyond the cap with pending invites counted; invite DELETE revokes; members payload carries `ended`.
- **`hosted/account.test.ts`** · `POST /recovery` allowed during grace.
- **`server/authorizer.test.ts`** · `createAuthz` with `claim` option: `challenge?type=create` and `/register` refuse without the token, accept with it, burn on success; `/health` does not disclose `creds`/`recovery` without a session.
- **`cli/past.test.ts`** · `serve` without a store exits with the env list; `serve` on a fresh root prints one claim URL; binds loopback unless `ORIGINS` names a public origin; `capSecret` survives a restart (tokens still valid).
- **`drive.test.js`** · `createCredential("create")` sends the claim; `openShare` never sets a drive cookie.
- **`onboarding.test.ts`, next** · First screen says "Create your passkey" on `creds:0`; the code screen blocks until "I saved it"; the empty drive shows three rows and hides them after one upload; the second-device screen shows the code field with its sentence after the failed assert; a share link opens read-only with the password screen naming the share; an expired share page has a link.
- **Shells** · iOS: `WKAppBoundDomains` present and equal to the entitlement hosts; fresh install shows "Open your link", not the demo; Photos permission is not requested before "Turn on". Android: `sessionSave`/`sessionUnlock` exist; QR fallback on a phone without the passkey.
