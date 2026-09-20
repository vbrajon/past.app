import { BASE, drive, gunzip, gzip } from "./drive.js"
import { concat, movie, pickThumbs, videoTrack } from "./mp4.js"
import { exifThumb, heifThumb } from "./embed.js"
import { playBlob, playStream, videoType } from "./video.js"

export const IMAGE = /\.(jpe?g|png|gif|webp|heic|heif|tiff?|bmp)$/i
export const VIDEO = /\.(mov|mp4|m4v|avi)$/i
const AUDIO = /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i
const PDF = /\.pdf$/i
const TEXT = /\.(txt|md|markdown|json|jsonc|js|mjs|ts|tsx|jsx|css|html|xml|svg|ya?ml|toml|ini|csv|tsv|log|sh|py|rb|go|rs|swift|kt|java|c|h|cc|cpp|hpp)$/i
export const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
export const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
export const CHIP = 26
const bootCode = new URLSearchParams(location.search).get("code")
// A ?code= link opens the public demo or a deck scene, never this device's drive: the phone's media stays out of it — the
// worker refuses its writes, and free-up must never trust its entries against the camera roll.
const showcase = !!bootCode
// Lazy: only the lock/unlock flow needs creds/recovery — never block first paint on it.
const HEALTH = { creds: 0, recovery: false }
const healthReady = fetch(`${BASE}/health`).then((r) => r.json()).then((h) => {
  Object.assign(HEALTH, h)
  state.creds = HEALTH.creds ?? 0
  if (state.session !== "unlocked") render()
}).catch(() => {})

// --- § glue: state, dispatch, render, app registry ---
// Core owns state + chrome and only ITERATES `apps`; it never names an optional
// section. An app registration may provide: title, paint(main), place() → header
// text/html, chrome(hdr) → bool (took the header over), act(act, el) →
// bool (consumed), input(e), escape(), extra() → after every shell paint,
// commands() → search chips (acts of the moment), settings() → html section for the Settings screen, pages() → { id: { title, meta(), html(), fill(main), open() } } behind it,
// footer() → html under the Files root (the drive's gauge), warm() → the search is about to open,
// sheet(s) → html for its own sheet kinds, find(id) → photo record, tick() → after each sync tick,
// flags() → page-side state the shells honour (publishDisk, with the journal version the File Provider pulls from), lightbox(overlay, id, video, signal) → adds to the viewer; `signal` aborts when it closes.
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
export const contributions = (hook) => Object.values(apps).map((a) => a[hook]?.() ?? "").filter(Boolean) // what every app answers to one hook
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
  sheet: null, // dialogs: { kind: "share", src, rec? } | { kind: "revert", at, entries }; the rest are pages (Settings)
  past: null, // time travel: { at, entries, view } — painted read-only instead of now
}

let pending = null
let unlocking = false
let nativeMiss = false
const $app = document.getElementById("app")
export const painted = { shell: "", app: "", path: "", sel: "", pal: null, query: "", entries: null }
window.addEventListener("drive-lock", () => { closePhoto(); dispatch({ type: "session", session: "locked" }) }) // an open video keeps reading otherwise
matchMedia("(min-width: 768px)").addEventListener("change", () => { painted.app = ""; render() }) // phone ↔ wide: columns appear or fold
// What went wrong on this page, kept across reloads and logouts: the last DIAG_MAX errors and boots, with the drive
// they happened on. A shell writes the same lines into its own log (Diag.swift), beside its scene changes and the
// deaths of this process — Settings › Crashes reads both.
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

function cancelled(e) {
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

export function tint(id) {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619)
  return (h >>> 0) % 8
}

// Past mark: three triangles, Drive palette. Same paths as www/icon.svg and the marketing sprite.
export function slot(n = 56) {
  return `<svg width="${n}" height="${n}" viewBox="0 0 24 24"><path fill="#fbbc04" d="M12 2.2 7.4 10.6h9.2z"/><path fill="#34a853" d="M6.8 11.6 2.2 20h9.2z"/><path fill="#4285f4" d="M17.2 11.6 12.6 20h9.2z"/></svg>`
}

const ICONS = {
  photos: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3.2" y="3.2" width="7.8" height="7.8" rx="1.6"/><rect x="13" y="3.2" width="7.8" height="7.8" rx="1.6"/><rect x="3.2" y="13" width="7.8" height="7.8" rx="1.6"/><circle cx="16.9" cy="16.9" r="3.9"/></svg>`,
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

// The search's own hits: where to go (every screen), what to do here and now (quick acts on the folder in view, the
// trash, a backup) — as chips, like the photo search's facets. Everything that is set once lives in Settings.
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
  // the drive can do anywhere. `here` is the folder's own name, so its acts read as sentences about it.
  const here = state.app === "files" && state.path !== "/" ? state.path.split("/").pop() : ""
  const mine = drive.link || state.past || !here ? [] : [
    ...(readOnlyAt(state.path) ? [] : [{ name: `Share ${here}`, act: "share-folder" }, { name: `Delete ${here}`, act: "rm-folder" }]),
    pins().includes(state.path) ? { name: `Stop keeping ${here} offline`, act: "unpin" } : { name: `Keep ${here} offline`, act: "pin" },
  ].filter((x) => !q || x.name.toLowerCase().includes(q))
  const cmds = drive.link ? [] : state.past ? [
    { name: "Back to now", act: "back-now" },
    { name: `Revert everything to ${pastLabel(state.past.at)}`, act: "revert" },
  ] : [
    { name: "Upload", act: "upload" },
    ...(drive.hasPhotos() && !showcase ? [{ name: "Backup photos", act: "backup" }, { name: "Free up space", act: "freeup" }] : []),
    { name: "Activity", act: "activity" },
    { name: "Shares", n: Object.keys(shares).length, act: "shares" },
    ...(Object.keys(trash).length ? [{ name: "Trash", n: Object.keys(trash).length, act: "trash" }, { name: "Empty Trash", act: "empty-trash" }] : []),
    ...Object.values(apps).flatMap((a) => a.commands?.() ?? []),
  ].filter((x) => !q || x.name.toLowerCase().includes(q))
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
  if (state.app !== "photos") $app.classList.remove("away")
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

// The search pane: the same surface as the photo search (photos.js) — the field in the header, what it finds under it.
// Chips for the screens and the acts, rows for the files a query names.
function paintPalette(overlay) {
  if (!state.palette) {
    if (painted.pal) { overlay.innerHTML = ""; painted.pal = false; painted.query = "" }
    return
  }
  const h = paletteHits(state.query, state.entries)
  const chips = (title, rows) => rows.length ? `<div class="facet"><div class="meta">${title}</div><div class="chips">${rows.map((x) => `<button class="chip" data-act="${esc(x.act ?? "go")}"${x.app ? ` data-app="${esc(x.app)}"` : ""}>${esc(x.name)}${x.n ? ` <span>${x.n}</span>` : ""}</button>`).join("")}</div></div>` : ""
  const hits = `<div class="facets">${chips(h.here ? `In ${h.here}` : "", h.mine)}${h.mine.length ? `<hr>` : ""}${chips("Go to", h.go)}${chips("Do", h.cmds)}</div>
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
  drive.nativeProvision().then(() => drive.publishDisk?.(owned, tombstones, flags())).catch(() => {})
  if (drive.hasFiles()) drive.nativeCall("backgroundGet").then((r) => { bgOn = !!r.on }, () => {})
  if (offerEnroll) { offerEnroll = false; void offerPasskey() }
}
export let bgOn = true // shells: unattended backup/index/replica allowed (the key in the enclave keychain)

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
  listThumbs().catch(() => {}) // one /ls of t/ gates every thumb read: asked now, beside the index, not after the first tile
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
  drive.publishDisk?.(owned, tombstones, flags())?.catch(() => {})
  // Compact when the delta grew, and at least once a day: that run snapshots and retires. From the store's own replay,
  // never from the cache: a young cache paints and runs the session (loadDrive), but what rewrites .index rereads it.
  if (!res.hadIndex || res.delta >= 50 || maintAt !== new Date().toISOString().slice(0, 10)) {
    (res.fromCache ? drive.loadDrive(null) : Promise.resolve(res))
      .then((truth) => drive.compact({ entries: truth.entries, tomb: truth.tomb, shares: truth.shares, trash: truth.trash, devices: truth.devices, maintAt: truth.maintAt }, truth.version))
      .then(() => { maintAt = new Date().toISOString().slice(0, 10) }, () => {})
  }
  ensureDevice().catch(() => {}) // offline: the record waits in the queue like any write
  if (Object.values(shares).some((s) => s.op === "follow")) await mountFollows()
  warmAtRest() // every path into a drive ends here: a restored session warms like a fresh unlock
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

function shareName(s) {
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
  if (s.kind === "revert") {
    const recs = drive.revertRecords(owned, s.entries)
    const puts = recs.filter((r) => r.op === "put").length
    const rms = recs[0]?.op === "rm" ? recs[0].ids.length : 0
    return `<h2>Revert to ${esc(pastLabel(s.at))}</h2>
      <div class="meta">${puts} file${puts === 1 ? "" : "s"} restored or moved back, ${rms} moved to Trash. Everything stays in Activity; nothing is destroyed.</div>
      <div class="row"><button class="go" data-act="revert-go">Revert</button><button class="alt" data-act="sheet-off">Cancel</button></div>`
  }
  return ""
}

function paintSheet(root) {
  if (painted.sheet === state.sheet) return
  painted.sheet = state.sheet
  if (!state.sheet) { root.innerHTML = ""; return }
  root.innerHTML = `<div class="scrim" data-act="sheet-off"></div><div class="sheet">${sheetHTML(state.sheet)}</div>`
}

// Settings pages the core owns: the drive's own log and its links. Each is a section id → { title, html(), fill(main) }.
let activity = null // the last ACTIVITY_DAYS' events, read on entry to the page
export const pages = {
  activity: {
    title: "Activity",
    meta: () => `What changed in the last ${ACTIVITY_DAYS} days; any moment of the drive, as it was`,
    open() { fillActivity() }, // the log as of now; what is in hand paints first
    html() {
      const rows = (activity ?? []).map((e) => `<div class="row"><div class="body"><div class="name">${esc(e.text)}</div><div class="meta">${esc(e.when)}</div></div>
        <button class="alt" data-act="view-at" data-at="${e.at - 1}">Before</button></div>`)
      return `<div class="section"><h2>Last ${ACTIVITY_DAYS} days${activity?.length >= ACTIVITY_MAX ? " · the newest" : ""}</h2>${activity ? rows.join("") || `<div class="row"><div class="meta">Nothing yet.</div></div>` : `<div class="row"><div class="meta">Loading…</div></div>`}</div>
        <div class="section"><h2>As it was</h2><div class="row"><input id="ac-at" type="datetime-local" /><button class="alt" data-act="view-at-input">View at</button></div></div>`
    },
    fill() { if (!activity) fillActivity() }, // a direct landing (reload): nothing in hand yet
  },
  shares: {
    title: "Shares",
    meta: () => { const n = Object.keys(shares).length; return n ? `${n} link${n === 1 ? "" : "s"}` : "Links to folders and files, links you follow" },
    html() {
      const rows = Object.entries(shares).map(([key, r]) => r.op === "follow"
        ? `<div class="row">${icon("shared")}<div class="body"><div class="name">${esc(r.name)}</div><div class="meta">followed · ${esc(new URL(r.host).host)}</div></div>
            <button class="alt" data-act="go-path" data-path="/Shared">Open</button><button class="alt" data-act="unshare" data-key="${esc(key)}">Unfollow</button></div>`
        : `<div class="row">${icon("share")}<div class="body"><div class="name">${esc(shareName(r))}</div><div class="meta" data-stats="${esc(r.sid)}">${shareMeta(r)}</div></div>
            <button class="alt" data-act="share-open" data-sid="${esc(r.sid)}">Link</button><button class="alt" data-act="unshare" data-key="${esc(key)}">Delete</button></div>`)
      return `<div class="section"><h2>Links</h2>${rows.join("") || `<div class="row"><div class="meta">No links yet. Share a folder from Search, or a file from its preview.</div></div>`}</div>
        <div class="section"><h2>Follow a link</h2><div class="row"><input id="sh-follow" placeholder="Paste a link to follow" /><input id="sh-follow-pw" type="password" autocomplete="off" placeholder="Password" style="flex:0 0 110px" /><button class="go" data-act="follow-go">Follow</button></div></div>`
    },
    fill(main) { fillShareStats(main) },
  },
  // Every device that wrote, by its name; the passkeys, and the codes hanging off them (quick unlock, `past login`).
  // `creds` comes from the authorizer on entry; the devices are the journal's.
  devices: {
    title: "Devices",
    meta: () => { const n = Object.keys(devices).length; return n ? `${n} device${n === 1 ? "" : "s"} wrote to this drive` : "The phones and computers on this drive, their passkeys and codes" },
    open() { fillCreds() },
    html() {
      const me = drive.deviceId()
      const files = {}
      for (const e of Object.values(owned)) if (e.by) files[e.by] = (files[e.by] || 0) + 1
      const labelOf = (id) => creds?.find((c) => c.id === id)?.label
      const rows = Object.entries(devices).sort((a, b) => b[1].seen - a[1].seen).map(([id, d]) => {
        const meta = [d.name ? d.model : "", id === me ? "this device" : "", `${(files[id] || 0).toLocaleString()} files`, d.seen ? `last ${pastLabel(d.seen)}` : "", d.cred && labelOf(d.cred) ? `passkey ${labelOf(d.cred)}` : ""].filter(Boolean).join(" · ")
        return `<div class="row"><div class="body"><div class="name">${esc(deviceName(id))}</div><div class="meta">${esc(meta)}</div></div><button class="alt" data-act="device-rename" data-id="${esc(id)}">Rename</button></div>`
      })
      // A quick-unlock code is named after its device id: show the device's name instead.
      const codeName = (c) => { const dev = c.label.match(/^device-([0-9a-f]{32})$/)?.[1]; return dev ? `${deviceName(dev)} · quick unlock` : c.label }
      const credRow = (c) => `<div class="row"><div class="body"><div class="name">${esc(c.passkey ? c.label : codeName(c))}</div><div class="meta">${esc([pastLabel(c.at), c.for ? `via ${labelOf(c.for) ?? "a passkey"}` : ""].filter(Boolean).join(" · "))}</div></div>${c.id === drive.credId() ? "" : `<button class="alt" data-act="cred-revoke" data-id="${esc(c.id)}">Revoke</button>`}</div>`
      const loading = `<div class="row"><div class="meta">Loading…</div></div>`
      return `<div class="section"><h2>Devices</h2>${rows.join("") || `<div class="row"><div class="meta">Nothing written yet.</div></div>`}</div>
        <div class="section"><h2>Passkeys</h2>${creds ? creds.filter((c) => c.passkey).map(credRow).join("") : loading}</div>
        <div class="section"><h2>Codes</h2>${creds ? creds.filter((c) => !c.passkey).map(credRow).join("") || `<div class="row"><div class="meta">None.</div></div>` : loading}</div>`
    },
    fill() { if (!creds) fillCreds() },
  },
}
let creds = null // GET /creds as of the last visit to Devices: { id, label, at, passkey, for? }
async function fillCreds() {
  try { creds = await drive.creds() } catch (e) { creds = []; alert(e.message) }
  if (state.path === "/devices") { painted.app = ""; render() }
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
async function doRevokeCred(id) {
  const c = creds?.find((c) => c.id === id)
  if (!confirm(`Revoke ${c?.label ?? id}? ${c?.passkey ? "Its quick-unlock codes go with it; that device asks for another passkey or the recovery code." : "That computer or device asks for another code."}`)) return
  await drive.revoke(id)
  creds = await drive.creds()
  state.creds = creds.filter((c) => c.passkey).length
  painted.app = ""; render()
}

// --- § history: the journal is the log; a snapshot + the journal is any past state ---

const ACTIVITY_DAYS = 7
const ACTIVITY_MAX = 200 // the newest records of the window: an import is thousands, a page is a screen or two

function pastLabel(at) {
  return new Date(at).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })
}

// One line per record. rm names come from the trash (still there within retention).
function describe(rec) {
  const name = (p) => (p || "").split("/").pop()
  if (rec.op === "put") return `Added ${name(rec.path)}`
  if (rec.op === "rm") {
    const ids = rec.ids || [rec.id]
    const first = name(trash[ids[0]]?.path ?? owned[ids[0]]?.path) || "a file"
    return ids.length === 1 ? `Deleted ${first}` : `Deleted ${first} and ${ids.length - 1} more`
  }
  if (rec.op === "mv") return `Moved ${name(rec.from)} → ${rec.to}`
  if (rec.op === "share") return `Shared ${shareName(rec)}`
  if (rec.op === "unshare") return "Deleted a link"
  if (rec.op === "follow") return `Followed ${rec.name}`
  if (rec.op === "unfollow") return "Unfollowed a link"
  const named = rec.op === "meta" && Object.values(rec.d || {}).find((r) => r.name)
  if (named) return `Named a device ${named.name}`
  return ""
}

let activityBusy = false
async function fillActivity() {
  if (activityBusy) return
  activityBusy = true
  try {
    const recs = await drive.journalSince(String(Date.now() - ACTIVITY_DAYS * 864e5), ACTIVITY_MAX)
    activity = []
    for (const [k, rec] of recs.reverse()) {
      const text = describe(rec)
      if (!text) continue // meta patches (placeholders, keys) are plumbing, not events
      const at = Number(k.split("-")[0])
      activity.push({ at, text, when: pastLabel(at) })
    }
  } catch (e) { activity = [{ at: 0, text: e.message, when: "" }] }
  finally { activityBusy = false }
  if (state.path === "/activity") { painted.app = ""; render() } // the page, if it is up
}

// Time travel: paint the drive as it was at `at`, read-only, with per-file Restore and a
// whole-drive Revert. Owned state keeps syncing underneath; leaving repaints now.
async function viewAt(at) {
  dispatch({ type: "busy", text: "Reading history…" })
  try {
    const st = await drive.stateAt(at)
    state.past = { at, entries: st.entries, view: Object.fromEntries(Object.entries(st.entries).map(([id, e]) => [id, { ...e, past: true }])) }
    adopt(owned)
    dispatch({ type: "go", app: "files", path: "/" })
  } catch (e) { alert(e.message) }
  finally { dispatch({ type: "busy", text: "" }) }
}

function leavePast() {
  state.past = null
  adopt(owned)
  dispatch({ type: "go", app: "files", path: "/" })
}

// A past file comes back as a put with its old fields — the object is still there within retention.
async function doRestorePast(id) {
  const e = state.past.entries[id]
  const rec = { op: "put", id, ...e }
  await drive.journal(rec)
  const entries = { ...owned }
  applyRec(entries, rec)
  state.past = null
  adopt(entries)
  dispatch({ type: "go", app: "files", path: e.path.slice(0, e.path.lastIndexOf("/")) || "/" })
  dispatch({ type: "sel", id })
}

async function doRevert(past) {
  dispatch({ type: "sheet", sheet: null })
  dispatch({ type: "busy", text: "Reverting…" })
  try {
    const entries = { ...owned }
    for (const rec of drive.revertRecords(owned, past.entries)) {
      await drive.journal(rec)
      applyRec(entries, rec)
    }
    state.past = null
    adopt(entries)
    dispatch({ type: "go", app: "files", path: "/" })
  } catch (e) { alert(e.message) }
  finally { dispatch({ type: "busy", text: "" }) }
}

// Access trace per link, from the authorizer: visits (opens), devices, last seen.
async function fillShareStats(root) {
  for (const el of root.querySelectorAll("[data-stats]")) {
    try {
      const st = await drive.api(`/share?id=${el.dataset.stats}`)
      if (!el.isConnected) return
      const devices = st.uses ? `${st.used} of ${st.uses} device${st.uses === 1 ? "" : "s"}` : `${st.devices} device${st.devices === 1 ? "" : "s"}`
      el.textContent = `${el.textContent} · ${st.visits} visit${st.visits === 1 ? "" : "s"} · ${devices}${st.last ? ` · ${ago(st.last)}` : ""}`
    } catch (e) { if (el.isConnected) el.textContent = e.status === 404 ? "missing on the authorizer" : el.textContent }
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
    else await drive.unshare(s.sid)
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
      const path = IMAGE.test(f.name)
        ? `${galleryAt()}/${new Date(when).getFullYear()}/${f.name}`
        : `${state.path === "/" ? "" : state.path.replace(/\/$/, "")}/${f.name}`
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
// The drive's own photos folder, in its casing (/photos written here, /Photos imported): the default gallery.
export function photosFolder() {
  const p = Object.values(state.entries).find((e) => /^\/photos\//i.test(e.path || ""))?.path
  return p ? p.slice(0, p.indexOf("/", 1)) : "/photos"
}
// Where a picture lands: the gallery open, the gallery folder Files is in, else the drive's own — by year under it.
function galleryAt() {
  if (state.app === "photos" && state.path !== "/") return state.path
  const root = "/" + (state.path.split("/")[1] || "")
  return state.app === "files" && GALLERY.test(root) ? root : photosFolder()
}

// Thumb cache: sealed under the MK like the index, disposable, wiped with the account. The first open is timed:
// the store is the suspect when a grid stays blurred (the Cache API paid 10 s here over 14k thumbs).
let storeOpenMs = -1
export async function thumbCache() {
  const t = performance.now()
  const c = await drive.sealed("drv-thumbs")
  if (storeOpenMs < 0) storeOpenMs = performance.now() - t
  return c
}
// Placeholder: ≤8px RGB packed [w, h, rgb…] → b64, ~70 chars carried by the journal
// entry (op meta) — the whole library's blurry grid ships inside .index, zero requests.
export function phOf(bmp) {
  const s = 8 / Math.max(bmp.width, bmp.height)
  const w = Math.max(1, Math.round(bmp.width * s))
  const h = Math.max(1, Math.round(bmp.height * s))
  const c = new OffscreenCanvas(w, h)
  const ctx = c.getContext("2d")
  ctx.drawImage(bmp, 0, 0, w, h)
  const d = ctx.getImageData(0, 0, w, h).data
  const out = new Uint8Array(2 + w * h * 3)
  out[0] = w
  out[1] = h
  for (let i = 0, o = 2; i < d.length; i += 4) { out[o++] = d[i]; out[o++] = d[i + 1]; out[o++] = d[i + 2] }
  return drive.b64enc(out)
}
export function phUrl(p) {
  if (p.phU !== undefined) return p.phU
  try {
    const b = drive.b64dec(p.ph)
    const w = b[0], h = b[1]
    const c = document.createElement("canvas")
    c.width = w
    c.height = h
    const img = new ImageData(w, h)
    for (let i = 2, o = 0; o < img.data.length; i += 3) { img.data[o++] = b[i]; img.data[o++] = b[i + 1]; img.data[o++] = b[i + 2]; img.data[o++] = 255 }
    c.getContext("2d").putImageData(img, 0, 0)
    p.phU = c.toDataURL("image/png")
  } catch { p.phU = "" }
  return p.phU
}
// Stage meta patches locally (ph placeholders, tk thumb keys), journal them in one batched
// { op: "meta", m } record — thousands of backfills cost a handful of journal files, not one each.
let metaPatch = {}
let metaTimer = null
export function stageMeta(id, patch) {
  const e = state.entries[id]
  if (e) for (const [k, v] of Object.entries(patch)) e[k] ??= v
  const p = apps.photos?.find?.(id)
  if (p && patch.ph && !p.ph) p.ph = patch.ph
  Object.assign(metaPatch[id] ??= {}, patch)
  clearTimeout(metaTimer)
  metaTimer = setTimeout(flushMeta, 4000)
  if (Object.keys(metaPatch).length >= 64) flushMeta()
}
export async function flushMeta() {
  clearTimeout(metaTimer)
  const m = metaPatch
  metaPatch = {}
  if (!Object.keys(m).length || !drive.mk) return
  try { await drive.journal({ op: "meta", m }) } catch { Object.assign(metaPatch, m) }
}
// The thumbnail the camera already wrote, when the file carries one big enough to stand in for a
// 384 px tile: a Range GET of the head (plus the item's extent for HEIC) instead of the whole
// original — 16 KB against 4 MB on a phone photo. Below 256 px it would show, so we pay the
// original instead. HEIC also comes through here because no browser but Safari decodes one.
// The file key rides the entry until compaction moves it to /.keys; without it plainRange reads
// the 64-byte head once more — still small reads, never the original.
const EMBED_MIN = 256
async function embedded(p, name) {
  const jpeg = /\.jpe?g$/i.test(name)
  const heic = /\.hei[cf]$/i.test(name)
  if ((!jpeg && !heic) || p.size == null) return null
  const path = `/o/${p.o}`
  const head = await drive.plainRange(path, 0, Math.min(p.size, 64 << 10), { size: p.size, k: p.k }) // meta/EXIF live at the front
  if (jpeg) {
    const t = exifThumb(head)
    if (!t) return null
    const bmp = await createImageBitmap(new Blob([t.bytes], { type: "image/jpeg" }))
    if (Math.max(bmp.width, bmp.height) < EMBED_MIN) { bmp.close(); return null }
    return oriented(bmp, t.orientation)
  }
  const t = heifThumb(head)
  if (!t || Math.max(t.width, t.height) < EMBED_MIN) return null
  const parts = []
  for (const [off, len] of t.ranges) {
    parts.push(off + len <= head.length ? head.subarray(off, off + len) : await drive.plainRange(path, off, off + len, { size: p.size, k: p.k }))
  }
  const frame = await decodeSample({ codec: t.codec, description: t.description }, concat(parts))
  return frame && oriented(frame)
}
// A VideoFrame is not drawable by phOf, and EXIF orientation is a promise the pixels do not keep:
// one draw settles both — the caller always gets a canvas it can measure and scale.
function oriented(src, orientation = 1) {
  const w = src.displayWidth ?? src.width, h = src.displayHeight ?? src.height
  const swap = orientation >= 5
  const c = new OffscreenCanvas(swap ? h : w, swap ? w : h)
  const ctx = c.getContext("2d")
  const turn = { 2: [-1, 1, 0], 3: [1, 1, 180], 4: [1, -1, 0], 5: [-1, 1, 90], 6: [1, 1, 90], 7: [-1, 1, 270], 8: [1, 1, 270] }[orientation] ?? [1, 1, 0]
  ctx.translate(c.width / 2, c.height / 2)
  ctx.rotate((turn[2] * Math.PI) / 180)
  ctx.scale(turn[0], turn[1])
  ctx.drawImage(src, -w / 2, -h / 2, w, h)
  src.close?.()
  return c
}
export async function genThumb(p) {
  const { id, o } = p
  const name = (p.path || p.name || state.entries[id]?.path || "").split("/").pop() || ""
  const bmp = await embedded(p, name).catch(() => null) || await createImageBitmap(new Blob([await drive.get(`/o/${o}`)]))
  stageMeta(id, { ph: phOf(bmp) })
  const t = await scaleBlob(bmp, 384, 0.7)
  bmp.close?.()
  const bytes = new Uint8Array(await t.arrayBuffer())
  if (drive.mk) {
    const tk = await drive.put(`/t/${o}`, bytes)
    rememberThumb(o)
    stageMeta(id, { tk })
  }
  return bytes
}
let firstThumbAt = false
let thumbHave = null
let thumbHaveP = null
const thumbMinted = new Set()
function rememberThumb(o) {
  thumbMinted.add(o)
  thumbHave?.add(o)
}
export const thumbKnown = (o) => thumbHave?.has(o) ?? true // sync, for the grid's pacing: unknown until the first /ls answers — then treated as held
export async function listThumbs(fresh = false) {
  if (thumbHave && !fresh) return thumbHave
  if (fresh) thumbHaveP = null
  thumbHaveP ||= drive.ls("/t").then((rows) => {
    thumbHave = new Set(rows.map((o) => o.path.slice(3)))
    for (const o of thumbMinted) thumbHave.add(o)
    return thumbHave
  }).catch((err) => { thumbHaveP = null; throw err })
  return thumbHaveP
}
// Cache/store thumb, or null when not minted yet — never falls back to the original.
// One /ls of t/ names the missing; a GET 404 per photo is the storm that listing avoids.
export async function thumbOnlyBytes(p) {
  if (!p?.o) return null
  const cache = await thumbCache()
  const key = `/t/${p.o}`
  const hit = cache && await cache.match(key)
  if (hit) return hit
  try { if (!(await listThumbs()).has(p.o)) return null } catch {}
  let bytes
  try { bytes = await drive.get(key) }
  catch (e) {
    if (e.status === 404 || /DRV1/.test(e.message || "")) { thumbHave?.delete(p.o); return null }
    throw e
  }
  rememberThumb(p.o)
  catchup.fetch.n++
  catchup.fetch.bytes += bytes.length
  cache?.put(key, bytes).catch(() => {})
  return bytes
}
// This device's catch-up since the drive opened, for Settings › This device: the open in phases (unlock → session →
// cache decrypt → parse → paint → journal), the thumbs fetched (counted where they land), the originals read (wire
// bytes, from resource timing: the same origin tells transferSize), and what the mint made of them (photos.js). RAM only.
export const catchup = { unlockAt: 0, sessionAt: 0, decryptAt: 0, cacheAt: 0, cached: false, saved: "", paintAt: 0, fetch: { at: 0, end: 0, n: 0, bytes: 0 }, originals: { n: 0, bytes: 0 }, make: { at: 0, end: 0, made: 0, failed: 0 } }
export const clock = (ms) => ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)}`
// "Opened in 5.1 s: unlock 0.3 s · decrypt 4.0 s · parse 0.2 s · paint 0.1 s · journal 3.9 s" — the row and the log.
export function openedText() {
  const c = catchup
  if (!c.paintAt) return ""
  const phases = [["unlock", c.unlockAt, c.sessionAt], [c.cached ? "decrypt" : "no cache", c.sessionAt, c.decryptAt], ...(c.cached ? [["parse", c.decryptAt, c.cacheAt]] : []), ["paint", c.cacheAt, c.paintAt], ["journal", c.paintAt, c.fetch.at]].filter(([, a, b]) => a && b)
  return `Opened in ${clock(c.paintAt - c.unlockAt)}: ${phases.map(([n, a, b]) => `${n} ${clock(b - a)}`).join(" · ")}${c.saved ? ` · index ${c.saved}` : ""}`
}
new PerformanceObserver((l) => {
  for (const e of l.getEntries()) if (e.name.includes(`${BASE}/o/o/`)) { catchup.originals.n++; catchup.originals.bytes += e.transferSize }
}).observe({ type: "resource" })
// Every thumb of the drive into the device cache at unlock — Files, Photos or nothing on screen.
// One /ls, signatures minted a slice at a time (one POST /sign per slice, not one per thumb),
// four GETs in flight, and the 8 px blur staged for every photo or video still missing one.
// A busy authorizer (429/503) stops the pass where it is; the next call resumes it.
// Then, and only then, the search tower: the model download never races the grid for bandwidth.
function warmAtRest() {
  // Best-effort persistence: without it a browser evicts this origin's caches under pressure
  // (WebKit after a week unused), and the whole library is downloaded again for nothing.
  navigator.storage?.persist?.().catch(() => {})
  // Newest first: the gallery opens on the latest months, and those tiles are the ones to have before the rest.
  const media = []
  for (const [id, e] of Object.entries(state.entries)) {
    const name = (e.path || "").split("/").pop() || ""
    if (!e.trash && (IMAGE.test(name) || VIDEO.test(name))) media.push({ id, o: e.o, ph: e.ph, t: e.t || e.mtime || 0 })
  }
  media.sort((a, b) => b.t - a.t)
  // A busy store (429/503) leaves the pass unfinished: come back for the rest rather than
  // waiting for the next unlock. The search tower starts only once nothing is left to warm.
  thumbsAllHere = false
  catchup.fetch.at ||= performance.now()
  const pass = () => warmThumbs(media).then((left) => {
    if (left) { setTimeout(pass, 60_000); return }
    catchup.fetch.end = performance.now()
    thumbsAllHere = true // every stored thumb is on the device: the index may read them now
    apps.photos?.mint?.() // the backlog of thumbs that do not exist yet, gallery open or not
    apps.photos?.kick?.()
    apps.photos?.warm?.()
  })
  pass()
}
let warming = null
let thumbsAllHere = false // the warm pass ran to its end since the last unlock or sync of new entries
export function warmThumbs(list) {
  warming ??= warmAll(list).catch(() => 0).finally(() => { warming = null })
  return warming
}
const warmed = new Set()
const SLICE = 512 // POST /sign takes 1..512 items (authz.ts): a 500-photo drive signs in one round trip
async function warmAll(list) {
  const have = await listThumbs()
  const cache = await thumbCache()
  const held = new Set(cache ? await cache.keys().catch(() => []) : []) // one call, not a read and a decrypt per thumb the device already holds
  const cold = []
  for (const p of list) {
    if (!have.has(p.o) || warmed.has(p.o)) continue
    if (!held.has(`/t/${p.o}`)) { cold.push(p); continue }
    warmed.add(p.o)
    if (!p.ph) await stagePh(p, await cache.match(`/t/${p.o}`))
  }
  // The grid's own reads come first: while tiles wait (apps.photos.pending), the pass holds its slot.
  const idle = async () => { while (apps.photos?.pending?.()) await new Promise((r) => setTimeout(r, 200)) }
  for (let at = 0; at < cold.length && !drive.paused(); at += SLICE) {
    const slice = cold.slice(at, at + SLICE)
    await Promise.all(slice.map((p) => drive.url("GET", `/t/${p.o}`).catch(() => {}))) // fills the cap cache in one go
    let i = 0
    await Promise.all(Array.from({ length: Math.min(4, slice.length) }, async () => {
      while (i < slice.length && !drive.paused()) {
        await idle()
        const p = slice[i++]
        try {
          const bytes = await thumbOnlyBytes(p)
          if (bytes) await stagePh(p, bytes)
          warmed.add(p.o)
        } catch (e) {
          // Bytes that will not decode are done with: leaving them cold downloads them again
          // every minute, for ever, on every open device. A busy store is the one reason to return.
          if (e?.status !== 429 && e?.status !== 503) warmed.add(p.o)
        }
      }
    }))
  }
  return cold.filter((p) => !warmed.has(p.o)).length
}
export const thumbsWarm = () => thumbsAllHere // every stored thumb is on this device — never true between two tries of the pass
export const thumbsFetching = () => !!warming // a pass is on the line now: Settings shows it instead of offering one
// The blur placeholder from thumb bytes already in hand: one 8 px decode, journalled in batch.
async function stagePh(p, bytes) {
  if (!p?.id || p.ph) return
  try {
    const bmp = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }))
    stageMeta(p.id, { ph: phOf(bmp) })
    bmp.close()
  } catch {}
}
export async function thumbBytes(p) {
  const got = await thumbOnlyBytes(p)
  if (got) return got
  const bytes = await genThumb(p)
  rememberThumb(p.o)
  const cache = await thumbCache()
  cache?.put(`/t/${p.o}`, bytes).catch(() => {})
  return bytes
}
export async function loadThumb(el, p) {
  const video = p.video || VIDEO.test(p.name || p.path || "")
  const bytes = video ? (await thumbOnlyBytes(p) || await genVideoThumb(p)) : await thumbBytes(p)
  if (!bytes) return
  p.url = p.url || URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }))
  if (el.isConnected) {
    el.onload = () => el.classList.add("on")
    el.src = p.url
  }
  stagePh(p, bytes) // an entry imported without one (Takeout, an older mint) gets its blur here
  if (!firstThumbAt) { // one line per session: where the wait before the first sharp tile went
    firstThumbAt = true
    performance.mark("photos:first-thumb")
    const grid = performance.getEntriesByName("photos:grid").at(-1)?.startTime
    diag.note(`first thumb ${grid ? clock(performance.now() - grid) : "?"} after the grid: store open ${clock(storeOpenMs)}${catchup.fetch.n ? ` · fetched ${catchup.fetch.n}` : " · held"}`)
  }
}
async function scaleBlob(bmp, max, quality) {
  const s = Math.min(1, max / Math.max(bmp.width, bmp.height))
  const canvas = new OffscreenCanvas(Math.round(bmp.width * s), Math.round(bmp.height * s))
  canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height)
  return canvas.convertToBlob({ type: "image/jpeg", quality })
}
const videoIdx = new Map()
async function videoIndex(p, signal) {
  if (videoIdx.has(p.o)) return videoIdx.get(p.o)
  if (p.size == null) return null
  const path = `/o/${p.o}`
  const headN = Math.min(p.size, 512 << 10)
  let buf = await drive.plainRange(path, 0, headN, { size: p.size, k: p.k, signal })
  let track = videoTrack(buf)
  if (!track && p.size > headN) {
    buf = await drive.plainRange(path, Math.max(0, p.size - (2 << 20)), p.size, { size: p.size, k: p.k, signal })
    track = videoTrack(buf)
  }
  // The same moov answers how long the film runs, and that is how many frames its strip holds.
  const idx = track ? { track, path, seconds: movie(buf)?.duration || 0 } : null
  videoIdx.set(p.o, idx)
  if (videoIdx.size > 16) videoIdx.delete(videoIdx.keys().next().value)
  return idx
}
// One decoder for a batch of keyframes: configuring and closing a hardware decoder per frame is
// what a renderer runs out of first (the player then finds none left for the picture it plays).
// Keyframes decode independently, so the frames come back in the order they went in.
async function decodeSamples(codec, datas) {
  if (typeof VideoDecoder === "undefined" || !codec?.codec || !datas.length) return []
  const configs = codec.description
    ? [{ codec: codec.codec, description: codec.description }, { codec: codec.codec.replace("hvc1", "hev1"), description: codec.description }]
    : [{ codec: codec.codec }]
  for (const config of configs) {
    try {
      if (!(await VideoDecoder.isConfigSupported(config)).supported) continue
      const out = []
      const dec = new VideoDecoder({ output: (f) => out.push(f), error: () => {} })
      dec.configure(config)
      datas.forEach((data, i) => dec.decode(new EncodedVideoChunk({ type: "key", timestamp: i * 1e6, data })))
      try { await dec.flush() } catch {}
      dec.close()
      if (out.length) return out
    } catch {}
  }
  return []
}
const decodeSample = async (codec, data) => (data?.length ? (await decodeSamples(codec, [data]))[0] ?? null : null)
// A decoded frame as the film shows it: WebCodecs hands over the sensor's picture, the track says how far it turns.
function picture(frame, rotation) {
  const w = frame.displayWidth ?? frame.width, h = frame.displayHeight ?? frame.height
  if (!rotation) return { src: frame, w, h }
  const quarter = rotation % 180 !== 0
  const c = new OffscreenCanvas(quarter ? h : w, quarter ? w : h)
  const ctx = c.getContext("2d")
  ctx.translate(c.width / 2, c.height / 2)
  ctx.rotate((rotation * Math.PI) / 180)
  ctx.drawImage(frame, -w / 2, -h / 2)
  return { src: c, w: c.width, h: c.height }
}
async function frameToJpeg(frame, max, rotation) {
  const { src, w, h } = picture(frame, rotation)
  const s = Math.min(1, max / Math.max(w, h))
  const canvas = new OffscreenCanvas(Math.round(w * s) || 1, Math.round(h * s) || 1)
  canvas.getContext("2d").drawImage(src, 0, 0, canvas.width, canvas.height)
  frame.close()
  return new Uint8Array(await (await canvas.convertToBlob({ type: "image/jpeg", quality: 0.7 })).arrayBuffer())
}
async function storeThumb(p, bytes) {
  rememberThumb(p.o)
  const cache = await thumbCache()
  cache?.put(`/t/${p.o}`, bytes).catch(() => {})
  if (drive.mk) drive.put(`/t/${p.o}`, bytes).then((tk) => stageMeta(p.id, { tk }), () => {})
  await stagePh(p, bytes)
  p.url = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }))
  const rec = apps.photos?.find?.(p.id)
  if (rec) rec.url = p.url
}
let videoThumbLock = Promise.resolve()
export async function genVideoThumb(p) {
  const run = videoThumbLock.then(() => genVideoThumbNow(p), () => genVideoThumbNow(p))
  videoThumbLock = run.catch(() => {})
  return run
}
async function genVideoThumbNow(p) {
  if (!p?.o || p.size == null || document.hidden) return null
  try {
    const idx = await videoIndex(p)
    const s = idx && pickThumbs(idx.track, 1)[0]
    if (!s) return null
    const data = await drive.plainRange(idx.path, s.off, s.off + s.size, { size: p.size, k: p.k })
    const frame = await decodeSample(idx.track.codec, data)
    if (!frame) return null
    const bytes = await frameToJpeg(frame, 384, idx.track.rotation)
    await storeThumb(p, bytes)
    return bytes
  } catch { return null }
}
// The filmstrip is minted once and kept: a frame every 2 seconds, 16 at most, each a 384²
// cell of one JPEG under t/<o>f. One object, one read — the strip a phone opens is the one a
// laptop decoded, and its cells are the pictures photo search ranks a section on.
const CELL = 384
const stripCount = (seconds) => Math.min(16, Math.max(2, Math.ceil((seconds || 0) / 2)))
const cellCanvas = new OffscreenCanvas(CELL, CELL)
async function squareJpeg(src, w, h) { // centre crop at the vision tower's own input size
  const side = Math.min(w, h)
  cellCanvas.getContext("2d").drawImage(src, (w - side) / 2, (h - side) / 2, side, side, 0, 0, CELL, CELL)
  return new Uint8Array(await (await cellCanvas.convertToBlob({ type: "image/jpeg", quality: 0.7 })).arrayBuffer())
}
async function cutStrip(bytes) { // a stored sheet back into its cells: cells are square, so height/width counts them
  const bmp = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }))
  const n = Math.max(1, Math.round(bmp.height / bmp.width))
  const ctx = cellCanvas.getContext("2d")
  const cells = []
  for (let i = 0; i < n; i++) {
    ctx.drawImage(bmp, 0, (i * bmp.height) / n, bmp.width, bmp.height / n, 0, 0, CELL, CELL)
    cells.push(new Uint8Array(await (await cellCanvas.convertToBlob({ type: "image/jpeg", quality: 0.7 })).arrayBuffer()))
  }
  bmp.close()
  return cells
}
async function stripStored(p) {
  if (!p?.o) return null
  const key = `/t/${p.o}f`
  const cache = await thumbCache()
  const hit = cache && await cache.match(key)
  if (hit) return hit
  try { if (!(await listThumbs()).has(`${p.o}f`)) return null } catch {}
  try {
    const bytes = await drive.get(key)
    cache?.put(key, bytes).catch(() => {})
    return bytes
  } catch (e) {
    if (e.status === 404 || /DRV1/.test(e.message || "")) { thumbHave?.delete(`${p.o}f`); return null }
    throw e
  }
}
// Decode the keyframes once, hand each cell over as it lands, keep the sheet for every device.
// A cell that will not decode ends the mint: a hole would shift every later frame off its moment.
async function mintStrip(p, signal, onCell) {
  const idx = await videoIndex(p, signal)
  if (!idx) return null
  const picks = pickThumbs(idx.track, stripCount(idx.seconds))
  const datas = []
  for (const s of picks) {
    if (signal?.aborted) return null
    datas.push(await drive.plainRange(idx.path, s.off, s.off + s.size, { size: p.size, k: p.k, signal }))
  }
  const frames = await decodeSamples(idx.track.codec, datas)
  if (frames.length !== picks.length) { frames.forEach((f) => f.close()); return null }
  const sheet = new OffscreenCanvas(CELL, CELL * frames.length)
  const ctx = sheet.getContext("2d")
  const cells = []
  for (let i = 0; i < frames.length; i++) {
    const { src, w, h } = picture(frames[i], idx.track.rotation)
    const side = Math.min(w, h)
    ctx.drawImage(src, (w - side) / 2, (h - side) / 2, side, side, 0, i * CELL, CELL, CELL)
    const cell = await squareJpeg(src, w, h)
    frames[i].close()
    cells.push(cell)
    onCell?.(i, cell)
  }
  const bytes = new Uint8Array(await (await sheet.convertToBlob({ type: "image/jpeg", quality: 0.7 })).arrayBuffer())
  rememberThumb(`${p.o}f`)
  ;(await thumbCache())?.put(`/t/${p.o}f`, bytes).catch(() => {})
  if (drive.mk) drive.put(`/t/${p.o}f`, bytes).catch(() => {})
  return cells
}
// The moments of a video as pictures: what photo search embeds, and what the strip shows.
export async function videoCells(p, signal) {
  const stored = await stripStored(p)
  return stored ? cutStrip(stored) : mintStrip(p, signal)
}
// The viewer's strip: the stored sheet lays every cell down at once, otherwise the keyframes
// are decoded here — once, and kept for every device that opens this film next.
async function fillStrip(p, bar, signal, live) {
  try {
    const stored = await stripStored(p)
    if (!live() || !bar) return
    const show = (fill) => (i, cell) => { if (live()) fill(i, URL.createObjectURL(new Blob([cell], { type: "image/jpeg" }))) }
    if (stored) {
      const cells = await cutStrip(stored)
      const fill = paintScrub(bar, cells.length)
      if (fill) cells.forEach((cell, i) => show(fill)(i, cell))
      return
    }
    const idx = await videoIndex(p, signal)
    if (!idx || !live()) return
    const fill = paintScrub(bar, stripCount(idx.seconds))
    if (fill) await mintStrip(p, signal, show(fill))
  } catch {}
}
// One JPEG from a frame the player already decoded — fallback when WebCodecs cannot.
async function capturePoster(el, p) {
  if (!el.videoWidth || p.url) return
  try {
    if (await thumbOnlyBytes(p)) return
    const bmp = await createImageBitmap(el)
    const t = await scaleBlob(picture(bmp, Number(el.dataset.rotate) || 0).src, 384, 0.7) // the element turns; its frames do not
    bmp.close()
    const bytes = new Uint8Array(await t.arrayBuffer())
    await storeThumb(p, bytes)
  } catch {}
}
function why(e) {
  if ((e?.status === 503 && drive.paused()) || e?.name === "TypeError") return "Not on this device" // api() says 503 offline; a presigned fetch dies raw
  if (e?.status === 503 || e?.status === 429) return "Storage busy, try again"
  if (e?.name === "OperationError" || e?.code === 3 || e?.code === 4) return "Couldn't open this video"
  const s = (e?.message || e?.name || (typeof e === "string" ? e : "")).trim()
  if (/DRV1/.test(s)) return "Couldn't open this video"
  return s || "Couldn't open"
}
// What the viewer could not show, said in its frame: a picture missing offline is not a dialog to dismiss.
function note(overlay, e) {
  const box = overlay.querySelector(".media")
  if (!box || box.querySelector(".note")) return
  box.insertAdjacentHTML("beforeend", `<div class="note">${esc(why(e))}</div>`)
}
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, "0")}`
// The strip is laid out empty at once; each cell drops into its slot as it arrives. A phone
// shows every other moment: sixteen tap targets across a narrow screen are none.
function paintScrub(bar, n) {
  const scrub = bar?.querySelector(".scrub")
  if (!scrub) return null
  const step = wide() || n <= 8 ? 1 : 2
  scrub.dataset.n = n
  scrub.innerHTML = Array.from({ length: Math.ceil(n / step) }, (_, s) => `<button type="button" class="slot" data-i="${s * step}"></button>`).join("")
  return (i, url) => {
    const slot = scrub.querySelector(`.slot[data-i="${i}"]`)
    if (!slot || slot.dataset.on) return
    const img = document.createElement("img")
    img.src = url
    img.alt = ""
    slot.append(img)
    slot.dataset.on = "1"
  }
}
function bindScrubVideo(overlay, v) {
  const bar = overlay.querySelector(".playbar")
  const scrub = bar?.querySelector(".scrub")
  if (!scrub) return
  const clock = bar.querySelector(".t")
  let said = -1 // the moment already announced: one "frame" per moment entered, tap or playback
  let ticked = 0 // last offer of the picture on screen, for films whose moments are minutes apart
  const ahead = () => { // seconds of picture past the playhead
    for (let i = 0; i < v.buffered.length; i++) if (v.buffered.start(i) <= v.currentTime && v.buffered.end(i) > v.currentTime) return v.buffered.end(i) - v.currentTime
    return 0
  }
  // The picture on screen, centre-cropped at the tower's input size: no read, no decode, the
  // frame is already there. Handed to whoever ranks, who decides whether it is worth a forward pass.
  const grab = async () => {
    if (!v.videoWidth) return null
    try {
      const bmp = await createImageBitmap(v)
      const bytes = await squareJpeg(bmp, bmp.width, bmp.height)
      bmp.close()
      return bytes
    } catch { return null }
  }
  const tick = () => {
    const n = Number(scrub.dataset.n) || 0
    if (!n) return
    const i = Math.min(n - 1, Math.floor((v.currentTime / (v.duration || 1)) * n))
    for (const s of scrub.children) s.classList.toggle("on", Number(s.dataset.i) <= i && Number(s.dataset.i) + (n / scrub.children.length) > i)
    if (clock) clock.textContent = `${fmtTime(v.currentTime)} / ${fmtTime(v.duration || 0)}`
    // A moment entered is a subject entered: whoever paints look-alikes ranks on it. Naming the
    // moment is free (its vector is stored), so it waits only on the picture not starving.
    const a = ahead()
    if (a <= 1) return
    if (i !== said) {
      said = i
      overlay.dispatchEvent(new CustomEvent("frame", { detail: { at: i, grab } }))
      ticked = Date.now()
      return
    }
    // Minutes between two indexed moments (a long film): offer the picture on screen every 5 s.
    // That one costs a forward pass, so it also waits for a player with seconds to spare.
    if (a > 3 && (v.duration || 0) / n > 5 && Date.now() - ticked > 5000) {
      ticked = Date.now()
      overlay.dispatchEvent(new CustomEvent("frame", { detail: { at: i, grab, tick: true } }))
    }
  }
  v.addEventListener("timeupdate", tick)
  v.addEventListener("loadedmetadata", tick)
  v.addEventListener("seeked", tick)
  scrub.addEventListener("click", (e) => {
    const slot = e.target.closest(".slot")
    if (!slot || !v.duration) return
    e.stopPropagation()
    v.currentTime = ((Number(slot.dataset.i) + 0.5) / (Number(scrub.dataset.n) || 1)) * v.duration
    if (v.paused) v.play().catch(() => {}) // a picked frame is a picked moment: the film runs from there, even after it ended
  })
}
// Playback starts on the first fragments and keeps reading behind the picture; a seek reads
// where it lands. Only a codec MSE refuses falls back to the whole object (playStream says so).
async function playVideo(overlay, id, e, name, warm, signal) {
  const p = { id, o: e.o, size: e.size, k: e.k, name }
  const live = () => overlay.isConnected && overlay.dataset.id === id && !signal?.aborted
  const bar = overlay.querySelector(".playbar")
  const load = overlay.querySelector(".playbar .load")

  const v = document.createElement("video")
  v.playsInline = true
  v.setAttribute("playsinline", "")
  if (warm?.url) v.poster = warm.url
  v.onerror = () => { if (live()) note(overlay, v.error) }
  v.onloadeddata = () => {
    if (!live()) return
    v.classList.add("on")
    v.play().catch(() => {})
    bindScrubVideo(overlay, v)
    if (!warm?.url && !p.url) capturePoster(v, p)
  }
  v.addEventListener("click", (ev) => {
    ev.stopPropagation()
    if (v.paused) v.play().catch(() => {}); else v.pause()
  })
  overlay.querySelector(".media")?.append(v)
  const progress = (got, n) => { if (load && n) load.style.width = `${Math.min(100, (got / n) * 100)}%` }
  const opts = { path: `/o/${e.o}`, size: e.size, k: e.k, signal, onProgress: progress }
  try {
    try {
      const stream = playStream(v, opts) // the MediaSource src is attached synchronously, so the tap that opened the viewer is still live here
      if (v.src) v.play().catch(() => {}) // WebKit grants playback to a gesture, never to the loadeddata that lands seconds later
      await stream
    } catch (err) {
      if (!err?.fallback) throw err
      if (!live()) return
      // Not an MSE codec: the whole object, with the poster and the progress bar standing in.
      console.error(`video ${name}: whole file (${err.message})`) // console.error: the iOS shell forwards it to its log
      await playBlob(v, { ...opts, type: videoType(name) })
    }
    if (!live()) return
    if (load) load.style.width = "0"
    // The strip only once the picture is up: playback reads first. Stored sheet if the drive
    // has one (one read, every cell at once), else decode the keyframes now and keep them.
    void fillStrip(p, bar, signal, live)
  } catch (err) {
    if (err?.name === "AbortError" || !live()) return
    note(overlay, err)
  }
}

// A Live Photo's motion: the clip plays once over its still, silent, and hands the picture back
// when it ends. No playbar, no storyboard — three seconds are not a film.
async function playLive(overlay, id, clip, signal) {
  const live = () => overlay.isConnected && overlay.dataset.id === id && !signal?.aborted
  const v = document.createElement("video")
  v.className = "live" // its own layer: opaque from the start (no frames yet, nothing to hide) and deaf to taps
  v.playsInline = true
  v.setAttribute("playsinline", "")
  v.muted = true
  v.onended = () => v.remove()
  overlay.querySelector(".media")?.append(v)
  try {
    const stream = playStream(v, { path: `/o/${clip.o}`, size: clip.size, k: clip.k, signal })
    if (v.src) v.play().catch(() => {})
    await stream
    if (!live()) v.remove()
  } catch {
    v.remove() // no motion this browser can fragment: the still is the photo
  }
}

// --- sync: poll the journal so every device converges; the app backs up photos and synced folders ---

let driveVersion = null // journal keys sort by time; set by boot()
let tombstones = {} // path → deleted-at ms, replayed from the journal; mirrors skip resurrecting these
let shares = {} // sid → share | follow record, replayed from the journal
export let devices = {} // device id → { model, cred?, name?, seen }, replayed from the journal; `by` on entries points here
export let trash = {} // id → deleted entry + at, replayed from the journal; painted under /Trash
let maintAt = "" // day of the last snapshot + retention pass (in .index)
export let owned = {} // my journal's entries; state.entries = owned + mounted + trash view
export let mounted = {} // sid → { id → entry } of each followed share, mounted under /Shared/<name>
let syncBusy = false
let folderSyncAt = 0

function photoPath(a) {
  return `/photos/${new Date(a.mtime || Date.now()).getFullYear()}/${a.name}`
}

function byPath(entries) {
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
const objOf = (id) => (state.entries[id] ?? owned[id] ?? trash[id]).o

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
const pickable = () => state.session === "unlocked" && !drive.link && !state.past && (state.app === "photos" || (state.app === "files" && (inTrash() || !readOnlyAt(state.path))))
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

// Delete permanently / Empty Trash: the entries leave the trash and their bytes go now (drive.purge).
async function doPurge(ids) {
  const known = ids.filter((id) => trash[id]) // a stale palette (another device emptied it) names ids the trash lost
  if (!known.length) throw new Error("The Trash is already empty")
  const what = known.length === 1 ? trash[known[0]].path.split("/").pop() : `${known.length} items`
  if (!confirm(`Delete ${what} permanently? This cannot be undone.`)) return
  dispatch({ type: "busy", text: "Deleting…" })
  try {
    const rec = await drive.purge({ entries: owned, trash }, known)
    const entries = { ...owned }
    applyRec(entries, rec)
    state.sel = ""
    state.pick = null
    adopt(entries)
    if (!Object.keys(trash).length && state.path.startsWith("/Trash")) dispatch({ type: "go", app: "files", path: "/" })
  } finally { dispatch({ type: "busy", text: "" }) }
}

// Index cache write: OPFS, not localStorage — a photo library's index passes WebKit's 5MB quota, and a silently
// failed write leaves a stale cache that every boot repaints (folders picked since then pop in ~1s late, forever).
// The whole state — trash for the cached paint, tomb/shares/devices/maintAt so a young cache replays as the store's
// own truth and .index stays on the store (drive.loadDrive).
async function saveIndex(entries, version) {
  try {
    await (await indexStore()).put("index", await gzip(new TextEncoder().encode(JSON.stringify({ entries, trash, tomb: tombstones, shares, devices, maintAt, version }))))
    catchup.saved = "saved"
  } catch (e) { catchup.saved = `write failed: ${e?.message || e}` } // a WebKit without createWritable would say so here, not boot "no cache" for ever in silence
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
}
async function localThumb(bytes, path) {
  let bmp
  if (IMAGE.test(path)) bmp = await createImageBitmap(new Blob([bytes]))
  else if (VIDEO.test(path)) {
    const track = videoTrack(bytes)
    const s = track && pickThumbs(track, 1)[0]
    if (s && s.off + s.size <= bytes.length) {
      const frame = await decodeSample(track.codec, bytes.subarray(s.off, s.off + s.size))
      if (frame) {
        const jpeg = await frameToJpeg(frame, 384, track.rotation)
        bmp = await createImageBitmap(new Blob([jpeg], { type: "image/jpeg" }))
        const ph = phOf(bmp)
        bmp.close()
        return { ph, bytes: jpeg }
      }
    }
    bmp = await videoBitmap(bytes)
  } else return
  const ph = phOf(bmp)
  const t = await scaleBlob(bmp, 384, 0.7)
  bmp.close()
  return { ph, bytes: new Uint8Array(await t.arrayBuffer()) }
}
function videoBitmap(bytes) {
  const v = document.createElement("video")
  v.muted = true
  v.playsInline = true
  const url = URL.createObjectURL(new Blob([bytes]))
  v.src = url
  return new Promise((res, rej) => {
    const done = (err, bmp) => { URL.revokeObjectURL(url); err ? rej(err) : res(bmp) }
    const t = setTimeout(() => done(new Error("video")), 4000)
    v.onloadeddata = () => createImageBitmap(v).then((bmp) => { clearTimeout(t); done(null, bmp) }, (e) => { clearTimeout(t); done(e) })
    v.onerror = () => { clearTimeout(t); done(v.error || new Error("video")) }
  })
}
async function saveObject(bytes, path, mtime, h = drive.hash(bytes)) {
  const id = drive.randId()
  let ph, tk
  if (IMAGE.test(path) || VIDEO.test(path)) {
    try {
      const got = await localThumb(bytes, path)
      if (got) {
        ph = got.ph
        tk = await drive.put(`/t/${id}`, got.bytes)
        rememberThumb(id)
      }
    } catch {} // undecodable here (HEIC…): thumb stays lazy
  }
  // The bytes first, the record second — one record, complete, and never an entry naming an object
  // that does not exist. An upload cut short leaves sealed bytes nobody names, which maintenance
  // reaps; the reverse left a grey tile in the gallery forever. Same order as the iOS shell.
  const k = await drive.put(`/o/${id}`, bytes)
  const rec = { op: "put", id, o: id, path, size: bytes.length, h, mtime, k, by: drive.deviceId(), ...(ph ? { ph, tk } : {}) }
  await drive.journal(rec)
  land(rec)
  if (tk) apps.photos?.kick?.()
  return rec
}

// Large media: seal straight from a native file in 64 KiB chunks; only ~4 MiB
// buffers cross the bridge, so the WebView process never holds a whole video.
const STREAM_MIN = 8 << 20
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

async function saveStream(fileId, size, path, mtime) {
  const id = drive.randId()
  const read = nativeReader(fileId)
  let ph, tk
  if (IMAGE.test(path) || VIDEO.test(path)) {
    try {
      const head = await read(0, Math.min(size, 2 << 20))
      const got = await localThumb(head, path)
      if (got) {
        ph = got.ph
        tk = await drive.put(`/t/${id}`, got.bytes)
        rememberThumb(id)
      }
    } catch {}
  }
  const sealed = await drive.putReader(`/o/${id}`, size, nativeReader(fileId))
  const rec = { op: "put", id, o: id, path, size, mtime, k: sealed.k, h: sealed.h, by: drive.deviceId(), ...(ph ? { ph, tk } : {}) }
  await drive.journal(rec)
  land(rec)
  if (tk) apps.photos?.kick?.()
  return rec
}

// Other devices write the same journal; replaying the delta IS cross-device sync.
export async function refreshDrive() {
  const delta = await drive.journalSince(driveVersion)
  if (!delta.length) return
  const entries = { ...owned }
  for (const [k, rec] of delta) { applyRec(entries, rec, Number(k.split("-")[0]) || 0); driveVersion = k }
  adopt(entries)
  void saveIndex(entries, driveVersion)
  drive.publishDisk?.(entries, tombstones, flags())?.catch(() => {})
}

// Up-sync every picked folder: new or newer local files become drive objects at /<folder>/<relpath>.
async function syncFolders() {
  if (!drive.hasFiles()) return
  const trees = (await drive.nativeCall("filesTrees").catch(() => null)) || []
  for (const t of trees) {
    const files = (await drive.nativeCall("filesList", { treeId: t.treeId }).catch(() => null)) || []
    const have = byPath(owned)
    for (const f of files) {
      if (f.dir) continue
      const path = `/${t.name}/${f.relpath}`
      const cur = have.get(path)
      if (!cur && tombstones[path] > f.mtime) continue // deleted on the drive after this local version: stay deleted
      if (cur && (cur.size === f.size || cur.mtime >= f.mtime)) continue
      const mtime = f.mtime || Date.now()
      let rec
      if (f.size > STREAM_MIN) {
        rec = await saveStream(f.id, f.size, path, mtime)
      } else {
        const r = await drive.nativeCall("filesRead", { id: f.id })
        rec = await saveObject(drive.b64dec(typeof r === "string" ? r : r.body), path, mtime)
      }
      if (cur) await drive.journal({ op: "rm", id: cur.id })
      const entries = { ...owned }
      applyRec(entries, rec) // a put over cur's path supersedes cur
      adopt(entries)
    }
  }
}

async function syncTick(force = false) {
  if (driveVersion == null || state.session !== "unlocked" || document.hidden || syncBusy || !drive.mk || drive.paused()) return
  syncBusy = true
  try {
    if (await drive.queue.size()) { await drive.queue.flush(); await queued() } // what was written offline goes up first, then its records come back with everyone else's
    await refreshDrive()
    for (const a of Object.values(apps)) await a.tick?.() // a layer's own per-tick work (import progress, pending links)
    if (force || Date.now() - folderSyncAt > 60_000) {
      folderSyncAt = Date.now()
      await syncFolders()
      await mountFollows()
    }
  } catch {} finally { syncBusy = false }
  autoMedia().catch(() => {})
  pinTick().catch(() => {})
}
// Writes waiting for the network, shown in the pill while nothing else is: the user knows the drive holds them.
let queueOpened = false // the first queue.size() is the session's first Cache API open: what it costs is logged once
async function queued() {
  const t = performance.now()
  const n = await drive.queue.size().catch(() => 0)
  if (!queueOpened) { queueOpened = true; diag.note(`queue open ${clock(performance.now() - t)} (first Cache API open)`) }
  const text = n ? `${n} change${n === 1 ? "" : "s"} waiting for the network` : ""
  if (state.busy === text || (state.busy && !/waiting for the network$/.test(state.busy))) return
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

// A long run the user must sit through (import, copy): one at a time, the tab warns before
// closing, the screen stays awake, the busy pill carries progress and the alert the outcome.
export async function attended(run) {
  if (mediaBusy) return
  mediaBusy = true
  const guard = (e) => { e.preventDefault(); e.returnValue = "" }
  let wake = null
  const hold = async () => { if (!document.hidden) try { wake = await navigator.wakeLock?.request("screen") } catch {} }
  addEventListener("beforeunload", guard)
  document.addEventListener("visibilitychange", hold)
  hold()
  try { alert(await run((text) => dispatch({ type: "busy", text }))) }
  catch (e) { alert(e.message) }
  finally {
    dispatch({ type: "busy", text: "" })
    removeEventListener("beforeunload", guard)
    document.removeEventListener("visibilitychange", hold)
    wake?.release().catch(() => {})
    mediaBusy = false
  }
}
export const failed = (errors) => (errors.length ? `\nFailed:\n${errors.slice(0, 5).join("\n")}${errors.length > 5 ? `\n…and ${errors.length - 5} more` : ""}` : "")

export let mediaBusy = false // one photo pipeline at a time: a second tap must not stack a run
export const backup = { total: 0, left: 0, at: 0 } // the camera roll against the drive, as of the last pass: what the footer says
// `auto` (unattended, see autoMedia): no palette, no dialogs — the busy pill is the only trace.
async function doBackup(auto = false) {
  if (!auto) dispatch({ type: "palette", open: false })
  if (mediaBusy) return
  mediaBusy = true
  await drive.nativeCall("bgStart", { title: "Backup in progress" }).catch(() => {})
  try {
    const list = (await drive.photosCall("photosList")) || []
    const have = new Set(Object.values(state.entries).map((e) => e.path))
    const todo = list.filter((a) => { const p = photoPath(a); return !have.has(p) && !(tombstones[p] > (a.mtime || 0)) })
    Object.assign(backup, { total: list.length, left: todo.length, at: Date.now() })
    // Weak-RTT networks: latency dominates, so keep 4 items in flight (journal
    // writers never collide by design) and repaint in batches, not per photo.
    const CONC = 4
    let started = 0, done = 0
    const failed = []
    const batch = {}
    const backupOne = async (a) => {
      const mtime = a.mtime || Date.now()
      const path = photoPath(a)
      let rec
      const exp = drive.hasFiles() && (await drive.photosCall("photosExport", { id: a.id }).catch(() => null))
      if (exp) {
        try {
          if (exp.size > STREAM_MIN) {
            rec = await saveStream(exp.path, exp.size, path, mtime)
          } else {
            const r = await drive.nativeCall("filesRead", { id: exp.path })
            rec = await saveObject(drive.b64dec(typeof r === "string" ? r : r.body), path, mtime)
          }
        } finally { await drive.nativeCall("tempRm", { id: exp.id }).catch(() => {}) }
      } else {
        const r = await drive.photosCall("photosRead", { id: a.id })
        rec = await saveObject(drive.b64dec(typeof r === "string" ? r : r.body), path, mtime)
      }
      drive.apply({ entries: batch }, rec)
    }
    await Promise.all(Array.from({ length: Math.min(CONC, todo.length) }, async () => {
      while (started < todo.length) {
        const a = todo[started++]
        try { await backupOne(a) } catch (e) {
          if (cancelled(e)) throw e
          failed.push(`${a.name}: ${e.message}`) // flaky network: keep going, report at the end
        }
        backup.left = todo.length - ++done
        dispatch({ type: "busy", text: `Backing up ${done}/${todo.length}` })
        if (done % 8 === 0) adopt({ ...owned, ...batch })
      }
    }))
    adopt({ ...owned, ...batch })
    dispatch({ type: "busy", text: "" })
    if (auto) return
    if (failed.length) alert(`Backed up ${todo.length - failed.length}/${todo.length}.\nFailed:\n${failed.slice(0, 5).join("\n")}${failed.length > 5 ? `\n…and ${failed.length - 5} more` : ""}`)
    else alert(todo.length ? `Backed up ${todo.length} items.` : "Everything is backed up.")
  } catch (e) {
    dispatch({ type: "busy", text: "" })
    if (!auto && !cancelled(e)) alert(e.message)
  } finally {
    mediaBusy = false
    await drive.nativeCall("bgEnd").catch(() => {})
  }
}

// Delete local media ONLY after the drive object is re-checked present (GET).
// `auto` keeps the last LOCAL_RETENTION days on the phone and stays silent.
async function doFreeup(auto = false) {
  if (!auto) dispatch({ type: "palette", open: false })
  if (mediaBusy) return
  mediaBusy = true
  try {
    const list = (await drive.photosCall("photosList")) || []
    const have = byPath(owned)
    const safe = []
    let n = 0
    const keepAfter = Date.now() - LOCAL_RETENTION
    for (const a of list) {
      const cur = have.get(photoPath(a))
      if (!cur || (auto && (a.mtime || 0) > keepAfter)) continue
      dispatch({ type: "busy", text: `Verifying ${++n}/${list.length}` })
      if (await drive.exists(`/o/${cur.o}`).catch(() => false)) safe.push(a.id)
    }
    dispatch({ type: "busy", text: "" })
    if (!safe.length) { if (!auto) alert("Nothing to free: no local item is verified on the drive."); return }
    const r = await drive.photosCall("photosDelete", { ids: safe })
    if (!auto) alert(`Freed ${r?.deleted ?? safe.length} items.`)
  } catch (e) {
    dispatch({ type: "busy", text: "" })
    if (!auto && !cancelled(e)) alert(e.message)
  } finally { mediaBusy = false }
}

// Phones, unattended while the app is open and visible: back up new media every AUTO_MS
// (silent), free media older than LOCAL_RETENTION once a month — iOS and Android confirm
// every deletion batch with a system dialog, so one batch a month is the cheapest honest
// cadence. A WebView never runs in the background; the shells' refresh tasks call syncTick.
const LOCAL_RETENTION = 30 * 864e5
const AUTO_MS = 6 * 3600e3
let autoAt = 0
async function autoMedia() {
  if (showcase || !drive.hasPhotos() || !drive.mk || mediaBusy || document.hidden || Date.now() - autoAt < AUTO_MS) return
  autoAt = Date.now()
  await doBackup(true)
  const month = new Date().toISOString().slice(0, 7)
  if (localStorage.driveFreedAt === month) return
  await doFreeup(true)
  try { localStorage.driveFreedAt = month } catch {}
}

async function doAddFolder() {
  dispatch({ type: "palette", open: false })
  try {
    const t = await drive.nativeCall("filesPickTree")
    dispatch({ type: "busy", text: `Syncing ${t.name}…` })
    await syncTick(true)
  } catch (e) {
    if (!cancelled(e) && !/cancelled/i.test(String(e?.message))) alert(e.message)
  } finally {
    dispatch({ type: "busy", text: "" })
  }
}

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
  const parts = [{ name: drive.link?.name ?? (state.past ? pastLabel(state.past.at) : BASE ? `Past / ${BASE.slice(1)}` : "Past"), path: "/" }]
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

// A root folder named Photos — or Photos-Pro, Photos 2019 — is a gallery: the Photos app opens on it, and its glyph says so.
const GALLERY = /^\/photos\b[^/]*$/i
function glyph(r) {
  if (!r.dir) return icon("file")
  if (r.path === "/Trash") return icon("trash")
  if (r.mount) return icon("shared")
  if (GALLERY.test(r.path) && apps.photos) return icon("photos")
  const n = r.name.toLowerCase()
  if (n === "notes") return icon("notes")
  if (n === "music") return icon("music")
  if (n === "videos" || n === "video") return icon("videos")
  return icon("folder")
}

function rowHTML(r, on) {
  const name = r.dir ? r.name.replace(/^./, (c) => c.toUpperCase()) : r.name
  const date = r.mtime ? new Date(r.mtime).toISOString().slice(0, 10) + " - " : ""
  const meta = date + (r.dir ? `${String(r.n).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} item${r.n === 1 ? "" : "s"}` : pretty(r.size))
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
  // A picture starts as its blur, a video as its thumb (fillPreview), the rest on the bare background: a tinted card
  // with a glyph that a text replaces a moment later would only blink. A file nothing here can show keeps the glyph.
  const media = kind === "image"
    ? `<div class="th t${tint(id)}" data-act="photo" data-id="${esc(id)}">${e.ph ? `<img class="blur" src="${phUrl(e)}" alt="">` : ""}<img data-fid="${esc(id)}" decoding="async" alt=""></div>`
    : kind === "file" ? `<div class="th t${tint(id)}"><div class="pv-glyph">${glyph({ dir: false, name })}</div></div>`
    : ""
  const acts = e.trash ? `<button class="alt" data-act="restore" data-id="${esc(id)}">Restore</button><button class="alt" data-act="purge" data-id="${esc(id)}">Delete</button>`
    : e.past ? `<button class="alt" data-act="restore-past" data-id="${esc(id)}">Restore</button>`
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

// Fill the async part of a painted preview: thumb for images (cache-first, backfills t/<id> via genThumb); the
// player for a video (the same streaming path as the viewer) or a sound; the original for text, html and pdf —
// only on explicit selection. A read that fails says so in the body: a card that stays blank tells nothing.
async function fillPreview(root, id) {
  const e = state.entries[id]
  if (!root || !e) return
  const name = (e.path || "").split("/").pop() || ""
  const kind = kindOf(name)
  const body = () => { const b = root.querySelector(`.pv[data-id="${CSS.escape(id)}"] .pv-body`); return b?.isConnected ? b : null }
  try {
    if (kind === "image") {
      const bytes = await thumbBytes({ id, o: e.o })
      if (!bytes) return
      const img = root.querySelector(`.pv[data-id="${CSS.escape(id)}"] img[data-fid]`)
      if (!img?.isConnected) return
      img.onload = () => img.classList.add("on")
      img.src = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }))
      return
    }
    if (kind === "file") return
    if (kind === "video") {
      const b = body()
      if (!b) return
      // WebKit paints nothing from a MediaSource until playback is asked for: the stored thumb stands in as the
      // poster until the first frame (playStream drops it when the clip turns: it would turn with it).
      b.innerHTML = `<div class="pv-video"><video class="pv-player" controls autoplay playsinline preload="metadata"></video></div>`
      const box = b.firstElementChild, v = box.firstElementChild
      const gone = new AbortController()
      new MutationObserver((_, mo) => { if (!v.isConnected) { mo.disconnect(); gone.abort(); v.pause(); v.removeAttribute("src"); v.load() } }).observe(root, { childList: true, subtree: true })
      thumbOnlyBytes({ id, o: e.o }).then((t) => { if (t && v.isConnected && !v.dataset.rotate && v.paused) v.poster = URL.createObjectURL(new Blob([t], { type: "image/jpeg" })) }).catch(() => {})
      bindFullscreen(box, v)
      const opts = { path: `/o/${e.o}`, size: e.size, k: e.k, type: videoType(name), signal: gone.signal }
      try {
        const stream = playStream(v, opts) // the MediaSource src is attached synchronously: the tap that selected the file is still the gesture
        if (v.src) v.play().catch(() => {})
        await stream
      } catch (err) { if (err?.fallback) await playBlob(v, opts); else throw err }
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
// The player's own fullscreen button fullscreens the <video>, where the UA sheet undoes the turn a clip needs
// (video.js data-rotate): the box goes fullscreen instead, the clip turned inside it. A phone follows the picture:
// a landscape film locks the screen landscape, a portrait one portrait, until fullscreen ends.
function bindFullscreen(box, v) {
  box.addEventListener("fullscreenchange", () => {
    const on = document.fullscreenElement
    if (on === v && v.dataset.rotate) { document.exitFullscreen().then(() => box.requestFullscreen()).catch(() => {}); return }
    if (!on) { screen.orientation?.unlock?.(); return }
    const turned = v.dataset.rotate === "90" || v.dataset.rotate === "270"
    const landscape = turned ? v.videoHeight > v.videoWidth : v.videoWidth > v.videoHeight
    screen.orientation?.lock?.(landscape ? "landscape" : "portrait").catch(() => {})
  })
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

// Lightbox for any image/video entry (kind derived from the path; the photos section only contributes the
// warm thumb URL when it is present). A header (Back, name, date) and, below, the look-alikes from the seek
// index in a carousel, four in view — tapping one opens it in place. A video never mounts an empty
let photoCtl
// Leaving the viewer: reads, decodes and the player stop here, not when their turn comes.
function closePhoto() {
  photoCtl?.abort()
  photoCtl = null
  for (const box of document.querySelectorAll(".lightbox.photo")) {
    box.querySelectorAll("video").forEach((v) => { v.pause(); v.removeAttribute("src"); v.load() })
    box.remove()
  }
}
async function openPhoto(id, overlay) {
  const e = state.entries[id]
  const name = (e?.path || "").split("/").pop() || ""
  const video = VIDEO.test(name)
  if (!e || (!IMAGE.test(name) && !video)) return
  photoCtl?.abort()
  photoCtl = new AbortController()
  const { signal } = photoCtl
  const warm = apps.photos?.find?.(id)
  const when = warm?.t || e.mtime
  const poster = warm?.url ? `<img class="warm" src="${warm.url}" alt="">` : ""
  const playbar = `<div class="playbar"><div class="load"></div><div class="scrub"></div><div class="t"></div></div>`
  const reuse = overlay?.isConnected
  if (reuse) {
    overlay.querySelectorAll("video").forEach((v) => { v.pause(); v.removeAttribute("src"); v.load(); v.remove() })
    overlay.querySelector(".ttl .app").textContent = name
    overlay.querySelector(".ttl .place").textContent = when ? new Date(when).toLocaleDateString() : ""
    overlay.querySelector(".media").innerHTML = video ? poster : `${poster}<img class="full" alt="">`
    overlay.querySelector(".playbar")?.remove()
    if (video) overlay.querySelector(".media").insertAdjacentHTML("afterend", playbar)
  } else {
    overlay = document.createElement("div")
    overlay.className = "lightbox photo"
    overlay.innerHTML = `<div class="hdr">
        <button class="ghost" data-act="close" aria-label="Back">${icon("back")}</button>
        <div class="ttl"><span class="app">${esc(name)}</span><span class="place">${when ? esc(new Date(when).toLocaleDateString()) : ""}</span></div>
        <div class="acts"></div>
      </div>
      <div class="media">${video ? poster : `${poster}<img class="full" alt="">`}</div>
      ${video ? playbar : ""}`
    overlay.addEventListener("click", (ev) => {
      const t = ev.target.closest("[data-act]")
      if (t?.dataset.act === "close" || ev.target.classList.contains("media")) closePhoto()
      else if (t?.dataset.act === "photo") openPhoto(t.dataset.id, overlay)
    })
    document.body.appendChild(overlay)
  }
  overlay.dataset.id = id
  for (const a of Object.values(apps)) a.lightbox?.(overlay, id, video, signal)
  if (video && !warm?.url) {
    thumbOnlyBytes({ id, o: e.o }).then((bytes) => {
      if (!bytes || !overlay.isConnected || overlay.dataset.id !== id || overlay.querySelector("video.on")) return
      const box = overlay.querySelector(".media")
      if (!box || box.querySelector(".warm")) return
      const img = document.createElement("img")
      img.className = "warm"
      img.alt = ""
      img.src = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }))
      box.prepend(img)
    }).catch(() => {})
  }
  try {
    if (video) { await playVideo(overlay, id, e, name, warm, signal); return }
    const bytes = await drive.get(`/o/${objOf(id)}`)
    if (!overlay.isConnected || overlay.dataset.id !== id) return
    const media = overlay.querySelector("img.full")
    if (!media) return
    media.onload = () => media.classList.add("on")
    media.onerror = async () => {
      media.onerror = null
      if (warm?.url) { media.remove(); return }
      try { media.src = URL.createObjectURL(new Blob([await drive.get(`/t/${objOf(id)}`)], { type: "image/jpeg" })) } catch {}
    }
    media.src = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }))
    if (warm?.live) void playLive(overlay, id, warm.live, signal) // the still is in: its motion can have the bandwidth now
  } catch (err) {
    if (err?.name === "AbortError") return
    note(overlay, err)
  }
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
  if (act === "recovery") {
    dispatch({ type: "palette", open: false })
    drive.revoke("recovery").catch(() => {}).then(() => drive.makeRecovery()).then((code) => alert(code)).catch((e) => alert(e.message))
    return
  }
  if (act === "computer") {
    // A code for `past login`: its own envelope, tied to this device's passkey (revoking either kills both), named after the machine.
    dispatch({ type: "palette", open: false })
    const name = prompt("Name of the computer (what `past login` will be called in Devices)", "laptop")?.trim()
    if (!name) return
    drive.makeRecovery(`cli-${name.replace(/[^\w.-]+/g, "-")}`, drive.credId() ?? undefined)
      .then((code) => { creds = null; alert(`On that computer:\n\n  ${/Windows/.test(navigator.userAgent) ? "irm past.app/cli.ps1 | iex" : "curl -fsSL past.app/cli.sh | sh"}\n  past login ${location.origin}${BASE} ${code}\n\nThe code is shown once. Revoke it from Devices.`) })
      .catch((e) => alert(e.message))
    return
  }
  if (act === "enroll") {
    dispatch({ type: "palette", open: false })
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
  if (act === "upload") { dispatch({ type: "palette", open: false }); document.getElementById("pick").click(); return }
  // The lock screen's `host/<handle>` line: another drive — a handle on this origin, or the full address of a self-hosted
  // one. The page moves there; on past.app the worker's handle cookie makes it this device's drive from then on
  // (drive.past.app/ redirects to it), so a shell that landed on the demo leaves it for good. Log out first: the palette has no switch.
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
  if (act === "logout") {
    dispatch({ type: "palette", open: false })
    drive.forget().catch(() => {}).then(() => { drive.lock(); dispatch({ type: "session", session: "locked" }) })
    return
  }
  if (act === "backup") { doBackup(); return }
  if (act === "freeup") { doFreeup(); return }
  if (act === "sync-folder") { doAddFolder(); return }
  if (act === "pin" || act === "unpin") {
    dispatch({ type: "palette", open: false })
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
  // Shells: on = the key sits in the enclave keychain for backup, index and the Files replica to run unattended;
  // off = Face ID is the only way to it, nothing runs without the app open. Republish so the toggle lands now.
  if (act === "background") {
    bgOn = !bgOn
    drive.nativeCall("backgroundSet", { on: bgOn }).then(() => drive.publishDisk?.(owned, tombstones, flags())).catch(() => {})
    painted.app = ""; render()
    return
  }
  if (act === "open-file") { dispatch({ type: "palette", open: false }); openBlob(t.dataset.id, t.dataset.name); return }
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
  if (act === "empty-trash") { dispatch({ type: "palette", open: false }); doPurge(Object.keys(trash)).catch((e) => alert(e.message)); return }
  if (act === "trash") { dispatch({ type: "go", app: "files", path: "/Trash" }); return }
  if (act === "activity") { activity = null; dispatch({ type: "go", app: "settings", path: "/activity" }); return }
  if (act === "view-at") { viewAt(Number(t.dataset.at)); return }
  if (act === "view-at-input") { const v = document.getElementById("ac-at").value; if (v) viewAt(new Date(v).getTime()); return }
  if (act === "back-now") { leavePast(); return }
  if (act === "revert") { dispatch({ type: "sheet", sheet: { kind: "revert", at: state.past.at, entries: state.past.entries } }); return }
  if (act === "revert-go") { doRevert(state.sheet); return }
  if (act === "restore-past") { doRestorePast(t.dataset.id).catch((e) => alert(e.message)); return }
  if (act === "shares") { dispatch({ type: "go", app: "settings", path: "/shares" }); return }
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
  if (act === "cred-revoke") { doRevokeCred(t.dataset.id).catch((e) => alert(e.message)); return }
  if (act === "follow-go") { const url = document.getElementById("sh-follow").value; if (url) doFollow(url, document.getElementById("sh-follow-pw").value); return }
  if (act === "go-path") { dispatch({ type: "go", app: "files", path: t.dataset.path }); return }
  if (act === "link-pw") {
    bootLink(linkSid, $app.querySelector("input.field").value).catch((e) => { state.lockErr = e.message; render() })
    return
  }
  if (act === "photo") { openPhoto(t.dataset.id); return }
  if (t.classList.contains("crumb") && t.dataset.path) { dispatch({ type: "go", app: "files", path: t.dataset.path }); return }
  if (t.classList.contains("q-row")) {
    if (t.dataset.dir === "1") {
      const p = t.dataset.path || ""
      dispatch(GALLERY.test(p) && apps.photos ? { type: "go", app: "photos", path: p } : { type: "go", app: "files", path: p })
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
  if (document.querySelector(".lightbox.photo")) closePhoto()
  else if (state.palette) dispatch({ type: "palette", open: false })
  else if (state.sheet) dispatch({ type: "sheet", sheet: null })
  else if (state.pick) dispatch({ type: "pick", off: true })
  else apps[state.app]?.escape?.()
})
addEventListener("popstate", () => {
  if (urlApp().startsWith("s/")) return
  dispatch({ type: "go", app: routeApp(), path: routePath() })
})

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
function paintScene(q) {
  const byPath = (p) => Object.keys(state.entries).find((id) => state.entries[id].path === p) || ""
  const scene = q.get("scene"), path = q.get("path") || "/"
  if (scene === "photos") { state.app = "photos"; if (q.has("q")) state.pq = q.get("q") } // ?q= opens the photo search on that query (photos.js turns seek on when it registers)
  else { state.app = "files"; state.path = path }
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
render() // the URL's app, locked or not, before the session answers
void start()
// Offline shell (sw.js): once installed, the page and its modules come from the device. Resolves under <base>,
// one worker per account. The iOS shell lists past.app as app-bound (WKAppBoundDomains), so it has one too.
if (!framed) navigator.serviceWorker?.register("sw.js").catch(() => {})
// A deploy (sw.js saw a script change): reload once the page is off screen and nothing is being written — never under
// the user's eyes (a reload means Face ID again on a phone), never under an upload or a backup. Else at the next launch.
navigator.serviceWorker?.addEventListener("message", (e) => {
  if (e.data?.type !== "update") return
  const when = () => { if (document.hidden && !state.busy && !syncBusy) location.reload() }
  when()
  document.addEventListener("visibilitychange", when)
})
// A module script runs while readyState is already "interactive": a microtask here would settle
// before apps/photos.js registered, and /photos would fall back to Files. DOMContentLoaded is the
// first moment every deferred module has run.
if (document.readyState === "complete") queueMicrotask(settleApps)
else addEventListener("DOMContentLoaded", settleApps, { once: true })
