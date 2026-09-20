# Past design

Deck: `bun tools/demo.ts`, then `http://127.0.0.1:8091/design/`. Every frame is the app itself, unlocked on a seeded local demo drive (fixed recovery code in `tools/demo.ts`, store in `tools/data/demo/`). Opens in preview, first screen, snapping both ways: → next screen, ↓ next design, **T** palette, **D** device, **P** board, **C** comment. The sidebar's palette and device rows pick on click. Pick · star · remove sit in the top-left corner, shown on hover.

## Global picks

- **Palette** - Light: paper `#efece6`, ink `#1a1916`, line `#ddd6cc` · Dark: void `#000`, cream `#f3f1ec`, line `#2a2825`. Forced on the frames (`html[data-scheme]`); the app follows the OS.
- **Device** - iPhone 15 Pro 393 × 852 · Pixel 8 412 × 915 · iPad Pro 13" 1376 × 1032, the wide layout (columns, preview pane). Drawn like the emulators: Simulator bezel (`/Library/Developer/DeviceKit/Chrome`) for the iPhone and iPad, the emulator skin (`devices/pixel_8/back.webp`) for the Pixel, on a faint checker. Status bars are the emulators' own (`devices/<device>/status-{light,dark}.png`: the app on a Simulator with `simctl status_bar override --time 9:41`, on the Pixel_7 AVD as it boots, no demo mode); their height is the safe area the app starts under: 59 · 51.8 · 32 (iPad in landscape).

## Designs, seven screens each: Lock · Files · Folder · Preview · Photos · Search · Share

- **A, shipped** - mark + name + Unlock · name + place in the header, mark → root · 56 px rows, meta under the name · wide preview pane · Search in the header: the field covers it (✕ clears, Cancel leaves), a full pane under it holds what it finds — Files: Go to and Do as chips (screens; the acts on the folder in view, Upload; under a query every row of Settings), then file rows; Photos: facet chips, then the mosaic of hits; ⌘K opens it too · Settings (a screen): Drive (the account, Backup, Free up) · More (Members, Devices, Shares, Activity — one screen each, Back returns) · Advanced (sync folders, background work, cache, trash, Takeout) · Photos (library, blurs, thumbnails, indexes, model) · Debug (metrics, timings, crashes) — rows with one act each · a 1 px line under the header · Photos: the shell header (Back, Photos, count, Search) overlays a full-height rail; it hides on scroll down or a rail seek, returns on scroll up or once the rail is let go at the top (to the Photos folder, whose Back is the root); rail over the mosaic: tint, translucent year badges and the month chip only while the grid scrolls or the rail is held (a finger from its touch, a mouse from its press), on every screen · a file opens its preview: header (Back, name · size · date, Share, Delete, Download), then the file — text as is, an html page in a sealed frame (no script, no network), a pdf, a player for sound and video, a photo card that opens the viewer · a photo opens its viewer: header (Back, name, date), the picture…
- **B, quieter** - `body.design-b` in `app.css`: no name on the lock · one-line title · rail on the left · 52 px rows.

## Rules

- Files are the truth; frontends are views. More frontends = more rows, never a tab bar.
- No `+`: create lives in the search. No Mac titlebar. iPad = wide = desktop.
- Ghost hits 36 px. Rows 56 px.

## Hooks in the app

`?scene=lock|files|folder|preview|photos|search|share&path=&file=`, `?scheme=`, `?design=`, `postMessage({ deck: { scheme, design } })`; a framed app never grabs focus and hands deck keys up.
