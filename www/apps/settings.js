// Settings: what is set once and read rarely — the drive and its keys, the shell's background work, the device's
// caches — and the pages behind it: Activity, Shares, Members, one screen each, Back returns here. Rows of name +
// meta + one act, in sections; an app adds its own section with `settings()` (Photos: the index) and its own pages
// with `pages` (members.js). The acts are the core's (app.js onAct): this screen only lays them out.
import { BASE, drive } from "../drive.js"
import { backup, bgOn, contributions, dispatch, esc, owned, pages, pins, pretty, register, state } from "../app.js"

const row = (name, meta, act, label) => `<div class="row"><div class="body"><div class="name">${esc(name)}</div>${meta ? `<div class="meta">${esc(meta)}</div>` : ""}</div>${act ? `<button class="alt" data-act="${esc(act)}">${esc(label)}</button>` : ""}</div>`
const section = (title, rows) => rows.length ? `<div class="section"><h2>${esc(title)}</h2>${rows.join("")}</div>` : ""
const allPages = () => Object.assign({}, pages, ...contributions("pages"))

function paintSettings(main) {
  const sub = state.path.slice(1)
  const page = sub && allPages()[sub]
  if (page) {
    main.innerHTML = `<div class="view settings">${page.html()}</div>`
    page.fill?.(main)
    return
  }
  const shell = drive.hasFiles()
  const pinned = pins()
  const s = [
    section("Drive", [
      row(location.host + BASE, `${Object.keys(owned).length.toLocaleString()} files · ${pretty(Object.values(owned).reduce((n, e) => n + (e.size || 0), 0))}`, "logout", "Log out"),
      row("Passkeys", state.creds ? `${state.creds} on this drive` : "None yet", "enroll", "Add this device"),
      row("Computers", "A code for `past login` on a Mac or a PC, tied to this device's passkey", "computer", "Add a computer"),
      row("Recovery code", "The only way in without a passkey; rotating it voids the old one", "recovery", "New code"),
    ]),
    section("More", Object.entries(allPages()).map(([id, p]) => row(p.title, p.meta?.() ?? "", `page-${id}`, "Open"))),
    ...contributions("settings"),
    section("This device", [
      ...(drive.hasPhotos() ? [
        row("Backup", backup.at ? (backup.left ? `${backup.left} of ${backup.total} photos still to back up` : `Every photo backed up · ${backup.total}`) : "The camera roll into the drive, encrypted", "backup", "Back up now"),
        row("Free up", "Photos safely on the drive leave the phone — verified first, one by one", "freeup", "Free up space"),
      ] : []),
      ...(shell ? [row("Background backup & index", bgOn ? "On: the phone works on the charger, unlocked or not" : "Off: nothing runs unless the app is open", "background", bgOn ? "Turn off" : "Turn on")] : []),
      ...(shell ? [row("Sync folders", "A folder on this device mirrored into the drive", "sync-folder", "Add")] : []),
      row("Offline originals", pinned.length ? `Kept: ${pinned.join(", ")}` : "Files opened here stay on the device; a folder can be kept whole from the search", "clear-data", "Clear"),
    ]),
  ]
  main.innerHTML = `<div class="view settings">${s.join("")}<div id="storage" class="meta"></div></div>`
  navigator.storage?.estimate?.().then((est) => { const el = main.querySelector("#storage"); if (el && est?.usage) el.textContent = `${pretty(est.usage)} of this device's storage in use by Past` }).catch(() => {})
}

register("settings", {
  title: "Settings",
  paint: paintSettings,
  place() { const p = allPages()[state.path.slice(1)]; return p ? esc(p.title) : "" },
  act(act) {
    if (!act.startsWith("page-")) return false
    const id = act.slice(5)
    allPages()[id]?.open?.()
    dispatch({ type: "go", app: "settings", path: `/${id}` })
    return true
  },
})
