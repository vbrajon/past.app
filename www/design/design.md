# Past design

Deck: `bun tools/demo.ts`, then `http://127.0.0.1:8091/design/`. Every frame is the app itself, unlocked on a seeded local demo drive (fixed recovery code in `tools/demo.ts`, store in `tools/data/demo/`). Opens in preview, first screen, snapping both ways: → next screen, ↓ next design, **T** palette, **D** device, **P** board, **C** comment. The sidebar's palette and device rows pick on click. Pick · star · remove sit in the top-left corner, shown on hover.

## Global picks

- **Palette** - Light: paper `#efece6`, ink `#1a1916`, line `#ddd6cc` · Dark: void `#0c0c0b`, cream `#f3f1ec`, line `#3a3632`. Forced on the frames (`html[data-scheme]`); the app follows the OS.
- **Device** - iPhone 15 Pro 393 × 852 · Pixel 8 412 × 915 · iPad Pro 13" 1376 × 1032, the wide layout (columns, preview pane). Drawn like the emulators: Simulator bezel (`/Library/Developer/DeviceKit/Chrome`) for the iPhone and iPad, the emulator skin (`devices/pixel_8/back.webp`) for the Pixel, on a faint checker. Status bars are the emulators' own (`devices/<device>/status-{light,dark}.png`: the app on a Simulator with `simctl status_bar override --time 9:41`, on the Pixel_7 AVD as it boots, no demo mode); their height is the safe area the app starts under: 59 · 51.8 · 32 (iPad in landscape).

## Designs, seven screens each: Lock · Files · Folder · Preview · Photos · Search · Share

- **A, shipped** - mark + name + Unlock · name + place in the header, mark → root · 56 px rows, meta under the name · wide preview pane · Search floats bottom-right on every screen and opens as a bottom bar (✕ clears, Cancel leaves; the shell shrinks the page so it rides the keyboard) — in Files with the ⌘K hits above it, in Photos over the mosaic · Photos: a header at arrival (Back, Photos, count) that slides away on scroll — the mosaic then runs under the status bar and a floating Back takes over top-left (to the Photos folder, whose Back is the root); rail over the mosaic with translucent year badges (always on wide, while touched on a phone), the month chip only while seeking on the rail · a photo opens its preview: header (Back, name, date), the picture, its look-alikes in a carousel below (four in view, a tap opens one) · sheets rise from the bottom, full width · a toast moves to the top while a search is open.
- **B, quieter** - `body.design-b` in `app.css`: no name on the lock · one-line title · rail on the left · 52 px rows.

## Rules

- Files are the truth; frontends are views. More frontends = more rows, never a tab bar.
- No `+`: create lives in the search. No Mac titlebar. iPad = wide = desktop.
- Ghost hits 36 px. Rows 56 px.

## Hooks in the app

`?scene=lock|files|folder|preview|photos|search|share&path=&file=`, `?scheme=`, `?design=`, `postMessage({ deck: { scheme, design } })`; a framed app never grabs focus and hands deck keys up.
