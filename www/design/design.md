# Drive design

Catalog: `www/design/design.html`. Artboard: `mockups/artboard.html`. Language: `README.md`.

## Product

One encrypted file tree. Frontends are views, not apps. The store cannot read.

## Do not

- Tab bar, dock, or a fixed app IA
- `+` button, Material pills, `#8ab4f8`
- Rainbow iOS icons as the system
- Separate iPad vs desktop chrome (v1 they are the same)
- Mac titlebar / traffic lights (v1)
- A new “app” when the user needs a lens — add a frontend

## Atmospheres

**Quiet** — paper `#efece6`, ink `#1a1916`, muted `#6b6560`, hairline `#ddd6cc`.

**Cinema** — `#0c0c0b`, cream `#f3f1ec`, muted `#8a847c`.

Applied by `prefers-color-scheme`: cinema if dark, quiet otherwise.

Mark: slot.

## Lock

Slot + `Drive` + one **Unlock**. No “Create passkey”, no recovery link on the first screen.

Unlock is one ceremony:

1. **Returning device** — `get`. Known cred + envelope + PRF → in.
2. **New device / unknown cred** — `create` (enroll challenge, no session). If the drive already has an owner, show recovery. After the paper code, **the same passkey is enrolled** (no second Face ID).
3. **Empty drive, no recovery** — `create` + register (new master key).
4. **Cancel** — stay on Unlock.
5. **PRF missing after retry** — error, not recovery. This authenticator cannot wrap the master key.
6. **No WebAuthn** — Unlock reveals recovery.

Recovery is in-page, masked. Placeholder `xxxx-xxxx-…`.

Do not draw the OS sheet. No header on lock.

## Chrome

Uniform header, always on (except the phone switcher, which is Drive home). Ghost 36×36 hits, no bar.

| | Left | Title | Right |
|---|---|---|---|
| Phone | Drive mark → switcher | name + place | Search → palette |
| Large (iPad = desktop) | Back → Files | name + place | Search / `⌘K` → palette |

Title is two lines, fixed height:
1. **Name** — the frontend (`Photos`, `Files`). Always.
2. **Place** — extra nav. Files: path (`Drive`, `Drive › Archive`). Photos: month (`August 2024`). Rail chip stays the day while scrubbing (`12 Aug`).

No `+`. Create lives in the palette (Commands). At Files root, hide back.

Content goes under the buttons (cinema mosaic especially).

## Files rows

Fixed **56 px**. Glyph · name · meta under the name · chevron column always reserved (hidden on files).

- Folder meta = count (`12,481`)
- File meta = size (`3.2 MB`)

Folders and files mix in the same list. Do not put meta on the trailing edge; do not omit the second line.

## Nav

```
Phone Drive mark  → switcher (full screen, Drive home)
Large back        → Files (the tree)
search / ⌘K       → command palette
                    Go to      frontends
                    Files      paths
                    Commands   New gallery, New table, Upload…
```

N frontends = more rows in Go to. Never a sixth tab.

## New frontend

Palette → Commands → New gallery | table | player | deck | pages | blank.

Then: name + folder. Shipped Photos / Numbers / … are installed defaults, not the IA.

## Surfaces

| | Size | Notes |
|---|---|---|
| Phone | 390×844 | Switcher is home. Island + home indicator. |
| Large | 1024×720 | iPad = desktop v1. Same density, same chrome. |

**Files.** Phone: list; tap a file → full-screen preview card. Large: source + list; selecting a file opens a preview pane (images reuse grid thumbs + blur ph, text/PDF/audio decrypt on demand, rest is a tint card). Not a 3-col Finder yet.

**Photos.** Mosaic + year rail. 3 cols phone, 5 cols large.

**Notes / Docs / Numbers.** Quiet, hairline. Docs is a measure.

**Videos / Music / Slides.** Cinema. Phone Music = now playing. Large Music can split later.

## Type

System UI. Cinema titles 28–34. Quiet names 16. Palette 16, groups 10 uppercase. Mono for `⌘K` and paths.

## Catalog

Live specimens in `design.html`. Classes match `www/index.html` / `www/app.js`.

| Component | Class | Notes |
|---|---|---|
| Mark | slot SVG | 56 lock, 28 switcher, 20 chrome |
| Ghost | `.ghost` | 36×36, no fill |
| Lock | `.lock` | one Unlock; `.field` only after ceremony |
| Chrome | `.hdr` `.ttl` | name + place; no header on switcher / lock |
| Switcher | `.sw` `.sw-row` | Drive home on phone |
| File row | `.q-row` | 56 px, meta under name, chevron reserved |
| Files split | `.split` `.pane` | large only, 240 px source |
| File preview | `.pv` `.pv-pane` | pane on large, `.lightbox` overlay on phone; footer name + Download |
| Mosaic | `.mosaic.p` `.th` | 3 / 5 cols, 2 px gap, tint if no thumb |
| Rail | `.rail` `.chip-date` | year labels; chip is the day |
| Palette | `.palette` `.scrim` | Go to / Files / Commands |
| Busy | `.busy` | encrypt progress, not chrome |

## Priority

1. Files are the truth. Frontends are disposable.
2. Nav must accept N frontends — palette, not tabs.
3. Quiet vs cinema is the only visual split.
4. iPad = desktop until a real reason splits them.
