# Past — marketing copy

Creator's view:
- Better privacy / True privacy / Exit Apple & Google
- Better prices
- Every platforms
- Roadmap you can influence / wish box
- Easy import / export
- Self-hostable & Open-source

Inspiration: https://openrouter.ai/ (hero: one statement, one line of underlined links), https://www.daytona.io/, https://perplexity.ai

Direction: one statement, six links, six sections, one price. Short sentences, one per line. No cards, no art, no terminals.

## Shipped (`index.html`)

Nav: `Past` · Drive · Photos · Copy · / · Pricing — GH · Sign in · **Free trial**

Hero (hero-q)
- H1: **Your photos. Not ~~`Apple`'s~~.** — `Apple` is Google on non-Apple devices (`site.js`); struck through, green line (hero-f's `s`).
- Sub: `&` (light) better `prices`, better `privacy`, every `platform` — each word a link to its section.
- CTA: `$4/mo` + badge `yearly · $48` (primary) · `Free trial` (ghost), both → Stripe yearly; the price section's `.plans2` look. The demo left the hero: "Try the demo" read like the trial. It lives in `#platforms` (Web chip).

Sections, in order
1. `#platforms` — Every platform. The live phone (App · Unlock · Files · Photos · Search · Share, iOS · Android · Web). App = three stills per platform (home screen with the icon, a folder in Files, long-press actions), `img/app-<os>-{home,folder,actions}.webp`, shot on the simulator/emulator against `tools/demo.ts`. Captions: 3 plain lines each, `site.js`. No crypto words on the page: no passkey, ciphertext, key, host.
2. `#privacy` — Better privacy. Nobody can read your photos. Not even us. Four lines.
3. `#wish` — Roadmap you can influence. One input, two buttons: `Ask` is a GET form into `past.app/ideas?text=` (the board, `hosted/wish.ts`: it asks the email, opens the issue, counts the votes; no account), `See the board ↗` = `/ideas`. Variants: `roadmap-a..d`.
4. `#leave` — Switch in an afternoon. Three steps.
5. `#open` — Open source. Self-hostable. Four lines, GitHub button.
6. `#price` — Better prices. `$4 per terabyte. <Apple|Google> makes you buy two.` (rival by platform, as the hero). Table Past · iCloud+ · Google One (1 TB, 2 TB, People, Drives, Encrypted, Leaving), then `$4/mo` yearly · `$5/mo` monthly.
7. `#start` — How it starts. Four steps: Start 30 days free · Pick your name · Get the app · Open your link. The claim link is the whole procedure (README, Onboarding). Variants: `start-a`, `start-b`.

Removed: `#search` (Better search, the `<dl>` of features). Search stays in the phone demo (`#platforms`).

## Claims ahead of the code

- **Backup** "every 6 hours. Automatic." — today: every 6 h while the app is open.
- **Leaving** "Download, any day" in the price table — a whole-drive download, decrypted on the device; today: per file/folder.
- Prices: iCloud+ 2 TB $9.99/mo (no yearly), Google One 2 TB $99.99/yr = $8.33/mo. Verify before each launch.
- **"Not Apple's"** — ownership as rhetoric; Apple's terms leave you the owner. The defensible claim is "can read", used everywhere else.
- **"Encrypted: No"** for Google One, "Only with ADP" for iCloud+ — both encrypt at rest with their own keys; the row means end-to-end. Strictly, "Can they read it: Yes".

## Alternatives kept

Headline: The private cloud for your photos and files. (hero-k, shipped before) · ~~iCloud~~ ~~Google Photos~~ **Past.** (hero-f) · iCloud, without Apple. (hero-l) · Your photos. Nobody else's. (hero-m) · Back up your photos. Keep them to yourself. (hero-n) · 1 TB for $4 a month. Nobody can read it. (hero-o) · The cloud that can't read your photos. + six links (hero-p).
Hero h1 and sub wrap with `text-wrap: balance`.
Price sub: Half the price of iCloud. Ten people, not six. · 30 days free. Card required, so we ask once.
