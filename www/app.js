import { BASE, drive, gunzip, gzip } from "./drive.js"

export const IMAGE = /\.(jpe?g|png|gif|webp|heic|heif|tiff?|bmp)$/i
export const VIDEO = /\.(mov|mp4|m4v|avi)$/i
const AUDIO = /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i
const PDF = /\.pdf$/i
const TEXT = /\.(txt|md|markdown|json|jsonc|js|mjs|ts|tsx|jsx|css|html|xml|svg|ya?ml|toml|ini|csv|tsv|log|sh|py|rb|go|rs|swift|kt|java|c|h|cc|cpp|hpp)$/i
const bootCode = new URLSearchParams(location.search).get("code")
const bootUrl = location.href // the entry URL, as opened: what an update reloads a ?code= page on (unlock strips the code, a scene its query)
// A ?code= link opens the public demo or a deck scene, never this device's drive: the phone's media stays out of it — the
// worker refuses its writes, and free-up must never trust its entries against the camera roll.
export const showcase = !!bootCode
// Lazy: only the lock/unlock flow needs creds/recovery — never block first paint on it.
const HEALTH = { creds: 0, recovery: false }
const healthReady = fetch(`${BASE}/health`).then((r) => r.json()).then((h) => {
  Object.assign(HEALTH, h)
  state.creds = HEALTH.creds ?? 0
  if (state.session !== "unlocked") render()
}).catch(() => {})

// --- § glue: state, dispatch, render, app registry ---
// Core owns the drive, the file explorer, state + chrome, and only ITERATES `apps`; it never names an optional module.
// An app registration may provide: title, paint(main), place() → header text/html, chrome(hdr) → bool (took the
// header over), act(act, el) → bool (consumed), input(e), escape() → Esc in the app, dismiss() → bool (closed what it
// had over the page: a viewer; Esc first, and the lock), extra() → after every shell paint,
// commands() → search chips (acts of the moment), actions() → every row of Settings and its screens as { name, meta, act, label }: the search finds them under a query,
// settings() → { title, rows } or an array of them for a section of Settings (Drive, Backup, Photos, or its own), panels() → { id: { title, meta(), html(), fill(main), open(), acts } } sections of its Access and History screens,
// footer() → html under the Files root (the drive's gauge), status() → { text, act } of what it still owes, or null (a tap on the gauge's line starts it), warm() → the search is about to open,
// sheet(s) → html for its own sheet kinds, find(id) → its record for an entry, tick(force) → after each sync tick,
// flags() → page-side state the shells honour (publishDisk, with the journal version the File Provider pulls from),
// opening() → the drive is unlocked and its index on the way, opened() → painted and in sync, every path into a drive ends there,
// sidecar(id, bytes, path) → fields to journal beside a put (a thumb's), landed(rec) → a record of this device's just went in,
// preview(root, id, kind) → bool (filled the preview pane of Files for that kind), glyph(row) → svg for a row of Files,
// claims(path) → bool (a folder of Files opens in this app), landing(name, when) → where an upload lands, else Files' own folder,
// lightbox(overlay, id, video, signal) → adds to the viewer; `signal` aborts when it closes,
// giving(put, ids) → seals what it keeps about entries a give link hands over (drive.share `parts`), taking(reader) → keeps it back.
const apps = {}
// A module the page loads after this one (a hosting layer's, never named here) registers the same way.
// The URL names the open app and its path: /photos, /photos/Photos-Pro, /settings/takeout. A refresh of /photos
// never paints Files on the way. A segment no module claims is kept (its module may still be loading) until
// § boot reports every one of them in; `pending` is what the shell paints meanwhile.
const urlApp = () => decodeURIComponent((location.pathname.slice(BASE.length).replace(/\/$/, "") || "/").slice(1))
const routeApp = () => {
  const name = urlApp().split("/")[0]
  return !name || name === "drive" || name === "s" ? "files" : name
}
const routePath = () => { const i = urlApp().indexOf("/"); return routeApp() === "files" || i < 0 ? "/" : urlApp().slice(i) }
function syncUrl() {
  const have = urlApp()
  if (have.startsWith("s/")) return
  const at = !have || have === "files" || have === "drive" ? "" : have
  const want = state.app === "files" ? "" : state.app + (state.path === "/" ? "" : state.path)
  if (at === want) return
  history.pushState(null, "", `${BASE}/${encodeURI(want)}` + location.search + location.hash)
}
export function register(name, app) {
  apps[name] = app
  if (state.app === name) painted.app = ""
  render()
}
export const contributions = (hook, ...args) => Object.values(apps).map((a) => a[hook]?.(...args) ?? "").filter(Boolean) // what every app answers to one hook
// Every module script has run: a URL naming no app is a dead address, and Files answers it.
function settleApps() {
  if (state.app === "files" || apps[state.app]) { render(); return }
  state.app = "files"
  state.path = "/"
  history.replaceState(null, "", `${BASE}/` + location.search + location.hash)
  render()
}
const flags = () => Object.assign({ version: driveVersion }, ...Object.values(apps).map((a) => a.flags?.()))

export const state = {
  session: "locked", // locked | unlocking | code | unlocked
  lockErr: "",
  code: bootCode || "",
  canPasskey: false,
  creds: HEALTH.creds ?? 0,
  app: routeApp(), // the URL names it; its module registers under that name
  path: routePath(),
  sel: "", // selected file id — wide Files preview pane
  pick: null, // long-press selection: Set of keys — a file id ("a" or "a,b": a still with its Live clip), a folder "dir:/path"; null = not selecting
  palette: false,
  pq: null, // in-app header search: null = closed, string = open query
  query: "",
  busy: "",
  entries: {},
  sheet: null, // dialogs: { kind: "share", src, rec? } | { kind: "move" }; an app's own kinds (sheet hook); the rest are pages (Settings)
  past: null, // a read-only view of the drive instead of now: { label, view, commands, acts(id) } — an app sets it (history), the explorer paints it
}

let pending = null
let unlocking = false
let nativeMiss = false
const $app = document.getElementById("app")
export const painted = { shell: "", app: "", path: "", sel: "", pal: null, query: "", entries: null }
window.addEventListener("drive-lock", () => { contributions("dismiss"); dispatch({ type: "session", session: "locked" }) }) // an open video keeps reading otherwise
matchMedia("(min-width: 768px)").addEventListener("change", () => { painted.app = ""; render() }) // phone ↔ wide: columns appear or fold
// What went wrong on this page, kept across reloads and logouts: the last DIAG_MAX errors and boots, with the drive
// they happened on. A shell writes the same lines into its own log (Diag.swift), beside its scene changes and the
// deaths of this process — Settings › Debug reads both.
const DIAG_MAX = 40
export const diag = {
  lines() { try { return JSON.parse(localStorage.diagLog || "[]") } catch { return [] } },
  note(msg) {
    const line = { at: Date.now(), msg: `${BASE || "/"} ${String(msg).slice(0, 400)}` }
    try { localStorage.diagLog = JSON.stringify([...diag.lines().slice(1 - DIAG_MAX), line]) } catch {} // not `drive*`: forget() leaves it
    if (drive.hasFiles()) drive.nativeCall("diagNote", { msg: line.msg }).catch(() => {})
  },
}
addEventListener("error", (e) => diag.note(`error ${e.message || ""} @${(e.filename || "").split("/").pop()}:${e.lineno || 0}`), true)
addEventListener("unhandledrejection", (e) => diag.note(`reject ${e.reason?.stack?.split("\n").slice(0, 2).join(" ") || e.reason?.message || e.reason}`))
// The boot line carries where the time before this script went: the service worker's start, the page's first byte
// (from it or the network), this script's run — a shell's black screen is one of those three.
{
  const nav = performance.getEntriesByType("navigation")[0]
  const s = (ms) => `${(ms / 1000).toFixed(1)} s`
  diag.note(`boot ${nav?.type || "?"}${document.hidden ? " hidden" : ""}${nav ? `: worker ${s(nav.workerStart)} · response ${s(nav.responseStart)} · script ${s(performance.now())}` : ""}`)
}

export function wide() {
  return matchMedia("(min-width: 768px)").matches
}

export function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))
}

export function cancelled(e) {
  const n = e?.name || ""
  const m = String(e?.message || "")
  return n === "NotAllowedError" || n === "AbortError" || /not allowed|abort|cancel|denied/i.test(m)
}

export function dispatch(a) {
  switch (a.type) {
    case "go":
      if (a.app && a.app !== state.app) { state.app = a.app; state.path = "/" } // the path is the app's own: another app starts at its root
      if (a.path != null) state.path = a.path
      state.sel = ""
      state.pick = null
      state.palette = false
      state.sheet = null
      state.pq = null
      break
    case "sheet":
      state.sheet = a.sheet
      state.palette = false
      break
    case "up":
      // Wide Files with a preview open: Back closes the pane first, the columns stay.
      if (state.app === "files" && state.sel && wide()) { state.sel = ""; state.palette = false; break }
      if (state.path !== "/") { // a folder up — or an app's own page back to its root (Settings)
        const p = state.path.split("/").filter(Boolean)
        p.pop()
        state.path = p.length ? "/" + p.join("/") : "/"
      } else if (state.app !== "files") {
        state.app = "files"
        state.path = "/"
      }
      state.sel = ""
      state.pick = null
      state.palette = false
      break
    case "sel":
      // Selecting a file in a shallower column closes the deeper ones: the path becomes its folder.
      if (a.path != null) state.path = a.path
      state.sel = state.sel === a.id ? "" : (a.id || "")
      break
    case "pick":
      // A key toggles; `keys` replaces the set (All / None); the set empties → the mode ends. A new Set each time: painters compare by identity.
      if (a.off) { state.pick = null; break }
      if (a.keys) { state.pick = a.keys.length ? new Set(a.keys) : null; break }
      { const s = new Set(state.pick); s.has(a.key) ? s.delete(a.key) : s.add(a.key); state.pick = s.size ? s : null }
      break
    case "pq":
      state.pq = a.value
      break
    case "palette":
      state.palette = a.open ?? !state.palette
      if (a.query != null) state.query = a.query
      if (!state.palette) state.query = ""
      break
    case "query":
      state.query = a.value
      break
    case "code":
      state.code = a.value
      break
    case "busy":
      state.busy = a.text || ""
      break
    case "entries":
      state.entries = a.entries
      break
    case "session":
      state.session = a.session
      if (a.err != null) state.lockErr = a.err
      if ((a.session === "locked" || a.session === "unlocking") && a.err == null) state.lockErr = ""
      if (a.session === "unlocked") {
        state.lockErr = ""
        state.code = ""
        pending = null
      }
      break
    case "err":
      state.lockErr = a.err || ""
      break
    default:
      return
  }
  if (a.type === "go" || a.type === "up") syncUrl()
  render()
}

export function pretty(n) {
  if (n == null) return "—"
  if (n < 1024) return n + " B"
  if (n < 1048576) return (n / 1024).toFixed(1) + " KB"
  if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB"
  return (n / 1073741824).toFixed(1) + " GB"
}
// The drive in one line, Settings' and the gauge's: what my journal holds — whole gigabytes, a plain count. The box
// holds more (thumbs, journal, index): Members says how much, per drive.
export function driveLine(entries) {
  const n = Object.values(entries).reduce((s, e) => s + (e.size || 0), 0)
  return `${n >= 1073741824 ? `${Math.round(n / 1073741824)} GB` : `${Math.round(n / 1048576)} MB`} · ${Object.keys(entries).length} files`
}

export function tint(id) {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619)
  return (h >>> 0) % 8
}

// Past mark: three triangles, Google Drive palette. Same paths as www/icon.svg and the marketing sprite.
export function slot(n = 56) {
  return `<svg width="${n}" height="${n}" viewBox="0 0 24 24"><path fill="#fbbc04" d="M12 2.2 7.4 10.6h9.2z"/><path fill="#34a853" d="M6.8 11.6 2.2 20h9.2z"/><path fill="#4285f4" d="M17.2 11.6 12.6 20h9.2z"/></svg>`
}

const ICONS = {
  notes: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="5.5" y="3" width="13" height="18" rx="2"/><path d="M8.5 8.5h7M8.5 12h7M8.5 15.5h4.5"/></svg>`,
  music: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M6 16V9M10 16V5.5M14 16V8M18 16V6.5"/></svg>`,
  videos: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3.5" y="5.5" width="17" height="13" rx="2.2"/><path d="M10 9.2v5.6l5-2.8z" fill="currentColor" stroke="none"/></svg>`,
  file: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M7 3.5h7.5L19 8v12.5H7z"/><path d="M14.5 3.5V8H19"/></svg>`,
  folder: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M3.5 7a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.6.8l.9 1.2h6.9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/></svg>`,
  search: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.2"/><path d="M15.2 15.2 20 20"/></svg>`,
  back: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 5 7 12l7.5 7"/></svg>`,
  share: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 15V4M8 8l4-4 4 4"/><path d="M5 13v5.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V13"/></svg>`,
  download: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11M8 11l4 4 4-4"/><path d="M5 15v3.5A1.5 1.5 0 0 0 6.5 20h11a1.5 1.5 0 0 0 1.5-1.5V15"/></svg>`,
  shared: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M3.5 7a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.6.8l.9 1.2h6.9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M12 16.5v-5M9.5 14l2.5-2.5 2.5 2.5" stroke-linecap="round"/></svg>`,
  trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l.8 12.5h9.4L17.5 7M10 10.5v6M14 10.5v6"/></svg>`,
  move: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3.5 7a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.6.8l.9 1.2h6.9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M9 13.5h6M12.5 11l2.5 2.5-2.5 2.5"/></svg>`,
  restore: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 12a7.5 7.5 0 1 1 2.2 5.3"/><path d="M4.5 7v5h5"/></svg>`,
}

export function icon(name) { return ICONS[name] || ICONS.file }

// The search's own hits: where to go (every screen), what to do here and now (quick acts on the folder in view, Upload,
// what runs) — as chips, like the photo search's facets. Everything else is a row of Settings: a query finds those rows.
function paletteHits(query, entries) {
  const q = query.trim().toLowerCase()
  const go = Object.entries(apps)
    .filter(([, a]) => a.title) // command-only modules (shares, members) have no screen to go to
    .map(([name, a]) => ({ name: a.title, app: name }))
    .filter((x) => !q || x.name.toLowerCase().includes(q))
  const files = [] // only under a query: an empty field lists nothing, the folders are a tap away
  if (q) for (const [id, e] of Object.entries(entries)) {
    const path = e.path || ""
    const name = path.split("/").pop() || ""
    if (!path.toLowerCase().includes(q) && !name.toLowerCase().includes(q)) continue
    files.push({ id, path, name, size: e.size })
    if (files.length >= 100) break // a screenful and more; the pane scrolls, a narrower word finds the rest
  }
  // Three kinds, in the order a hand reaches for them: what applies to the folder in view, where to go, then what
  // the drive can do anywhere. The folder is named once, in the facet's title; its acts are bare verbs.
  const here = state.app === "files" && state.path !== "/" ? state.path.split("/").pop() : ""
  const byName = (x) => !q || x.name.toLowerCase().includes(q)
  const mine = drive.link || state.past || !here ? [] : [
    ...(readOnlyAt(state.path) ? [] : [{ name: "Share", act: "share-folder" }, { name: "Delete", act: "rm-folder" }]),
    pins().includes(state.path) ? { name: "Stop keeping offline", act: "unpin" } : { name: "Keep offline", act: "pin" },
  ].filter(byName)
  // A Settings row as a chip: its name when the button only opens it, else name · button ("Trash · Empty trash").
  const rows = q ? Object.values(apps).flatMap((a) => a.actions?.() ?? []) : []
  const cmds = drive.link ? [] : state.past ? state.past.commands.filter(byName) : [
    ...[{ name: "Upload", act: "upload" }, ...Object.values(apps).flatMap((a) => a.commands?.() ?? [])].filter(byName),
    ...rows.filter((x) => `${x.name} ${x.label} ${x.meta}`.toLowerCase().includes(q)).map((x) => ({ name: x.label === "Open" ? x.name : `${x.name} · ${x.label}`, act: x.act })),
  ]
  return { go, files, cmds, mine, here }
}

export function render() {
  if (state.session !== "unlocked") {
    paintLock()
    return
  }
  paintShell()
}

function paintLock() {
  painted.shell = "lock"
  painted.app = ""
  $app.className = "root"
  // An unlock under way that needs no one (the shell's keychain, a passkey enrolled here, a ?code= link): nothing yet,
  // the page's own background, as the launch screen was. The lock and its buttons only once it did not open.
  if (state.session === "unlocking") { $app.innerHTML = `<div class="lock"></div>`; return }
  const code = state.session === "code"
  $app.innerHTML = `<div class="lock">
    ${slot()}
    <div class="name">Past</div>
    ${drive.link ? "" : `<button class="who" data-act="switch-drive">${esc(location.host + BASE)}</button>`}
    ${state.lockErr ? `<div class="err">${esc(state.lockErr)}</div>` : ""}
    ${drive.link
    ? code ? `<input class="field" type="password" autocomplete="off" placeholder="password" />
      <button class="go" data-act="link-pw">Open</button>` : ""
    : code ? `<input class="field" type="password" autocomplete="off" placeholder="xxxx-xxxx-…" value="${esc(state.code)}" />
      <button class="go" data-act="recover">Unlock</button>
      <button class="alt" data-act="back-lock">Back</button>`
    : `<button class="go" data-act="unlock">Unlock</button>
      <button class="alt" data-act="code">Recovery code</button>`}
  </div>`
  const field = $app.querySelector("input.field")
  if (field && !framed) { // a framed app never grabs focus: the browser would scroll the page to center the frame
    field.focus()
    field.selectionStart = field.value.length
  }
}

function paintShell() {
  if (painted.shell !== "main") {
    $app.className = "root"
    painted.shell = "main"
    painted.app = ""
    painted.path = ""
    painted.pal = null
    $app.innerHTML = `${state.busy ? `<div class="busy">${esc(state.busy)}</div>` : `<div class="busy" hidden></div>`}
      <div class="hdr"></div>
      <div class="body" id="main"></div>
      <div id="overlay"></div>
      <div id="sheet"></div>`
  }
  $app.classList.toggle("picking", !!state.pick)
  const busy = $app.querySelector(".busy")
  if (state.busy) { busy.hidden = false; busy.textContent = state.busy }
  else busy.hidden = true

  paintChrome($app.querySelector(".hdr"))
  const main = $app.querySelector("#main")
  const paint = apps[state.app]?.paint ?? (state.app === "files" ? paintFiles : null)
  if (painted.app !== state.app || !paint || painted.path !== state.path || painted.sel !== state.sel || painted.entries !== state.entries) {
    painted.app = paint ? state.app : ""
    painted.path = state.path
    painted.sel = state.sel
    painted.entries = state.entries
    // No module under this name yet: its script is still loading (settleApps decides when it never comes).
    if (paint) paint(main)
    else main.innerHTML = `<div class="view" role="status"></div>`
  }
  paintPicks()
  paintPalette($app.querySelector("#overlay"))
  paintSheet($app.querySelector("#sheet"))
  for (const a of Object.values(apps)) a.extra?.()
}

// The header: Back, app + place, Search. Share lives in the palette.
// The search bar: the field between its glyph and ✕ (clears, shown with text) + Cancel (leaves). `cls` names the field, `off`/`clear` the acts.
export const searchBar = (cls, value, placeholder, off, clear) => `<div class="bar">${icon("search")}<input class="${cls}" type="search" placeholder="${placeholder}" autocomplete="off" value="${esc(value)}" /><span class="n"></span><button class="ghost clear" data-act="${clear}" aria-label="Clear">✕</button><button class="cancel" data-act="${off}">Cancel</button></div>`
// Selecting: ✕ leaves, All / None takes or drops everything on the screen, the count is the title, the acts on the right —
// what applies to every picked item at once. The Trash restores or deletes for good; anywhere else shares, moves, trashes.
function paintChrome(hdr) {
  if (state.pick) {
    hdr.className = "hdr"
    const all = pickAllKeys()
    const more = !all.every((k) => state.pick.has(k)) // All only while it would take something; ✕ is how everything is dropped
    const acts = inTrash()
      ? `<button class="ghost" data-act="pick-restore" aria-label="Restore">${icon("restore")}</button><button class="ghost" data-act="pick-purge" aria-label="Delete permanently">${icon("trash")}</button>`
      : `<button class="ghost" data-act="pick-share" aria-label="Share">${icon("share")}</button><button class="ghost" data-act="pick-move" aria-label="Move">${icon("move")}</button><button class="ghost" data-act="pick-rm" aria-label="Delete">${icon("trash")}</button>`
    hdr.innerHTML = `<div class="acts"><button class="ghost" data-act="pick-off" aria-label="Done">✕</button>${more ? `<button class="txt" data-act="pick-all">All</button>` : ""}</div><div class="ttl"><span class="app">${state.pick.size} selected</span></div><div class="acts">${acts}</div>`
    return
  }
  if (apps[state.app]?.chrome?.(hdr)) return
  hdr.className = "hdr"
  if (state.palette) { // open: the field covers the header, the hits fill the pane below (paintPalette)
    if (hdr.querySelector(".q")) return
    hdr.innerHTML = searchBar("q", state.query, "Search", "palette-off", "palette-clear")
    if (!framed || deckQ.get("scene") === "search") hdr.querySelector(".q")?.focus({ preventScroll: true }) // a deck frame never grabs focus (the keys belong to the deck) — except a search scene, whose point is the field
    return
  }
  const back = state.app !== "files" || state.path !== "/" || !!(state.sel && wide())
  const place = apps[state.app]?.place?.() ?? ""
  hdr.innerHTML = `
    <button class="ghost" data-act="up">${back ? icon("back") : slot(20)}</button>
    <div class="ttl">
      <span class="app">${esc(apps[state.app]?.title ?? "Past")}</span>
      <span class="place">${place}</span>
    </div>
    <div class="acts"><button class="ghost" data-act="search" aria-label="Search">${icon("search")}</button></div>`
}
// The picked rows and tiles wear their mark: set on the painted DOM here, and by rowHTML/tileHTML on what is painted
// later (the gallery's virtual grid rebuilds tiles as it scrolls).
export const picked = (key) => !!state.pick?.has(key)
function paintPicks() {
  for (const el of $app.querySelectorAll("[data-key]")) el.classList.toggle("picked", picked(el.dataset.key))
}

// The search pane: the field in the header, what it finds under it (an app's own search wears the same surface).
// Chips for the screens and the acts, rows for the files a query names.
function paintPalette(overlay) {
  if (!state.palette) {
    if (painted.pal) { overlay.innerHTML = ""; painted.pal = false; painted.query = "" }
    return
  }
  const h = paletteHits(state.query, state.entries)
  const chips = (title, rows) => rows.length ? `<div class="facet"><div class="meta">${title}</div><div class="chips">${rows.map((x) => `<button class="chip" data-act="${esc(x.act ?? "go")}"${x.app ? ` data-app="${esc(x.app)}"` : ""}>${esc(x.name)}${x.n ? ` <span>${x.n}</span>` : ""}</button>`).join("")}</div></div>` : ""
  const hits = `<div class="facets">${chips(h.here ? `In ${esc(h.here)} · Folder actions` : "", h.mine)}${h.mine.length ? `<hr>` : ""}${chips("Go to", h.go)}${chips("Do", h.cmds)}</div>
    ${h.files.length ? `<div class="grp">Files</div>` : ""}
    ${h.files.map((f) => `<button class="hit" data-act="open-file" data-id="${esc(f.id)}" data-name="${esc(f.name)}"><span>${esc(f.name)}<span class="in">${f.path.split("/").slice(1, -1).map(esc).join(`<span class="sep">›</span>`)}</span></span><span class="k">${pretty(f.size)}</span></button>`).join("")}`
  const n = overlay.parentNode.querySelector(".hdr .bar .n")
  if (n) n.textContent = state.query.trim() ? String(h.files.length + h.cmds.length + h.mine.length + h.go.length) : "" // the count rides the field, beside ✕
  if (painted.pal && overlay.querySelector(".searchpane")) {
    overlay.querySelector(".hits").innerHTML = hits.trim()
    painted.query = state.query
    return
  }
  painted.pal = true
  painted.query = state.query
  overlay.innerHTML = `<div class="view searchpane"><div class="hits">${hits.trim()}</div></div>`
}

// --- § services: session, thumbs, sync, backup — shared by every app ---

async function doUnlock(auto = false) {
  if (unlocking) return
  unlocking = true
  catchup.unlockAt = performance.now()
  dispatch({ type: "err", err: "" })
  pending = null
  try {
    if (drive.hasFiles() && !nativeMiss) { // the device code opens the drive on its own: no round trip before Face ID
      try {
        if (await drive.nativeUnlock()) {
          await finishUnlock()
          return
        }
        nativeMiss = true
      } catch (e) {
        if (cancelled(e)) return
        nativeMiss = true
      }
      if (auto) return
    }
    await healthReady // create-vs-unlock branches on creds/recovery
    await passkeyReady
    if (!state.canPasskey) {
      if (!auto) dispatch({ type: "session", session: "code" })
      return
    }
    if (state.creds || drive.credId()) { // offline, /health is silent: a passkey enrolled here still opens the local envelope
      try {
        await drive.unlock()
        await finishUnlock()
        return
      } catch (e) {
        if (cancelled(e) || auto) return
        if (e?.needRecovery && e.cred) {
          pending = { cred: e.cred, prf: e.prf, existing: true }
          dispatch({ type: "session", session: "code" })
          return
        }
        dispatch({ type: "session", session: "code", err: e.message || "" })
        return
      }
    }
    if (auto) return
    try {
      const first = !state.creds && !HEALTH.recovery
      const { cred, prf } = await drive.createCredential(first ? "create" : "enroll")
      if (first) {
        await drive.registerWith(cred, prf, model)
        state.creds++
        await finishUnlock()
        // The one moment the owner is surely here: the paper code, before anything else. Palette → Recovery code rotates it later.
        try { alert(`Your recovery code — the only way in from a device without this passkey. Keep it somewhere safe:\n\n${await drive.makeRecovery("paper")}`) } catch (e) { alert(e.message) }
        return
      }
      pending = { cred, prf, existing: false }
      dispatch({ type: "session", session: "code" })
    } catch (e) {
      if (cancelled(e)) return
      if (e?.name === "InvalidStateError") {
        try {
          await drive.unlock()
          await finishUnlock()
          return
        } catch (e2) {
          if (cancelled(e2)) return
          if (e2?.needRecovery && e2.cred) {
            pending = { cred: e2.cred, prf: e2.prf, existing: true }
            dispatch({ type: "session", session: "code" })
            return
          }
        }
      }
      dispatch({ type: "session", session: "code", err: /already set up/i.test(String(e?.message)) ? "" : (e.message || "") })
    }
  } finally {
    unlocking = false
    if (auto && state.session === "unlocking") dispatch({ type: "session", session: "locked" }) // it did not open on its own: the lock, buttons and all
  }
}

async function doRecover() {
  const field = $app.querySelector("input.field")
  if (field) state.code = field.value
  if (!state.code) return
  catchup.unlockAt = performance.now()
  dispatch({ type: "err", err: "" })
  try {
    await drive.recover(state.code)
    if (!pending?.cred) offerEnroll = true
    if (pending?.cred) {
      if (pending.existing) await drive.sealCurrent(pending.prf)
      else {
        await drive.enrollWith(pending.cred, pending.prf, model)
        state.creds++
      }
    }
    await finishUnlock()
  } catch (e) { dispatch({ type: "session", session: "code", err: e.message }) }
}

// Recovery-code unlock on a device without its own registered passkey: offer to enroll one now.
let offerEnroll = false
async function offerPasskey() {
  try {
    await passkeyReady
    if (!state.canPasskey) return
    const mine = drive.credId()
    if (mine && (await drive.creds()).some((c) => c.id === mine)) return
    if (!confirm("Add a passkey on this device?")) return
    await drive.enroll(model)
    state.creds++
    await ensureDevice()
    render()
  } catch (e) { if (!cancelled(e)) alert(e.message) }
}

async function finishUnlock() {
  pending = null
  state.code = ""
  state.lockErr = ""
  state.session = "unlocked"
  state.busy = "Loading…"
  catchup.sessionAt = performance.now()
  render()
  try { await boot() } catch {} // offline: the cached paint stands; `wake` signs in for real when the network is back
  finally { state.busy = ""; render() }
  if (catchup.paintAt) diag.note(openedText())
  setTimeout(() => syncTick(), 1000) // first sync + unattended backup right after the first paint, not at the first 15 s tick
  // Not unlocked via Face ID: rotate this device's quick-unlock code (keychain), then republish with it.
  drive.nativeProvision().then(publish).catch(() => {})
  if (offerEnroll) { offerEnroll = false; void offerPasskey() }
}
// The shells' replica of the drive (the File Provider, the Files extension): what is painted, what is gone, and the page-side flags.
export const publish = () => drive.publishDisk?.(owned, tombstones, flags())?.catch(() => {})

// The boot index is one more sealed store (drive.sealed, OPFS): a file per account, no Cache API before the paint —
// WebKit opens that by loading the record index of every store in the origin, 10 s on an iPhone when 14k thumbs lived there.
const indexStore = () => drive.sealed("drv-index")
async function boot() {
  for (const k of Object.keys(localStorage)) if (k.startsWith("driveIndex")) localStorage.removeItem(k) // pre-Cache-API home: WebKit's 5MB quota froze big indexes stale
  let cached = null, sealedIndex = null
  try { sealedIndex = await (await indexStore())?.match("index") } catch {}
  catchup.decryptAt = performance.now()
  try { if (sealedIndex) cached = JSON.parse(new TextDecoder().decode(await gunzip(sealedIndex))) } catch {} // gzipped like .index: a 30k-entry index is 5 MB, not 20
  catchup.cacheAt = performance.now()
  catchup.cached = !!cached?.entries
  contributions("opening")
  // The device cache paints at once and the busy pill goes; the store's newest records repaint it before any
  // index download; without a cache, the index once it is in. Its own map: the replay mutates the store's, and
  // photos() caches by identity. The store's own replay follows and repaints only when it says otherwise.
  let painted = ""
  const res = await drive.loadDrive((view) => {
    trash = view.trash
    painted = view.version
    state.busy = ""
    adopt({ ...view.entries })
    performance.mark(cached?.entries ? "boot:cache-paint" : "boot:index-paint")
    catchup.paintAt ||= performance.now()
  }, cached)
  driveVersion = res.version
  tombstones = res.tomb
  shares = res.shares
  trash = res.trash
  devices = res.devices
  maintAt = res.maintAt
  // Same (non-empty) version as painted: keep object identity (thumb blob URLs live on).
  adopt(painted && painted === res.version ? owned : res.entries)
  void saveIndex(owned, res.version)
  publish()
  // Compact when the delta grew, and at least once a day: that run snapshots and retires. From the store's own replay,
  // never from the cache: a young cache paints and runs the session (loadDrive), but what rewrites .index rereads it.
  if (!res.hadIndex || res.delta >= 50 || maintAt !== new Date().toISOString().slice(0, 10)) {
    (res.fromCache ? drive.loadDrive(null) : Promise.resolve(res))
      .then((truth) => drive.compact({ entries: truth.entries, tomb: truth.tomb, shares: truth.shares, trash: truth.trash, devices: truth.devices, maintAt: truth.maintAt }, truth.version))
      .then(() => { maintAt = new Date().toISOString().slice(0, 10) }, () => {})
  }
  ensureDevice().catch(() => {}) // offline: the record waits in the queue like any write
  if (Object.values(shares).some((s) => s.op === "follow")) await mountFollows()
  contributions("opened") // every path into a drive ends here: a restored session warms like a fresh unlock
  // Other accounts' stores go, the pre-sealed ones once, and every Cache API store that is not this account's originals
  // or write queue — thumbs and the seek index moved to OPFS (drive.sealed), and a store of 14k stale records would keep
  // the Cache API slow to open. Last and unawaited: opening it is the slow part on a phone, and nothing here waits on it.
  void (async () => {
    const fp = await drive.fingerprint()
    if (!localStorage.driveSealed) { for (const k of await caches.keys()) if (k.startsWith("drv-")) await caches.delete(k); localStorage.driveSealed = "1" } // pre-sealed caches held clear thumbs and index
    for (const k of await caches.keys()) if (k.startsWith("drv-") && k !== `drv-data-${fp}` && k !== `drv-queue-${fp}`) caches.delete(k)
    const root = await navigator.storage.getDirectory()
    for await (const name of root.keys()) if ((name.startsWith("drv-") && !name.endsWith(`-${fp}`)) || name.startsWith("index-")) root.removeEntry(name, { recursive: true }).catch(() => {}) // index-*: one build's home for the boot index
  })().catch(() => {})
}

// Share link reader: the fragment key opens the manifest; the app paints it read-only.
async function bootLink(sid, password = "") {
  const m = await drive.openShare(sid, location.hash.slice(1), password)
  state.session = "unlocked"
  state.entries = m.files
  render()
}

// --- § sharing UI: one sheet to create a link (expiry, password), one to list links + follow ---

export function shareName(s) {
  if (s.op === "follow") return s.name
  if (s.src.prefix) return s.src.prefix.split("/").pop()
  const one = s.src.ids.length === 1 && owned[s.src.ids[0]]
  return one ? one.path.split("/").pop() : `${s.src.ids.length} files`
}

export function ago(t) {
  const m = Math.round((Date.now() - t) / 60000)
  return m < 2 ? "just now" : m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} days ago`
}

function shareMeta(s) {
  const exp = s.exp ? (s.exp < Date.now() ? "expired" : `until ${new Date(s.exp).toISOString().slice(0, 10)}`) : "no expiry"
  return `${exp}${s.uses ? ` · ${s.uses === 1 ? "one device" : `${s.uses} devices`}` : ""}${s.pw ? " · password" : ""}`
}

function sheetHTML(s) {
  for (const a of Object.values(apps)) { const h = a.sheet?.(s); if (h) return h }
  if (s.kind === "share" && !s.rec) {
    return `<h2>Share ${esc(shareName(s))}</h2>
      <label class="row"><span class="meta">Expires</span>
        <select id="sh-exp"><option value="">Never</option><option value="7">In 7 days</option><option value="30">In 30 days</option><option value="90">In 90 days</option></select></label>
      <label class="row"><span class="meta">Opens on</span>
        <select id="sh-uses"><option value="">Any device</option><option value="1">One device</option><option value="3">3 devices</option><option value="10">10 devices</option></select></label>
      <label class="row"><span class="meta">Password</span><input id="sh-pw" type="password" autocomplete="new-password" placeholder="optional" /></label>
      <div class="row"><button class="go" data-act="share-create">Create link</button><button class="alt" data-act="sheet-off">Cancel</button></div>`
  }
  if (s.kind === "share") {
    return `<h2>${esc(shareName(s.rec))}</h2>
      <input id="sh-url" readonly value="${esc(drive.shareUrl(s.rec))}" />
      <div class="meta">${shareMeta(s.rec)}</div>
      <div class="row"><button class="go" data-act="share-copy">Copy</button>${navigator.share ? `<button class="go" data-act="share-native">Share…</button>` : ""}<button class="alt" data-act="sheet-off">Done</button></div>`
  }
  if (s.kind === "move") { // every folder of the drive but the ones on the move (and what is under them); a tap is the move
    const moving = pickPaths().filter((p) => state.pick.has(`dir:${p}`))
    const inside = (p) => moving.some((m) => p === m || p.startsWith(m + "/"))
    const dirs = new Set(["/"])
    for (const e of Object.values(owned)) { const segs = e.path.split("/").slice(1, -1); let acc = ""; for (const seg of segs) { acc += "/" + seg; dirs.add(acc) } }
    const rows = [...dirs].filter((p) => !inside(p) && !(state.app === "files" && p === state.path)).sort()
    return `<h2>Move ${state.pick.size === 1 ? esc(pickPaths()[0].split("/").pop()) : `${state.pick.size} items`} to</h2>
      ${rows.map((p) => `<button class="row" data-act="move-to" data-path="${esc(p)}">${icon("folder")}<div class="body"><div class="name">${esc(p === "/" ? crumbs("/")[0].name : p.split("/").pop())}</div>${p === "/" ? "" : `<div class="meta">${esc(p)}</div>`}</div></button>`).join("")}
      <div class="row"><button class="alt" data-act="sheet-off">Cancel</button></div>`
  }
  return ""
}

function paintSheet(root) {
  if (painted.sheet === state.sheet) return
  painted.sheet = state.sheet
  if (!state.sheet) { root.innerHTML = ""; return }
  root.innerHTML = `<div class="scrim" data-act="sheet-off"></div><div class="sheet">${sheetHTML(state.sheet)}</div>`
}

// Settings panels the core owns, sections of the Access screen: the drive's links and its devices. Each is an id →
// { title, meta(), html() of its rows, fill(main), open(), acts() }.
const panels = {
  shares: {
    title: "Shares",
    meta: () => { const n = Object.keys(shares).length; return n ? `${n} link${n === 1 ? "" : "s"}` : "Links you made or follow" },
    html() {
      const rows = Object.entries(shares).map(([key, r]) => r.op === "follow"
        ? `<div class="row">${icon("shared")}<div class="body"><div class="name">${esc(r.name)}</div><div class="meta">followed · ${esc(new URL(r.host).host)}</div></div>
            <button class="alt" data-act="go-path" data-path="/Shared">Open</button><button class="alt" data-act="unshare" data-key="${esc(key)}">Unfollow</button></div>`
        : `<div class="row">${icon("share")}<div class="body"><div class="name">${esc(shareName(r))}</div><div class="meta" data-stats="${esc(r.sid)}">${shareMeta(r)}</div></div>
            <button class="alt" data-act="share-open" data-sid="${esc(r.sid)}">Link</button><button class="alt" data-act="unshare" data-key="${esc(key)}">Delete</button></div>`)
      return `${rows.join("") || `<div class="row"><div class="meta">None yet · share from Search or a preview</div></div>`}
        <div class="row"><input id="sh-follow" placeholder="Paste a link to follow" /><input id="sh-follow-pw" type="password" autocomplete="off" placeholder="Password" /><button class="go" data-act="follow-go">Follow</button></div>`
    },
    open() { shareStats = new Map() },
    fill(main) { fillShareStats(main) },
  },
  // Every device that wrote, by its name, with the passkey it holds — revoked together with its quick-unlock code; the
  // ways in no device stands for (a `past login` code, a passkey nothing wrote with); and how to add one (`acts`, rows
  // the search finds too). `creds` comes from the authorizer on entry; the devices are the journal's.
  devices: {
    title: "Devices",
    meta: () => { const n = Object.keys(devices).length; return n ? `${n} device${n === 1 ? "" : "s"}` : "Phones, computers, passkeys, codes" },
    open() { fillCreds() },
    acts: () => [
      { name: "Add this device", meta: state.creds ? `${state.creds} passkey${state.creds === 1 ? "" : "s"} on the drive` : "No passkey yet", act: "enroll", label: "Add" },
      { name: "Add a computer", meta: "A code for `past login`", act: "computer", label: "Add" },
      { name: "Recovery code", meta: "A new one voids the old", act: "recovery", label: "New code" },
    ],
    html() {
      const me = drive.deviceId()
      const files = {}
      for (const e of Object.values(owned)) if (e.by) files[e.by] = (files[e.by] || 0) + 1
      const held = new Set(Object.values(devices).map((d) => d.cred)) // the passkeys a device row stands for
      const labelOf = (id) => creds?.find((c) => c.id === id)?.label
      const revoke = (id, dev = "") => id && id !== drive.credId() ? `<button class="alt" data-act="cred-revoke" data-id="${esc(id)}"${dev ? ` data-dev="${esc(dev)}"` : ""}>Revoke</button>` : ""
      const row = (name, meta, ...buttons) => `<div class="row"><div class="body"><div class="name">${esc(name)}</div><div class="meta">${esc(meta)}</div></div>${buttons.join("")}</div>`
      const rows = Object.entries(devices).sort((a, b) => b[1].seen - a[1].seen).map(([id, d]) => {
        const key = d.cred && labelOf(d.cred) // its passkey, still on the drive; else its quick-unlock code alone (a shell that declined the passkey)
        const code = !key && creds?.some((c) => c.id === `code:device-${id}`) ? `code:device-${id}` : ""
        // This device's row: nothing. Another's with a credential of its own: Revoke, and the row goes with it. Anything
        // else — nothing left to revoke (opened by the recovery code, its passkey revoked), or a stale twin of this
        // browser holding this very passkey (a device id lost to a cleared profile) — Forget drops the row.
        const cred = key ? d.cred : code
        const act = id === me ? "" : cred && cred !== drive.credId() ? revoke(cred, id) : `<button class="alt" data-act="device-forget" data-id="${esc(id)}">Forget</button>`
        return row(deviceName(id), [d.name ? d.model : "", id === me ? "this device" : "", `${files[id] || 0} files`, d.seen ? pastLabel(d.seen) : "", key ? `passkey ${key}` : code ? "quick unlock" : ""].filter(Boolean).join(" · "), `<button class="alt" data-act="device-rename" data-id="${esc(id)}">Rename</button>`, act)
      })
      // A quick-unlock code goes with its passkey and the recovery code has its row under Add: neither is listed; the
      // codes of devices gone from the journal stand as one row.
      const gone = goneCodes()
      const stray = (creds ?? []).filter((c) => c.passkey ? !held.has(c.id) : c.label.startsWith("cli-"))
      const strayRows = stray.map((c) => row(c.passkey ? c.label : c.label.slice(4), [c.passkey ? "passkey" : "past login", pastLabel(c.at), c.for ? `via ${labelOf(c.for) ?? "a passkey"}` : ""].filter(Boolean).join(" · "), revoke(c.id)))
      const goneRow = gone.length ? row("Gone devices", `${gone.length} quick-unlock code${gone.length === 1 ? "" : "s"} · last ${pastLabel(Math.max(...gone.map((c) => c.at)))}`, `<button class="alt" data-act="cred-revoke-gone">Revoke all</button>`) : ""
      return [...rows, ...strayRows, goneRow].join("") + panels.devices.acts().map((r) => row(r.name, r.meta, `<button class="alt" data-act="${r.act}">${r.label}</button>`)).join("")
    },
    fill() { if (!creds) fillCreds() },
  },
}
let creds = null // GET /creds as of the last visit to Devices: { id, label, at, passkey, for? }
async function fillCreds() {
  try { creds = await drive.creds() } catch (e) { creds = []; alert(e.message) }
  if (state.path === "/access") { painted.app = ""; render() }
}
async function doRenameDevice(id) {
  const d = devices[id] ?? {}
  const name = prompt("Name of this device", deviceName(id))?.trim()
  if (name == null || name === (d.name ?? "")) return
  const rec = { op: "meta", d: { [id]: { ...(d.model ? { model: d.model } : {}), ...(d.cred ? { cred: d.cred } : {}), ...(name ? { name } : {}) } } }
  await drive.journal(rec)
  applyRec(owned, rec)
  painted.app = ""; render()
}
// A passkey takes its codes along; a code goes alone. The row's own session cannot be revoked (409): rotate instead.
// A device's credential goes with its row (`dev`): a device that opens again journals itself back (ensureDevice).
async function doRevokeCred(id, dev = "") {
  const c = creds?.find((c) => c.id === id)
  if (!confirm(`Revoke ${c?.label ?? id}? ${c?.passkey ? "Its quick-unlock codes go with it; that device asks for another passkey or the recovery code." : "That computer or device asks for another code."}`)) return
  await drive.revoke(id)
  creds = await drive.creds()
  state.creds = creds.filter((c) => c.passkey).length
  if (dev) await forgetDevice(dev)
  painted.app = ""; render()
}
async function forgetDevice(id) {
  const rec = { op: "meta", d: { [id]: null } }
  await drive.journal(rec)
  applyRec(owned, rec)
}
// The quick-unlock codes of devices the journal does not list (a shell provisioned one — nativeProvision — and its
// meta row never landed), with no passkey to go with (`for` empty: unlocked by code, not passkey): nothing else revokes
// them. Never this session's: this device is journaled on every open (ensureDevice).
const goneCodes = () => (creds ?? []).filter((c) => !c.passkey && c.label.startsWith("device-") && !devices[c.label.slice(7)] && !(c.for && creds.some((k) => k.id === c.for)))
async function doRevokeGone() {
  const ids = goneCodes().map((c) => c.id)
  if (!confirm(`Revoke ${ids.length} quick-unlock code${ids.length === 1 ? "" : "s"} of devices this drive no longer lists?`)) return
  const failed = []
  for (const id of ids) await drive.revoke(id).catch((e) => failed.push(e?.message || String(e)))
  creds = await drive.creds()
  painted.app = ""; render()
  if (failed.length) alert(`${failed.length} not revoked: ${failed[0]}`)
}

export function pastLabel(at) {
  return new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}
const timeLabel = (at) => new Date(at).toLocaleTimeString(undefined, { timeStyle: "short" })
export const timeSpan = (a, b) => { const x = timeLabel(a), y = timeLabel(b); return x === y ? x : `${x}–${y}` }
// Items in time order by their day (local), newest day first: the label (Today, Yesterday, the date), the items, the
// span of their times. Activity's records and Debug's log lines fold this way.
export function byDay(items, at) {
  const dayOf = (t) => new Date(t).setHours(0, 0, 0, 0), today = dayOf(Date.now())
  const m = new Map()
  for (const it of items) { const d = dayOf(at(it)); m.has(d) ? m.get(d).push(it) : m.set(d, [it]) }
  return [...m].sort((a, b) => b[0] - a[0]).map(([day, items]) => ({
    day, items, span: timeSpan(at(items[0]), at(items[items.length - 1])),
    label: day === today ? "Today" : day === dayOf(today - 1) ? "Yesterday" : new Date(day).toLocaleDateString(undefined, { dateStyle: "medium" }),
  }))
}

// Access trace per link, from the authorizer: visits (opens), devices, last seen. Read once per visit to Access (the
// screen repaints as creds and members land): `open` clears, repaints reuse.
let shareStats = new Map() // sid → the line, or the error
async function fillShareStats(root) {
  for (const el of root.querySelectorAll("[data-stats]")) {
    const sid = el.dataset.stats
    if (!shareStats.has(sid)) {
      try {
        const st = await drive.api(`/share?id=${sid}`)
        const devices = st.uses ? `${st.used} of ${st.uses} device${st.uses === 1 ? "" : "s"}` : `${st.devices} device${st.devices === 1 ? "" : "s"}`
        shareStats.set(sid, ` · ${st.visits} visit${st.visits === 1 ? "" : "s"} · ${devices}${st.last ? ` · ${ago(st.last)}` : ""}`)
      } catch (e) { shareStats.set(sid, e.status === 404 ? "missing on the authorizer" : "") }
    }
    const s = shareStats.get(sid)
    if (el.isConnected) { if (s.startsWith(" · ")) el.textContent += s; else if (s) el.textContent = s }
  }
}

async function doShare(src, opts) {
  dispatch({ type: "busy", text: "Sharing…" })
  try {
    const rec = await drive.share(src, opts, owned)
    applyRec(owned, rec)
    dispatch({ type: "sheet", sheet: { kind: "share", src, rec } })
  } catch (e) { alert(e.message) }
  finally { dispatch({ type: "busy", text: "" }) }
}

async function doUnshare(key) {
  const s = shares[key]
  try {
    if (s.op === "follow") await drive.journal({ op: "unfollow", sid: s.sid })
    else await drive.unshare(s.sid, s.parts)
    applyRec(owned, { op: s.op === "follow" ? "unfollow" : "unshare", sid: s.sid })
    await mountFollows()
    painted.app = ""; render()
  } catch (e) { alert(e.message) }
}

async function doFollow(url, password) {
  dispatch({ type: "busy", text: "Following…" })
  try {
    const rec = await drive.followLink(url.trim(), password)
    await drive.journal(rec)
    applyRec(owned, rec)
    await mountFollows()
    dispatch({ type: "go", app: "files", path: "/Shared" })
  } catch (e) { alert(e.message) }
  finally { dispatch({ type: "busy", text: "" }) }
}

async function upload(event) {
  const files = [...event.target.files]
  event.target.value = ""
  if (!files.length) return
  let n = 0
  const linked = []
  if (readOnlyAt(state.path)) { alert("Shared folders are read-only"); return }
  for (const f of files) {
    dispatch({ type: "busy", text: `Encrypting ${++n}/${files.length}` })
    try {
      const bytes = new Uint8Array(await f.arrayBuffer())
      const h = drive.hash(bytes)
      const when = f.lastModified || Date.now()
      // Where it lands: an app's own rule (the gallery for a picture), else the folder in view.
      const path = contributions("landing", f.name, when)[0] || `${state.path === "/" ? "" : state.path.replace(/\/$/, "")}/${f.name}`
      const twin = Object.values(owned).find((e) => e.size === bytes.length && e.h === h)
      if (twin?.path === path) continue
      let rec
      if (twin) { rec = drive.linkRec(twin, path, when); await drive.journal(rec); linked.push(`${path} = ${twin.path}`) }
      else rec = await saveObject(bytes, path, when, h)
      const entries = { ...owned }
      applyRec(entries, rec)
      adopt(entries)
    } catch (e) { alert(`${f.name}: ${e.message}`); break }
  }
  dispatch({ type: "busy", text: "" })
  if (linked.length) alert(`Same bytes already on the drive, linked without upload:\n${linked.join("\n")}`)
}
// This device's catch-up since the drive opened, for Settings › Debug › Timings: the open in phases (unlock → session →
// cache decrypt → parse → paint → journal), the thumbs fetched (counted where they land), the originals read (wire
// bytes, from resource timing: the same origin tells transferSize), and what the mint made of them (media.js). RAM only.
export const catchup = { unlockAt: 0, sessionAt: 0, decryptAt: 0, cacheAt: 0, cached: false, paintAt: 0, fetch: { at: 0, end: 0, n: 0, bytes: 0 }, originals: { n: 0, bytes: 0 }, make: { at: 0, end: 0, made: 0, failed: 0 } }
export const clock = (ms) => ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)}`
// "Opened in 5.1 s: unlock 0.3 s · decrypt 4.0 s · parse 0.2 s · paint 0.1 s · journal 3.9 s" — the row and the log.
export function openedText() {
  const c = catchup
  if (!c.paintAt) return ""
  const phases = [["unlock", c.unlockAt, c.sessionAt], [c.cached ? "decrypt" : "no cache", c.sessionAt, c.decryptAt], ...(c.cached ? [["parse", c.decryptAt, c.cacheAt]] : []), ["paint", c.cacheAt, c.paintAt], ["journal", c.paintAt, c.fetch.at]].filter(([, a, b]) => a && b)
  return `Opened in ${clock(c.paintAt - c.unlockAt)}: ${phases.map(([n, a, b]) => `${n} ${clock(b - a)}`).join(" · ")}`
}
new PerformanceObserver((l) => {
  for (const e of l.getEntries()) if (e.name.includes(`${BASE}/o/o/`)) { catchup.originals.n++; catchup.originals.bytes += e.transferSize }
}).observe({ type: "resource" })

// --- sync: poll the journal so every device converges; the apps back up the camera roll and synced folders ---

let driveVersion = null // journal keys sort by time; set by boot()
export let tombstones = {} // path → deleted-at ms, replayed from the journal; mirrors skip resurrecting these
export let shares = {} // sid → share | follow record, replayed from the journal
export let devices = {} // device id → { model, cred?, name?, seen }, replayed from the journal; `by` on entries points here
export let trash = {} // id → deleted entry + at, replayed from the journal; painted under /Trash
let maintAt = "" // day of the last snapshot + retention pass (in .index)
export let owned = {} // my journal's entries; state.entries = owned + mounted + trash view
export let mounted = {} // sid → { id → entry } of each followed share, mounted under /Shared/<name>
let syncBusy = false
let followedAt = 0

export function byPath(entries) {
  const m = new Map()
  for (const [id, e] of Object.entries(entries)) m.set(e.path, { id, ...e })
  return m
}

export function applyRec(entries, rec, when = Date.now()) {
  drive.apply({ entries, tomb: tombstones, shares, trash, devices }, rec, when)
}
// What a device is called: the owner's name, else its model, else the id. Two devices that read alike
// (two iPhones of one model) get the head of their id: resolved over the merged registry, so every
// device shows the same names — no suffix chosen at registration, where offline twins would pick the same.
export function deviceName(id) {
  const label = (k, d) => d?.name || d?.model || k
  const base = label(id, devices[id])
  return Object.entries(devices).some(([k, d]) => k !== id && label(k, d) === base) ? `${base} ${id.slice(0, 4)}` : base
}
// This device's row: the model the platform says (the shell knows its hardware, a browser only its family)
// and the passkey that opened it; journaled once, again when either changes. The owner's name is kept.
let model = navigator.platform || "web"
const modelReady = drive.hasFiles() ? drive.nativeCall("deviceModel").then((r) => { if (r?.model) model = r.model }).catch(() => {}) : Promise.resolve()
async function ensureDevice() {
  await modelReady
  const id = drive.deviceId()
  const cur = devices[id]
  const cred = drive.credId() ?? undefined
  if (cur?.model === model && (cur.cred ?? undefined) === cred) return
  const rec = { op: "meta", d: { [id]: { model, ...(cred ? { cred } : {}), ...(cur?.name ? { name: cur.name } : {}) } } }
  await drive.journal(rec)
  applyRec(owned, rec)
}
// The object behind a painted or owned entry (live, trash, past, mount all carry o).
export const objOf = (id) => (state.entries[id] ?? owned[id] ?? trash[id]).o

// `entries` = my journal (owned). The painted map adds followed shares mounted under
// /Shared/<name> and trashed entries under /Trash/<path>; only owned entries reach the
// journal, the index cache, the shells. No extras → same object (thumb URLs live on).
export function adopt(entries) {
  owned = entries
  const extra = Object.values(mounted)
  if (Object.keys(trash).length) extra.push(Object.fromEntries(Object.entries(trash).map(([id, t]) => [id, { ...t, path: `/Trash${t.path}`, trash: true }])))
  state.entries = state.past ? state.past.view : extra.length ? Object.assign({}, entries, ...extra) : entries
  painted.entries = null
  render()
  drive.syncShares(shares, entries).catch(() => {})
  if (drive.paused()) queued().catch(() => {})
}

// Re-read every followed manifest; a name clash (two follows, or my own /Shared/<name>)
// takes the next free "<name> (n)". A dead link unmounts; a network error keeps the last mount.
async function mountFollows() {
  const next = {}
  const mounts = {}
  const names = new Set(Object.values(owned).filter((e) => e.path.startsWith("/Shared/")).map((e) => e.path.split("/")[2]))
  for (const f of Object.values(shares)) {
    if (f.op !== "follow") continue
    let reader
    try { reader = await drive.mountShare(f.host, f.sid, f.key) }
    catch (e) {
      if (e.status === 404 || e.status === 410 || !mounted[f.sid]) continue
      next[f.sid] = mounted[f.sid]
      for (const e of Object.values(mounted[f.sid])) mounts[e.o] = drive.mounts[e.o]
      continue
    }
    let name = reader.link.name || f.name
    for (let i = 2; names.has(name); i++) name = `${reader.link.name || f.name} (${i})`
    names.add(name)
    next[f.sid] = {}
    for (const [id, { k, tk, ...e }] of Object.entries(reader.link.files)) {
      next[f.sid][id] = { ...e, path: `/Shared/${name}${e.path}`, mount: f.sid }
      mounts[e.o] = reader
    }
  }
  // Same ids, same paths: keep the painted map (photo records, thumb URLs) untouched.
  const sig = Object.entries(next).map(([sid, m]) => `${sid}:${Object.values(m).map((e) => e.path).sort().join()}`).join(";")
  if (sig === mountSig) return
  mountSig = sig
  mounted = next
  drive.mounts = mounts
  adopt(owned)
}
let mountSig = ""

// Mounted shares and the trash are painted, never written: no share, no upload, no delete.
// The root holds them (/Shared, /Trash) without being them.
function readOnlyAt(path) {
  return path !== "/" && Object.values(state.entries).some((e) => (e.mount || e.trash || e.past) && (e.path === path || e.path.startsWith(path.replace(/\/$/, "") + "/")))
}

// Delete = a journal rm; the entry waits in trash for RETENTION, its object untouched. Nothing selected is not a
// delete: a folder whose files are all already in the trash used to journal an empty rm and still say "Moved to
// Trash", which is how a delete that did nothing looked like one that worked.
async function doDelete(ids) {
  if (!ids.length) throw new Error("Nothing here to delete: the files under it are already in the Trash")
  const rec = { op: "rm", ids }
  await drive.journal(rec)
  const entries = { ...owned }
  applyRec(entries, rec)
  state.sel = ""
  state.pick = null
  adopt(entries)
  dispatch({ type: "busy", text: `Moved to Trash` })
  setTimeout(() => dispatch({ type: "busy", text: "" }), 1500)
}

// Restore = a put with the trashed id and fields; a live file at that path yields (to trash).
async function doRestore(id) {
  const { at, ...t } = trash[id]
  const rec = { op: "put", id, ...t }
  await drive.journal(rec)
  const entries = { ...owned }
  applyRec(entries, rec)
  adopt(entries)
  dispatch({ type: "go", app: "files", path: t.path.slice(0, t.path.lastIndexOf("/")) || "/" })
  dispatch({ type: "sel", id })
}

// --- § selection: a long press (or ⌘-click) on a row or a tile picks it; the header then acts on the whole pick ---

const inTrash = () => state.app === "files" && (state.path === "/Trash" || state.path.startsWith("/Trash/"))
// Where a pick may start: my own live files and folders, the Trash — never a mount, a link, the past.
const pickable = () => state.session === "unlocked" && !drive.link && !state.past && (state.app === "files" ? inTrash() || !readOnlyAt(state.path) : !!apps[state.app]?.pickAll)
// The painted paths the pick names: a folder key is its path, a file key its entries' paths (a Live Photo is two).
function pickPaths() {
  const out = []
  for (const k of state.pick) {
    if (k.startsWith("dir:")) out.push(k.slice(4))
    else for (const id of k.split(",")) if (state.entries[id]) out.push(state.entries[id].path)
  }
  return out
}
// The entry ids under the pick: files as they are, folders by everything painted under them.
function pickIds() {
  const out = []
  for (const k of state.pick) {
    if (!k.startsWith("dir:")) { for (const id of k.split(",")) if (state.entries[id]) out.push(id); continue }
    const p = k.slice(4)
    for (const [id, e] of Object.entries(state.entries)) if (e.path === p || e.path.startsWith(p + "/")) out.push(id)
  }
  return out
}
// Move = one mv record per picked path (a folder is one prefix rename; the objects stay where they are). Refused
// whole when a name is already taken at the destination or a folder would move into itself: nothing half-moved.
async function doMove(dest) {
  const taken = new Set(Object.values(owned).map((e) => e.path))
  const recs = []
  for (const from of pickPaths()) {
    const to = prefixOf(dest) + from.split("/").pop()
    if (to === from) continue
    if (dest === from || dest.startsWith(from + "/")) throw new Error(`Cannot move ${from.split("/").pop()} into itself`)
    if (taken.has(to) || [...taken].some((p) => p.startsWith(to + "/"))) throw new Error(`Already there: ${to}`)
    taken.add(to)
    recs.push({ op: "mv", from, to })
  }
  dispatch({ type: "sheet", sheet: null })
  if (!recs.length) { state.pick = null; render(); return }
  dispatch({ type: "busy", text: "Moving…" })
  try {
    const entries = Object.fromEntries(Object.entries(owned).map(([id, e]) => [id, { ...e }])) // mv rewrites paths in place: never on the painted objects
    for (const rec of recs) { await drive.journal(rec); applyRec(entries, rec) }
    state.pick = null
    adopt(entries)
    dispatch({ type: "busy", text: `Moved to ${dest === "/" ? crumbs("/")[0].name : dest.split("/").pop()}` })
    setTimeout(() => dispatch({ type: "busy", text: "" }), 1500)
  } catch (e) { dispatch({ type: "busy", text: "" }); throw e }
}
// Restore, many at once: a put per trashed id (doRestore's record), one repaint, the Trash stays open.
async function doRestoreAll(ids) {
  const entries = { ...owned }
  for (const id of ids) {
    const { at, ...t } = trash[id]
    const rec = { op: "put", id, ...t }
    await drive.journal(rec)
    applyRec(entries, rec)
  }
  state.pick = null
  adopt(entries)
  if (!Object.keys(trash).length) dispatch({ type: "go", app: "files", path: "/" })
}

// Delete permanently: the entries leave the trash and their bytes go now (drive.purge).
async function doPurge(ids) {
  const known = ids.filter((id) => trash[id]) // a stale palette (another device emptied it) names ids the trash lost
  if (!known.length) throw new Error("The Trash is already empty")
  const what = known.length === 1 ? trash[known[0]].path.split("/").pop() : `${known.length} items`
  if (!confirm(`Delete ${what} permanently? This cannot be undone.`)) return
  dispatch({ type: "busy", text: "Deleting…" })
  try { await purged(await drive.purge({ entries: owned, trash }, known)) }
  finally { dispatch({ type: "busy", text: "" }) }
}
// Empty trash: the purge, then the history goes with it — the store's state as of now becomes the one snapshot, the
// older ones and the journal under it are dropped — so nothing in Activity or a past view names bytes that are gone.
async function doEmptyTrash() {
  const ids = Object.keys(trash)
  if (!ids.length) throw new Error("The Trash is already empty")
  if (!confirm(`Delete ${ids.length} item${ids.length === 1 ? "" : "s"} permanently, and the history with them? Activity and time travel start over from now. This cannot be undone.`)) return
  dispatch({ type: "busy", text: "Emptying…" })
  try {
    await purged(await drive.purge({ entries: owned, trash }, ids))
    const truth = await drive.loadDrive(null)
    await drive.resetHistory(truth, truth.version)
    maintAt = new Date().toISOString().slice(0, 10)
    contributions("reset")
  } finally { dispatch({ type: "busy", text: "" }) }
}
function purged(rec) {
  const entries = { ...owned }
  applyRec(entries, rec)
  state.sel = ""
  state.pick = null
  adopt(entries)
  if (!Object.keys(trash).length && state.path.startsWith("/Trash")) dispatch({ type: "go", app: "files", path: "/" })
}

// Index cache write: OPFS, not localStorage — a photo library's index passes WebKit's 5MB quota, and a silently
// failed write leaves a stale cache that every boot repaints (folders picked since then pop in ~1s late, forever).
// The whole state — trash for the cached paint, tomb/shares/devices/maintAt so a young cache replays as the store's
// own truth and .index stays on the store (drive.loadDrive).
async function saveIndex(entries, version) {
  try {
    await (await indexStore()).put("index", await gzip(new TextEncoder().encode(JSON.stringify({ entries, trash, tomb: tombstones, shares, devices, maintAt, version }))))
  } catch {} // a WebKit without createWritable: the next boot reads no cache and paints from the store, as a first one
}

// Journal carries the object keys (k, tk): a later share needs no head read. `h` = sha-256 of
// the bytes: the identity behind every dedup (upload, import), computed once here if not given.
// Thumbs (and search) land before the original: the grid is usable while /o/ is still going up.
// k absent means the object is not there yet — open, share and free-up wait.
// `by`: the id of the device that put the file in (drive.deviceId, named through `devices`).
function land(rec) {
  const entries = { ...owned }
  applyRec(entries, rec)
  adopt(entries)
  contributions("landed", rec)
}
// What rides beside the bytes (an app's: the thumb's key and blur): every app answers, the fields merge. `read()`
// hands over the head of the file only when asked — a large file that no app looks at costs no read.
async function sidecar(id, path, read) {
  const out = {}
  for (const a of Object.values(apps)) Object.assign(out, await a.sidecar?.(id, path, read))
  return out
}
export async function saveObject(bytes, path, mtime, h = drive.hash(bytes)) {
  const id = drive.randId()
  const extra = await sidecar(id, path, async () => bytes)
  // The bytes first, the record second — one record, complete, and never an entry naming an object
  // that does not exist. An upload cut short leaves sealed bytes nobody names, which maintenance
  // reaps; the reverse left a grey tile in the gallery forever. Same order as the iOS shell.
  const k = await drive.put(`/o/${id}`, bytes)
  const rec = { op: "put", id, o: id, path, size: bytes.length, h, mtime, k, by: drive.deviceId(), ...extra }
  await drive.journal(rec)
  land(rec)
  return rec
}

// Large media: seal straight from a native file in 64 KiB chunks; only ~4 MiB
// buffers cross the bridge, so the WebView process never holds a whole video.
export const STREAM_MIN = 8 << 20
function nativeReader(fileId) {
  let buf = null, base = 0
  return async (o, want) => {
    if (!buf || o < base || o + want > base + buf.length) {
      const r = await drive.nativeCall("filesRead", { id: fileId, offset: o, length: Math.max(want, 4 << 20) })
      buf = drive.b64dec(typeof r === "string" ? r : r.body)
      base = o
    }
    return buf.subarray(o - base, o - base + want)
  }
}

export async function saveStream(fileId, size, path, mtime) {
  const id = drive.randId()
  const read = nativeReader(fileId)
  const extra = await sidecar(id, path, () => read(0, Math.min(size, 2 << 20)))
  const sealed = await drive.putReader(`/o/${id}`, size, nativeReader(fileId))
  const rec = { op: "put", id, o: id, path, size, mtime, k: sealed.k, h: sealed.h, by: drive.deviceId(), ...extra }
  await drive.journal(rec)
  land(rec)
  return rec
}

// Other devices write the same journal; replaying the delta IS cross-device sync. A fold since the last tick (its mark
// in the delta: Empty trash on another device, a maintenance pass) took records this device never replayed — the
// store's state whole then, not the delta.
export async function refreshDrive() {
  const delta = await drive.journalSince(driveVersion)
  if (!delta.length) return
  let entries
  if (delta.some(([, r]) => r.fold > driveVersion)) {
    const res = await drive.loadDrive(null)
    driveVersion = res.version
    tombstones = res.tomb
    shares = res.shares
    trash = res.trash
    devices = res.devices
    maintAt = res.maintAt
    entries = res.entries
  } else {
    entries = { ...owned }
    for (const [k, rec] of delta) { applyRec(entries, rec, Number(k.split("-")[0]) || 0); driveVersion = k }
  }
  adopt(entries)
  void saveIndex(entries, driveVersion)
  publish()
}

export async function syncTick(force = false) {
  if (driveVersion == null || state.session !== "unlocked" || document.hidden || syncBusy || !drive.mk || drive.paused()) return
  syncBusy = true
  try {
    // What was written offline goes up first, then its records come back with everyone else's. A write the store
    // refuses stays queued and says why in the pill, and the rest of the tick runs: one stuck item must not stop the
    // drive from syncing.
    if (await drive.queue.size()) {
      await drive.queue.flush().catch((e) => { diag.note(`queue flush: ${e?.message || e}`); queueError = e?.message || String(e) })
      await queued()
    }
    await refreshDrive()
    for (const a of Object.values(apps)) await a.tick?.(force) // a layer's own per-tick work (import progress, pending links, the backup)
    if (force || Date.now() - followedAt > 60_000) {
      followedAt = Date.now()
      await mountFollows()
    }
  } catch {} finally { syncBusy = false }
  pinTick().catch(() => {})
}
// Writes waiting for the network, shown in the pill while nothing else is: the user knows the drive holds them. A
// flush that failed adds its reason.
let queueOpened = false // the first queue.size() is the session's first Cache API open: what it costs is logged once
let queueError = ""
async function queued() {
  const t = performance.now()
  const n = await drive.queue.size().catch(() => 0)
  if (!queueOpened) { queueOpened = true; diag.note(`queue open ${clock(performance.now() - t)} (first Cache API open)`) }
  if (!n) queueError = ""
  const text = n ? `${n} change${n === 1 ? "" : "s"} waiting for the network${queueError ? ` · ${queueError}` : ""}` : ""
  if (state.busy === text || (state.busy && !/waiting for the network/.test(state.busy))) return
  dispatch({ type: "busy", text })
}
// Pinned folders: every original under them is on the device — fetched here one by one, never evicted.
const PINS = `drivePinned${BASE ? `@${BASE}` : ""}`
export const pins = () => { try { return JSON.parse(localStorage.getItem(PINS) || "[]") } catch { return [] } }
let pinBusy = false
async function pinTick() {
  const at = pins()
  drive.data.keep = new Set(Object.values(owned).filter((e) => e.o && at.some((p) => e.path.startsWith(`${p}/`))).map((e) => `/o/${e.o}`))
  if (pinBusy) return
  pinBusy = true
  try { for (const path of drive.data.keep) { if (drive.paused() || document.hidden) return; if (!(await drive.data.has(path))) await drive.rawGet(path) } }
  finally { pinBusy = false }
}
setInterval(() => wake(), 15_000) // the journal listed every 15 s while the page is visible: other devices' writes land here
document.addEventListener("visibilitychange", () => { if (!document.hidden) wake() })
addEventListener("drive-journal", () => syncTick()) // the shell's Files extension just wrote the journal
addEventListener("online", () => { drive._pauseUntil = 0; wake() }) // back on the network: the backoff a dead link piled up goes, the tick runs now
// An offline unlock left the MK without a token and the store unread: once the authorizer answers again the device
// code (a shell) or the passkey signs in for real (Face ID asked only when the network is truly back), the store
// truth replaces the cached paint, then the tick runs.
async function wake() {
  if (drive.mk && !drive.token && !drive._remint && !document.hidden && !drive.paused()) {
    try { await fetch(`${BASE}/health`); await (drive._deviceCode ? drive.remint() : drive.unlock()); await boot() } catch { return }
  }
  await queued()
  syncTick()
}

// One long run of the media pipeline at a time (import, copy, backup, free-up): `run` gets the slot, or nothing happens.
export let mediaBusy = false
export async function exclusive(run) {
  if (mediaBusy) return
  mediaBusy = true
  try { return await run() } finally { mediaBusy = false }
}
// A long run the user must sit through (import, copy): one at a time, the tab warns before
// closing, the screen stays awake, the busy pill carries progress and the alert the outcome.
export const attended = (run) => exclusive(async () => {
  const guard = (e) => { e.preventDefault(); e.returnValue = "" }
  let wake = null
  const keep = async () => { if (!document.hidden) try { wake = await navigator.wakeLock?.request("screen") } catch {} }
  addEventListener("beforeunload", guard)
  document.addEventListener("visibilitychange", keep)
  keep()
  try { alert(await run((text) => dispatch({ type: "busy", text }))) }
  catch (e) { alert(e.message) }
  finally {
    dispatch({ type: "busy", text: "" })
    removeEventListener("beforeunload", guard)
    document.removeEventListener("visibilitychange", keep)
    wake?.release().catch(() => {})
  }
})
export const failed = (errors) => (errors.length ? `\nFailed:\n${errors.slice(0, 5).join("\n")}${errors.length > 5 ? `\n…and ${errors.length - 5} more` : ""}` : "")

function stripCodeParam() {
  const u = new URL(location.href)
  if (!u.searchParams.has("code")) return
  u.searchParams.delete("code")
  history.replaceState({}, "", u.pathname + u.search + u.hash)
}

// Lazy: isUVPAA is an OS call — only the lock flow needs it, never first paint.
const passkeyReady = (async () => {
  try {
    state.canPasskey = !!drive.nativeKind() || (!!window.PublicKeyCredential && (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()))
  } catch { state.canPasskey = false }
})()

// --- § explorer: file browser + preview + viewer (core — the default app) ---

function prefixOf(cwd) {
  return cwd === "/" ? "/" : cwd.replace(/\/$/, "") + "/"
}

function rowsAt(cwd, entries) {
  const prefix = prefixOf(cwd)
  const dirs = new Map()
  const files = []
  for (const [id, e] of Object.entries(entries)) {
    const path = e.path || ""
    const rest = cwd === "/"
      ? path.replace(/^\//, "")
      : path.startsWith(prefix) && path !== cwd ? path.slice(prefix.length) : ""
    if (!rest) continue
    const i = rest.indexOf("/")
    if (i < 0) files.push({ ...e, id, name: rest, dir: false })
    else {
      const d = dirs.get(rest.slice(0, i)) || { n: 0, mtime: 0, mount: true }
      d.n += 1
      if (e.mtime > d.mtime) d.mtime = e.mtime
      if (!e.mount) d.mount = false // a folder is "shared" only when every file in it is mounted
      dirs.set(rest.slice(0, i), d)
    }
  }
  const dirRows = [...dirs.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, d]) => ({
    name, dir: true, n: d.n, mtime: d.mtime, mount: d.mount, path: (cwd === "/" ? "" : cwd.replace(/\/$/, "")) + "/" + name,
  }))
  files.sort((a, b) => a.name.localeCompare(b.name))
  return [...dirRows, ...files]
}

function cols(path, entries, isWide) {
  const segs = path.split("/").filter(Boolean)
  if (!isWide || !segs.length) return [{ path, rows: rowsAt(path, entries) }]
  const out = [{ path: "/", rows: rowsAt("/", entries) }]
  let acc = ""
  for (const s of segs) {
    acc += "/" + s
    out.push({ path: acc, rows: rowsAt(acc, entries) })
  }
  return out
}

function crumbs(path) {
  const segs = path.split("/").filter(Boolean)
  const parts = [{ name: drive.link?.name ?? state.past?.label ?? (BASE ? `Past / ${BASE.slice(1)}` : "Past"), path: "/" }]
  let acc = ""
  for (const s of segs) {
    acc += "/" + s
    parts.push({ name: s.replace(/^./, (c) => c.toUpperCase()), path: acc })
  }
  return parts
}

function isOnPath(path, cwd) {
  if (!path || !cwd) return false
  return cwd === path || cwd.startsWith(path + "/")
}

// A folder's glyph: an app's own for the folders it claims (a gallery), else by name.
function glyph(r) {
  if (!r.dir) return icon("file")
  if (r.path === "/Trash") return icon("trash")
  if (r.mount) return icon("shared")
  const own = contributions("glyph", r)[0]
  if (own) return own
  const n = r.name.toLowerCase()
  if (n === "notes") return icon("notes")
  if (n === "music") return icon("music")
  if (n === "videos" || n === "video") return icon("videos")
  return icon("folder")
}

function rowHTML(r, on) {
  const name = r.dir ? r.name.replace(/^./, (c) => c.toUpperCase()) : r.name
  const date = r.mtime ? new Date(r.mtime).toISOString().slice(0, 10) + " - " : ""
  const meta = date + (r.dir ? `${r.n} item${r.n === 1 ? "" : "s"}` : pretty(r.size))
  const key = rowKey(r)
  return `<button class="q-row${on ? " on" : ""}${picked(key) ? " picked" : ""}" data-dir="${r.dir ? "1" : "0"}" data-path="${esc(r.path || "")}" data-id="${esc(r.id || "")}"${key ? ` data-key="${esc(key)}"` : ""} data-name="${esc(r.name)}" data-n="${r.n || 0}" data-size="${r.size || 0}">
    ${glyph(r)}
    <div class="body"><div class="name">${esc(name)}</div><div class="meta">${esc(meta)}</div></div>
    <div class="${r.dir ? "chev" : "chev off"}">›</div>
  </button>`
}
// A mount and the Trash itself are painted, never picked: no key.
const rowKey = (r) => r.dir ? (r.mount || r.path === "/Trash" ? "" : `dir:${r.path}`) : r.id
// Everything All would take: the app's own answer (the gallery, a search's hits), else the folder in view.
const pickAllKeys = () => apps[state.app]?.pickAll?.() ?? rowsAt(state.path, state.entries).map(rowKey).filter(Boolean)

// --- file preview: pane on wide, overlay on phone; thumbs/ph reused, originals only on demand ---

const HTML = /\.html?$/i
function kindOf(name) {
  if (IMAGE.test(name)) return "image"
  if (VIDEO.test(name)) return "video"
  if (AUDIO.test(name)) return "audio"
  if (PDF.test(name)) return "pdf"
  if (HTML.test(name)) return "html"
  if (TEXT.test(name)) return "text"
  return "file"
}

// The preview's chrome is the app's header: Back (an overlay) or nothing (a pane), the name and its meta as the title,
// the acts on the right. The body below holds the file: a photo card that opens the viewer, a player, a page, the text.
function previewHTML(id, closable = false) {
  const e = state.entries[id]
  if (!e) return ""
  const name = (e.path || "").split("/").pop() || ""
  const kind = kindOf(name)
  const when = e.mtime ? new Date(e.mtime).toLocaleDateString() : ""
  // A picture starts on its tinted card (an app lays its blur and thumb over it — else the original lands there), a
  // video as its thumb (fillPreview), the rest on the bare background: a tinted card with a glyph that a text replaces
  // a moment later would only blink. A file nothing here can show keeps the glyph. `photo` opens a viewer app, if any.
  const media = kind === "image"
    ? `<div class="th t${tint(id)}" data-act="photo" data-id="${esc(id)}"><img data-fid="${esc(id)}" decoding="async" alt=""></div>`
    : kind === "file" ? `<div class="th t${tint(id)}"><div class="pv-glyph">${glyph({ dir: false, name })}</div></div>`
    : ""
  const acts = e.trash ? `<button class="alt" data-act="restore" data-id="${esc(id)}">Restore</button><button class="alt" data-act="purge" data-id="${esc(id)}">Delete</button>`
    : e.past ? state.past.acts(id)
    : drive.mk && !e.mount ? `<button class="ghost" data-act="share-file" data-id="${esc(id)}" aria-label="Share">${icon("share")}</button><button class="ghost" data-act="rm" data-id="${esc(id)}" aria-label="Delete">${icon("trash")}</button>` : ""
  return `<div class="pv" data-id="${esc(id)}">
    <div class="hdr">
      ${closable ? `<button class="ghost" data-act="pv-close" aria-label="Back">${icon("back")}</button>` : slot(20)}
      <div class="ttl"><span class="app">${esc(name)}</span><span class="place">${esc(pretty(e.size))}${when ? " · " + esc(when) : ""}</span></div>
      <div class="acts">${acts}<button class="ghost" data-act="download" data-id="${esc(id)}" data-name="${esc(name)}" aria-label="Download">${icon("download")}</button></div>
    </div>
    <div class="pv-body">${media}</div>
  </div>`
}

// Fill the async part of a painted preview: an app's own way for the kinds it knows (a thumb for a picture, a
// streaming player for a film), else the original — shown as it is for a picture, a film or a sound; the text, html
// and pdf — only on explicit selection. A read that fails says so in the body: a card that stays blank tells nothing.
async function fillPreview(root, id) {
  const e = state.entries[id]
  if (!root || !e) return
  const name = (e.path || "").split("/").pop() || ""
  const kind = kindOf(name)
  const body = () => { const b = root.querySelector(`.pv[data-id="${CSS.escape(id)}"] .pv-body`); return b?.isConnected ? b : null }
  try {
    if (kind === "file") return
    for (const a of Object.values(apps)) if (await a.preview?.(root, id, kind)) return
    if (kind === "image") {
      const bytes = await drive.get(`/o/${e.o}`)
      const img = root.querySelector(`.pv[data-id="${CSS.escape(id)}"] img[data-fid]`)
      if (!img?.isConnected) return
      img.onload = () => img.classList.add("on")
      img.src = URL.createObjectURL(new Blob([bytes]))
      return
    }
    if (kind === "video") {
      const b = body()
      if (!b) return
      // The player is asked to play before its bytes arrive: the tap that selected the file is the gesture playback is granted to.
      b.innerHTML = `<div class="pv-video"><video class="pv-player" controls autoplay playsinline></video></div>`
      const v = b.querySelector("video")
      v.play().catch(() => {})
      const bytes = await drive.get(`/o/${e.o}`)
      if (v.isConnected) v.src = URL.createObjectURL(new Blob([bytes], { type: /\.mov$/i.test(name) ? "video/quicktime" : "video/mp4" }))
      return
    }
    if (kind === "audio") {
      const b = body()
      if (!b) return
      // The player is asked to play before its bytes arrive: the tap that selected the file is the gesture playback is granted to.
      b.innerHTML = `<div class="pv-sound"><div class="pv-glyph">${icon("music")}</div><audio class="pv-player" controls autoplay></audio></div>`
      const a = b.querySelector("audio")
      a.play().catch(() => {})
      const bytes = await drive.get(`/o/${e.o}`)
      if (a.isConnected) a.src = URL.createObjectURL(new Blob([bytes], { type: `audio/${name.split(".").pop().toLowerCase().replace("mp3", "mpeg").replace("m4a", "mp4")}` }))
      return
    }
    if (kind === "text" && (e.size ?? 0) > 262144) { const b = body(); if (b) b.innerHTML = `<div class="pv-note">Too big to show here · Download</div>`; return }
    const bytes = await drive.get(`/o/${e.o}`)
    const b = body()
    if (!b) return
    if (kind === "text") b.innerHTML = `<pre class="pv-text">${esc(new TextDecoder().decode(bytes))}</pre>`
    else if (kind === "pdf") b.innerHTML = `<iframe class="pv-frame" src="${URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }))}"></iframe>`
    else if (kind === "html") {
      // A page from the drive runs nothing and reaches nothing: no scripts, no origin, no forms, no navigation
      // (sandbox with no allowance), and a policy that blocks every network load — what is inline shows, the rest is blank.
      const doc = `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'; font-src data:">${new TextDecoder().decode(bytes)}`
      const f = document.createElement("iframe")
      f.className = "pv-frame"
      f.setAttribute("sandbox", "")
      f.srcdoc = doc
      b.replaceChildren(f)
    }
  } catch (err) {
    const b = body()
    if (b) b.innerHTML = `<div class="pv-note">Could not open ${esc(name)}<div>${esc(err?.status === 404 ? "Not on the store" : err?.message || "")}</div></div>`
  }
}

function paintFiles(main) {
  const isWide = wide()
  const cs = cols(state.path, state.entries, isWide)
  const sel = isWide && state.entries[state.sel] ? state.sel : ""
  const split = isWide && (cs.length > 1 || sel)
  const prev = [...main.querySelectorAll("#files-split .pane")].map((p) => p.scrollTop)
  const panes = cs.map((c) => c.rows.map((r) => rowHTML(r, r.dir ? isOnPath(r.path, state.path) : r.id === sel)).join(""))
  const footer = state.path === "/" && !drive.link && !state.past ? contributions("footer").join("") : ""
  main.innerHTML = `<div class="view"><div class="${split ? "split" : ""}" id="files-split">
    ${split
      ? panes.map((p) => `<div class="pane">${p}</div>`).join("") + (sel ? `<div class="pane pv-pane">${previewHTML(sel)}</div>` : "")
      : panes[0]}
  </div></div>${footer ? `<div class="foot">${footer}</div>` : ""}`
  const el = main.querySelector("#files-split")
  if (prev.length) requestAnimationFrame(() => [...el.querySelectorAll(".pane")].forEach((p, i) => { p.scrollTop = prev[i] || 0 }))
  if (sel) fillPreview(el, sel)
}

async function openBlob(id, name) {
  try {
    const bytes = await drive.get(`/o/${objOf(id)}`)
    const a = document.createElement("a")
    a.href = URL.createObjectURL(new Blob([bytes]))
    a.download = name
    a.click()
  } catch (e) { alert(e.message) }
}

// Wide: select into the preview pane (re-click toggles). Phone: full-screen overlay.
function openFile(id) {
  if (wide()) {
    const p = state.entries[id]?.path ?? ""
    dispatch({ type: "sel", id, path: p.slice(0, p.lastIndexOf("/")) || "/" })
    return
  }
  const overlay = document.createElement("div")
  overlay.className = "lightbox"
  overlay.innerHTML = previewHTML(id, true)
  overlay.addEventListener("click", (e) => {
    const t = e.target.closest("[data-act]")
    if (!t) return
    overlay.replaceChildren() // the player's element leaves the tree: its stream stops (fillPreview watches it)
    overlay.remove()
    if (t.dataset.act !== "pv-close") onAct(t)
  })
  document.body.appendChild(overlay)
  fillPreview(overlay, id)
}

apps.files = {
  title: "Files",
  paint: paintFiles,
  place() {
    const parts = crumbs(state.path)
    return parts.map((p, i) => {
      if (i === 0 && parts.length === 1) return esc(p.name)
      const sep = i ? `<span class="sep">›</span>` : ""
      if (i < parts.length - 1) return `${sep}<button class="crumb" data-path="${esc(p.path)}">${esc(p.name)}</button>`
      return `${sep}<span>${esc(p.name)}</span>`
    }).join("")
  },
  escape() { if (state.sel) dispatch({ type: "sel", id: "" }) },
  panels: () => panels, // the drive's own: Shares, Devices
}

// Apps live in apps/*.js: each imports this module's exports and registers; index.html lists them. Nothing below
// this line and nothing above names one.

// --- § boot: events + entry — last, so every section is registered ---

$app.addEventListener("click", (e) => {
  if (held) { held = false; return } // the release of a long press: the hold already acted
  const t = e.target.closest("[data-act], .q-row, .crumb, .go, .alt")
  if (!t) return
  // A row or a tile while selecting (or under ⌘/Ctrl) toggles its pick instead of opening.
  if (t.dataset.key && pickable() && (state.pick || e.metaKey || e.ctrlKey)) { e.preventDefault(); dispatch({ type: "pick", key: t.dataset.key }); return }
  onAct(t)
})
// Long press: a pointer held HOLD_MS on a row or a tile without drifting HOLD_PX starts the selection with it. A drift is
// a scroll (the scroller's pointercancel ends it too); the context menu that would come with the hold is refused.
// The finger then slides on: every row or tile it enters flips once (`sweep.seen`). While selecting, any press sweeps
// from its first drift (the origin flips too): rows and tiles then carry `touch-action: pan-y`, so a vertical pan is the
// scroller's (a pointercancel ends the sweep before it flipped anything) and a sideways one is ours for the whole gesture.
// `held` marks the click the release raises (a touch may raise none: the next press clears it); the touchmove of a sweep
// under way is refused so a scroller never takes the finger after a hold.
const HOLD_MS = 450
const HOLD_PX = 8
let hold = null
let held = false
let sweep = null // { seen, x, y, from } — `from` set until the first drift flips it (a mouse press while selecting)
const holdOff = () => { if (hold) { clearTimeout(hold.t); hold = null } }
const sweepOff = () => { holdOff(); sweep = null }
const flip = (key) => { sweep.seen.add(key); dispatch({ type: "pick", key }) }
$app.addEventListener("pointerdown", (e) => {
  held = false
  const t = e.target.closest("[data-key]")
  if (!t || e.button !== 0 || !pickable()) return
  sweepOff()
  const key = t.dataset.key
  if (state.pick) { sweep = { seen: new Set(), x: e.clientX, y: e.clientY, from: key }; return }
  hold = { x: e.clientX, y: e.clientY, t: setTimeout(() => { hold = null; held = true; sweep = { seen: new Set() }; flip(key) }, HOLD_MS) }
})
$app.addEventListener("pointermove", (e) => {
  if (hold && Math.hypot(e.clientX - hold.x, e.clientY - hold.y) > HOLD_PX) holdOff()
  if (!sweep) return
  if (sweep.from) {
    const dx = Math.abs(e.clientX - sweep.x), dy = Math.abs(e.clientY - sweep.y)
    if (Math.hypot(dx, dy) <= HOLD_PX) return
    if (dy > dx && e.pointerType !== "mouse") { sweep = null; return } // a finger going up or down is scrolling
    held = true; flip(sweep.from); sweep.from = ""
  }
  const t = document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-key]")
  if (t && !sweep.seen.has(t.dataset.key)) flip(t.dataset.key)
})
$app.addEventListener("pointerup", sweepOff)
$app.addEventListener("pointercancel", sweepOff)
$app.addEventListener("touchmove", (e) => { if (sweep && !sweep.from) e.preventDefault() }, { passive: false })
$app.addEventListener("contextmenu", (e) => { if (e.target.closest("[data-key]") && pickable()) e.preventDefault() })

// One action router for the app and the phone preview overlay (which lives outside #app).
function onAct(t) {
  const act = t.dataset.act
  if (state.palette && t.closest(".searchpane")) dispatch({ type: "palette", open: false }) // a hit taken: the search is done
  if (act) for (const a of Object.values(apps)) if (a.act?.(act, t)) return
  if (act === "pick-off") { dispatch({ type: "pick", off: true }); return }
  if (act === "pick-all") { dispatch({ type: "pick", keys: pickAllKeys() }); return }
  if (act === "pick-share") { dispatch({ type: "sheet", sheet: { kind: "share", src: { ids: pickIds() } } }); return }
  if (act === "pick-move") { dispatch({ type: "sheet", sheet: { kind: "move" } }); return }
  if (act === "move-to") { doMove(t.dataset.path).catch((e) => alert(e.message)); return }
  if (act === "pick-rm") { doDelete(pickIds()).catch((e) => alert(e.message)); return }
  if (act === "pick-restore") { doRestoreAll(pickIds()).catch((e) => alert(e.message)); return }
  if (act === "pick-purge") { doPurge(pickIds()).catch((e) => alert(e.message)); return }
  if (act === "unlock") { doUnlock(); return }
  if (act === "recover") { doRecover(); return }
  if (act === "recovery") { drive.revoke("recovery").catch(() => {}).then(() => drive.makeRecovery()).then((code) => alert(code)).catch((e) => alert(e.message)); return }
  if (act === "computer") {
    // A code for `past login`: its own envelope, tied to this device's passkey (revoking either kills both), named after the machine.
    const name = prompt("Name of the computer (what `past login` will be called in Devices)", "laptop")?.trim()
    if (!name) return
    drive.makeRecovery(`cli-${name.replace(/[^\w.-]+/g, "-")}`, drive.credId() ?? undefined)
      .then((code) => { creds = null; alert(`On that computer:\n\n  ${/Windows/.test(navigator.userAgent) ? "irm past.app/cli.ps1 | iex" : "curl -fsSL past.app/cli.sh | sh"}\n  past login ${location.origin}${BASE} ${code}\n\nThe code is shown once. Revoke it from Devices.`) })
      .catch((e) => alert(e.message))
    return
  }
  if (act === "enroll") {
    drive.enroll(model)
      .then(() => ensureDevice()).then(() => { state.creds++; creds = null; render() })
      .catch((e) => { if (!cancelled(e)) alert(e.message) })
    return
  }
  if (act === "code") { dispatch({ type: "session", session: "code", err: "" }); return }
  if (act === "back-lock") { pending = null; state.code = ""; dispatch({ type: "session", session: "locked", err: "" }); return }
  if (act === "up") { dispatch({ type: "up" }); return }
  if (act === "search") { for (const a of Object.values(apps)) a.warm?.(); dispatch({ type: "palette", open: true }); return }
  if (act === "palette-off") { dispatch({ type: "palette", open: false }); return }
  if (act === "palette-clear") { const q = document.querySelector(".hdr .q"); if (q) { q.value = ""; q.focus() } dispatch({ type: "query", value: "" }); return }
  if (act === "go") { dispatch({ type: "go", app: t.dataset.app, path: t.dataset.app === "files" ? "/" : undefined }); return }
  if (act === "upload") { document.getElementById("pick").click(); return }
  // The lock screen's `host/<handle>` line: another drive — a handle on this origin, or the full address of a self-hosted
  // one. The page moves there; on past.app the worker's handle cookie makes it this device's drive from then on
  // (drive.past.app/ redirects to it), so a shell that landed on the demo leaves it for good. Log out first: the search has no switch.
  // The iOS shell is bound to past.app (WKAppBoundDomains, the price of its offline page): handles only there.
  if (act === "switch-drive") {
    const shell = !!window.webkit?.messageHandlers?.files // Android's shell navigates anywhere
    const v = prompt(shell ? "Handle on this drive" : "Drive address, or a handle on this one", shell ? "" : location.origin + BASE)?.trim()
    if (!v) return
    let to
    if (/^[a-z0-9][a-z0-9-]{0,31}$/i.test(v)) to = `${location.origin}/${v.toLowerCase()}`
    else if (shell) { alert(`Not a handle: ${v}`); return }
    else try { to = new URL(/^https?:\/\//.test(v) ? v : `https://${v}`).href } catch { alert(`Not a drive: ${v}`); return }
    location.href = to
    return
  }
  // Log out: the session, the MK cache, the index caches and the shell's Keychain code go; the passkey stays.
  if (act === "logout") { drive.forget().catch(() => {}).then(() => { drive.lock(); dispatch({ type: "session", session: "locked" }) }); return }
  if (act === "pin" || act === "unpin") {
    const at = pins().filter((p) => p !== state.path)
    if (act === "pin") at.push(state.path)
    try { localStorage.setItem(PINS, JSON.stringify(at)) } catch {}
    pinTick().catch(() => {})
    return
  }
  if (act === "clear-data") {
    try { localStorage.removeItem(PINS) } catch {}
    drive.data.clear().catch(() => {})
    painted.app = ""; render()
    return
  }
  if (act === "open-file") { openBlob(t.dataset.id, t.dataset.name); return }
  if (act === "download") { openBlob(t.dataset.id, t.dataset.name); return }
  if (act === "share-folder") { dispatch({ type: "sheet", sheet: { kind: "share", src: { prefix: state.path } } }); return }
  if (act === "share-file") { dispatch({ type: "sheet", sheet: { kind: "share", src: { ids: [t.dataset.id] } } }); return }
  if (act === "rm") { doDelete([t.dataset.id]).catch((e) => alert(e.message)); return }
  // Up out of the folder only once its delete has landed: a refused one leaves you where you can see why.
  if (act === "rm-folder") {
    const path = state.path
    doDelete(drive.shareIds(owned, { prefix: path }))
      .then(() => dispatch({ type: "go", app: "files", path: path.slice(0, path.lastIndexOf("/")) || "/" }))
      .catch((e) => alert(e.message))
    return
  }
  if (act === "restore") { doRestore(t.dataset.id).catch((e) => alert(e.message)); return }
  if (act === "purge") { doPurge([t.dataset.id]).catch((e) => alert(e.message)); return }
  if (act === "empty-trash") { doEmptyTrash().catch((e) => alert(e.message)); return }
  if (act === "sheet-off") { dispatch({ type: "sheet", sheet: null }); return }
  if (act === "share-create") {
    const days = Number(document.getElementById("sh-exp").value)
    const uses = Number(document.getElementById("sh-uses").value)
    doShare(state.sheet.src, { exp: days ? Date.now() + days * 864e5 : null, uses: uses || null, password: document.getElementById("sh-pw").value })
    return
  }
  if (act === "share-copy") {
    navigator.clipboard.writeText(drive.shareUrl(state.sheet.rec)).then(() => dispatch({ type: "busy", text: "Link copied" }), () => document.getElementById("sh-url")?.select())
    setTimeout(() => dispatch({ type: "busy", text: "" }), 1500)
    return
  }
  if (act === "share-native") { navigator.share({ title: shareName(state.sheet.rec), url: drive.shareUrl(state.sheet.rec) }).catch(() => {}); return }
  if (act === "share-open") { const rec = shares[t.dataset.sid]; dispatch({ type: "sheet", sheet: { kind: "share", src: rec.src, rec } }); return }
  if (act === "unshare") { doUnshare(t.dataset.key); return }
  if (act === "device-rename") { doRenameDevice(t.dataset.id).catch((e) => alert(e.message)); return }
  if (act === "cred-revoke") { doRevokeCred(t.dataset.id, t.dataset.dev).catch((e) => alert(e.message)); return }
  if (act === "device-forget") { forgetDevice(t.dataset.id).then(() => { painted.app = ""; render() }).catch((e) => alert(e.message)); return }
  if (act === "cred-revoke-gone") { doRevokeGone().catch((e) => alert(e.message)); return }
  if (act === "follow-go") { const url = document.getElementById("sh-follow").value; if (url) doFollow(url, document.getElementById("sh-follow-pw").value); return }
  if (act === "go-path") { dispatch({ type: "go", app: "files", path: t.dataset.path }); return }
  if (act === "link-pw") {
    bootLink(linkSid, $app.querySelector("input.field").value).catch((e) => { state.lockErr = e.message; render() })
    return
  }
  if (t.classList.contains("crumb") && t.dataset.path) { dispatch({ type: "go", app: "files", path: t.dataset.path }); return }
  if (t.classList.contains("q-row")) {
    if (t.dataset.dir === "1") {
      const p = t.dataset.path || ""
      const app = Object.keys(apps).find((name) => apps[name].claims?.(p)) ?? "files" // a folder an app claims (a gallery) opens there
      dispatch({ type: "go", app, path: p })
    } else openFile(t.dataset.id)
    return
  }
}

$app.addEventListener("input", (e) => {
  if (e.target.classList.contains("field")) state.code = e.target.value
  if (e.target.classList.contains("q")) dispatch({ type: "query", value: e.target.value })
  apps[state.app]?.input?.(e)
})

$app.addEventListener("keydown", (e) => {
  if (e.target.classList.contains("field") && e.key === "Enter") { e.preventDefault(); $app.querySelector(drive.link ? "[data-act=link-pw]" : "[data-act=recover]")?.click() }
})

window.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "k") {
    e.preventDefault()
    if (state.session === "unlocked") { if (!state.palette) for (const a of Object.values(apps)) a.warm?.(); dispatch({ type: "palette", open: !state.palette }) }
  }
  if (e.key !== "Escape") return
  if (contributions("dismiss").length) return // a viewer over the page went
  if (state.palette) dispatch({ type: "palette", open: false })
  else if (state.sheet) dispatch({ type: "sheet", sheet: null })
  else if (state.pick) dispatch({ type: "pick", off: true })
  else apps[state.app]?.escape?.()
})
addEventListener("popstate", () => {
  if (urlApp().startsWith("s/")) return
  dispatch({ type: "go", app: routeApp(), path: routePath() })
})
// A shell's own link into this drive — a memory's widget or notification, `/photos?q=…` — routed in place, as a back
// button would: a load keeps the old page in memory beside the new one (WebKit's page cache) and a phone's WebContent
// has no room for two drives; it would also unlock again. Anything else (another drive, a claim link) the shell loads.
window.driveOpen = (href) => {
  const u = new URL(href, location.href)
  if (state.session !== "unlocked" || u.origin !== location.origin || !`${u.pathname}/`.startsWith(`${BASE}/`) || [...u.searchParams.keys()].some((k) => k !== "q")) return false
  history.pushState(null, "", u.pathname + u.search)
  dispatch({ type: "go", app: routeApp(), path: routePath() })
  dispatchEvent(new Event("drive-open")) // the app of that path reads the rest (photos: ?q=)
  return true
}

document.getElementById("pick").addEventListener("change", upload)

// Deck (www/design): the same app, framed. ?scene= paints one screen of the demo drive; ?scheme= / ?design= and the
// deck's postMessage pick the palette and the design variant (body.design-b rules live in app.css).
const deckQ = new URLSearchParams(location.search)
const dress = ({ scheme, design }) => {
  if (scheme) document.documentElement.dataset.scheme = scheme
  if (design) document.body.className = design === "a" ? "" : "design-" + design
}
export const framed = parent !== window
dress({ scheme: deckQ.get("scheme"), design: deckQ.get("design") })
addEventListener("message", (e) => { if (e.origin === location.origin && e.data?.deck) dress(e.data.deck) })
// the deck's keys still work while a frame has focus: hand them up unless the user is typing
if (framed) addEventListener("keydown", (e) => {
  if (e.target.matches("input, textarea") || !/^(Arrow(Left|Right|Up|Down)|[tdTD])$/.test(e.key)) return
  e.preventDefault(); parent.postMessage({ deckKey: e.key }, location.origin)
})
// A scene is one of Files' own (a folder, a preview, the search, a share sheet) or the name of an app, which reads the
// rest of the query itself (?q= for the photo search) once its module registers.
const FILES_SCENES = new Set(["preview", "search", "share"])
function paintScene(q) {
  const byPath = (p) => Object.keys(state.entries).find((id) => state.entries[id].path === p) || ""
  const scene = q.get("scene"), path = q.get("path") || "/"
  state.app = scene && !FILES_SCENES.has(scene) ? scene : "files"
  state.path = state.app === "files" ? path : "/"
  if (scene === "preview") state.sel = byPath(q.get("file"))
  if (scene === "search") state.palette = true
  if (scene === "share") state.sheet = { kind: "share", src: { prefix: path } }
  history.replaceState(null, "", state.app === "files" ? `${BASE}/` : `${BASE}/${state.app}`)
}
const linkSid = location.pathname.slice(BASE.length).match(/^\/s\/([0-9a-f]{32})$/)?.[1]
// NOT awaited at the top level: an optional app imports this module, so awaiting the session here
// would hold every registration until the drive is open — and /photos would paint Files until then.
async function start() {
  if (linkSid) {
    try { await bootLink(linkSid) }
    catch (e) {
      if (e.status === 401) state.session = "code" // password-protected link: ask, keep the fragment key
      else state.lockErr = e.status === 404 || e.status === 410 ? "This link is no longer valid" : e.message || String(e)
      render()
    }
  } else if (bootCode) {
    try {
      await drive.recover(bootCode)
      stripCodeParam()
      await finishUnlock()
      if (deckQ.has("scene")) paintScene(deckQ) // a ?code= link is a demo or a deck: never offer a passkey there
    } catch (e) {
      stripCodeParam()
      state.session = "code"
      state.lockErr = e.message || String(e)
    }
    render()
  } else if (deckQ.get("scene") === "lock") {
    render() // the deck's lock frame: no auto-unlock
  } else {
    render()
    // No session survives the page: the MK lives in RAM. Shells ask their Keychain; a browser that enrolled a passkey
    // here asks it right away (no gesture needed since Safari 17.4; an older Safari refuses silently and the Unlock
    // button stands) — offline too, the local envelope opens on the PRF alone. A framed app never prompts.
    if (drive.hasFiles() || (drive.credId() && !framed)) queueMicrotask(() => { void doUnlock(true) })
  }
}
const silent = !linkSid && deckQ.get("scene") !== "lock" && (bootCode || drive.hasFiles() || (drive.credId() && !framed))
if (silent) state.session = "unlocking"
render() // the URL's app, locked or not, before the session answers
void start()
// Offline shell (sw.js): once installed, the page and its modules come from the device, one snapshot of one deploy.
// Resolves under <base>, one worker per account. The iOS shell lists past.app as app-bound (WKAppBoundDomains), so it
// has one too. `version` is the deploy this page runs (the snapshot's version.json); `update` asks the network for
// the current one — at launch, hourly, from Settings › Debug — and on a newer deploy has the worker take a new snapshot,
// then reloads on it: at once at launch or when asked, else the next time the page goes out of sight.
export let version = null // { v, at } of the snapshot this page runs, once read
let reloadWhenHidden = false
// The page again, on the new snapshot. A ?code= page (the demo, a deck) goes back to its entry URL: reloaded as it
// stands, it boots on the lock screen, or on the wrong screen. Any other page reloads in place (a share link's key is
// in its hash: a replace to the same URL would not even navigate).
const reload = () => (bootCode ? location.replace(bootUrl) : location.reload())
export async function update(when) {
  const read = (init) => fetch("version.json", init).then((r) => (r.ok ? r.text() : null)).catch(() => null)
  const [running, live] = await Promise.all([read(), read({ cache: "no-store" })])
  if (running && !version) { try { version = JSON.parse(running) } catch {} if (state.app === "settings") { painted.app = ""; render() } }
  if (!live || live === running) { if (when === "asked") { dispatch({ type: "busy", text: live ? "Up to date" : "Offline" }); setTimeout(() => dispatch({ type: "busy", text: "" }), 1500) } return }
  if (when === "asked") dispatch({ type: "busy", text: "Updating…" })
  const sw = navigator.serviceWorker?.controller
  if (sw) await new Promise((ok) => { const ch = new MessageChannel(); ch.port1.onmessage = ok; sw.postMessage({ type: "precache" }, [ch.port2]) })
  if (when === "hourly" && !document.hidden) { reloadWhenHidden = true; return }
  reload()
}
// A framed page (the site's demo, a deck scene) registers no worker of its own, but runs under the one a visit to the
// account registered: its snapshot goes stale like any other, and the frame is the page that reloads on the new one.
if (!framed) navigator.serviceWorker?.register("sw.js").catch(() => {})
update("launch").catch(() => {})
setInterval(() => update("hourly").catch(() => {}), 3600e3)
document.addEventListener("visibilitychange", () => { if (document.hidden && reloadWhenHidden) reload() })
// A module script runs while readyState is already "interactive": a microtask here would settle
// before an app's module registered, and its URL would fall back to Files. DOMContentLoaded is the
// first moment every deferred module has run.
if (document.readyState === "complete") queueMicrotask(settleApps)
else addEventListener("DOMContentLoaded", settleApps, { once: true })
