import { BASE, drive } from "./drive.js"

const IMAGE = /\.(jpe?g|png|gif|webp|heic|heif|tiff?|bmp)$/i
const VIDEO = /\.(mov|mp4|m4v|avi)$/i
const AUDIO = /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i
const PDF = /\.pdf$/i
const TEXT = /\.(txt|md|markdown|json|jsonc|js|mjs|ts|tsx|jsx|css|html|xml|svg|ya?ml|toml|ini|csv|tsv|log|sh|py|rb|go|rs|swift|kt|java|c|h|cc|cpp|hpp)$/i
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const CHIP = 26
const bootCode = new URLSearchParams(location.search).get("code")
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
// commands() → palette entries, palette(q) → palette html, fillPalette(overlay),
// sheet(s) → html for its own sheet kinds, find(id) → photo record, tick() → after each sync tick.
const apps = {}
// A module the page loads after this one (a hosting layer's, never named here) registers the same way.
export function register(name, app) {
  apps[name] = app
  render()
}
// Optional-module slot: § seek-ui assigns it when www/seek.js loads. Everything
// else guards with seek?. — deleting the file or the section degrades, never breaks.
let seek = null

const state = {
  session: "locked", // locked | unlocking | code | unlocked
  lockErr: "",
  code: bootCode || "",
  canPasskey: false,
  creds: HEALTH.creds ?? 0,
  app: "files", // resolved from the URL at § boot, once apps are registered
  path: "/",
  sel: "", // selected file id — wide Files preview pane
  palette: false,
  pq: null, // in-app header search: null = closed, string = open query
  query: "",
  busy: "",
  entries: {},
  sheet: null, // dialogs: { kind: "share", src, rec? } | { kind: "shares" } | { kind: "activity", events? } | { kind: "revert", at, entries }
  past: null, // time travel: { at, entries, view } — painted read-only instead of now
}

let pending = null
let unlocking = false
let nativeMiss = false
const $app = document.getElementById("app")
const painted = { shell: "", app: "", path: "", sel: "", pal: null, query: "", entries: null }
window.addEventListener("drive-lock", () => dispatch({ type: "session", session: "locked" }))
matchMedia("(min-width: 768px)").addEventListener("change", () => { painted.app = ""; render() }) // phone ↔ wide: columns appear or fold

function fromPath() {
  const seg = (location.pathname.slice(BASE.length).replace(/\/$/, "") || "/").slice(1)
  return apps[seg] ? seg : "files"
}

function wide() {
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
      if (a.app) state.app = a.app
      if (a.path != null) state.path = a.path
      state.sel = ""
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
      if (state.app === "files" && state.path !== "/") {
        const p = state.path.split("/").filter(Boolean)
        p.pop()
        state.path = p.length ? "/" + p.join("/") : "/"
      } else if (state.app !== "files") {
        state.app = "files"
        state.path = "/"
      }
      state.sel = ""
      state.palette = false
      break
    case "sel":
      // Selecting a file in a shallower column closes the deeper ones: the path becomes its folder.
      if (a.path != null) state.path = a.path
      state.sel = state.sel === a.id ? "" : (a.id || "")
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
  render()
}

function pretty(n) {
  if (n == null) return "—"
  if (n < 1024) return n + " B"
  if (n < 1048576) return (n / 1024).toFixed(1) + " KB"
  if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB"
  return (n / 1073741824).toFixed(1) + " GB"
}

function tint(id) {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619)
  return (h >>> 0) % 8
}

// Past mark: three triangles, Drive palette. Same paths as www/icon.svg and the marketing sprite.
function slot(n = 56) {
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
  shared: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M3.5 7a2 2 0 0 1 2-2h3.6a2 2 0 0 1 1.6.8l.9 1.2h6.9a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2h-13a2 2 0 0 1-2-2z"/><path d="M12 16.5v-5M9.5 14l2.5-2.5 2.5 2.5" stroke-linecap="round"/></svg>`,
  trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M4.5 7h15M9.5 7V4.5h5V7M6.5 7l.8 12.5h9.4L17.5 7M10 10.5v6M14 10.5v6"/></svg>`,
}

function icon(name) { return ICONS[name] || ICONS.file }

function paletteHits(query, entries) {
  const q = query.trim().toLowerCase()
  const go = Object.entries(apps)
    .filter(([, a]) => a.title) // command-only modules (import, shares) have no screen to go to
    .map(([name, a]) => ({ name: a.title, app: name }))
    .filter((x) => !q || x.name.toLowerCase().includes(q))
  const files = [] // only under a query: an empty field lists nothing, the folders are a tap away
  if (q) for (const [id, e] of Object.entries(entries)) {
    const path = e.path || ""
    const name = path.split("/").pop() || ""
    if (!path.toLowerCase().includes(q) && !name.toLowerCase().includes(q)) continue
    files.push({ id, path, name, size: e.size })
    if (files.length >= 8) break
  }
  const n = Object.keys(shares).length
  const cmds = drive.link ? [] : state.past ? [
    { name: "Back to now", act: "back-now" },
    { name: `Revert everything to ${pastLabel(state.past.at)}`, act: "revert" },
  ] : [
    ...(state.app === "files" && state.path !== "/" && !readOnlyAt(state.path) ? [{ name: `Share folder ${state.path}`, act: "share-folder" }, { name: `Delete folder ${state.path}`, act: "rm-folder" }] : []),
    { name: "Activity", act: "activity" },
    { name: n ? `Shares (${n})` : "Shares", act: "shares" },
    ...(Object.keys(trash).length ? [{ name: `Trash (${Object.keys(trash).length})`, act: "trash" }] : []),
    { name: "Upload", act: "upload" },
    ...(drive.hasPhotos() ? [{ name: "Backup photos", act: "backup" }, { name: "Free up space", act: "freeup" }] : []),
    ...(drive.hasFiles() ? [{ name: "Add sync folder", act: "sync-folder" }] : []),
    { name: "Add passkey", act: "enroll" },
    { name: "Recovery code", act: "recovery" },
    { name: "Add a computer", act: "computer" },
    ...Object.values(apps).flatMap((a) => a.commands?.() ?? []),
  ].filter((x) => !q || x.name.toLowerCase().includes(q))
  return { go, files, cmds }
}

function render() {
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
  $app.className = "root"
  if (painted.shell !== "main") {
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
  const busy = $app.querySelector(".busy")
  if (state.busy) { busy.hidden = false; busy.textContent = state.busy }
  else busy.hidden = true

  paintChrome($app.querySelector(".hdr"))
  const main = $app.querySelector("#main")
  if (painted.app !== state.app || (state.app === "files" && (painted.path !== state.path || painted.sel !== state.sel)) || painted.entries !== state.entries) {
    painted.app = state.app
    painted.path = state.path
    painted.sel = state.sel
    painted.entries = state.entries
    ;(apps[state.app]?.paint ?? paintFiles)(main)
  }
  paintPalette($app.querySelector("#overlay"))
  paintSheet($app.querySelector("#sheet"))
  for (const a of Object.values(apps)) a.extra?.()
}

// The header: Back, app + place, Share. Search floats bottom-right on every screen (the gallery paints its own chrome).
const findFab = () => `<button class="ghost fab find" data-act="search" aria-label="Search">${icon("search")}</button>`
// The search bar: the field between its glyph and ✕ (clears, shown with text) + Cancel (leaves). `cls` names the field, `off`/`clear` the acts.
const searchBar = (cls, value, placeholder, off, clear) => `<div class="bar">${icon("search")}<input class="${cls}" type="search" placeholder="${placeholder}" autocomplete="off" value="${esc(value)}" /><button class="ghost clear" data-act="${clear}" aria-label="Clear">✕</button><button class="cancel" data-act="${off}">Cancel</button></div>`
function paintChrome(hdr) {
  if (apps[state.app]?.chrome?.(hdr)) return
  const back = state.app !== "files" || state.path !== "/" || !!(state.sel && wide())
  const place = apps[state.app]?.place?.() ?? ""
  const share = drive.mk && state.app === "files" && state.path !== "/" && !readOnlyAt(state.path)
  hdr.className = "hdr"
  hdr.innerHTML = `
    <button class="ghost" data-act="up">${back ? icon("back") : slot(20)}</button>
    <div class="ttl">
      <span class="app">${esc(apps[state.app]?.title ?? "Past")}</span>
      <span class="place">${place}</span>
    </div>
    <div class="acts">${share ? `<button class="ghost" data-act="share-folder" aria-label="Share folder">${icon("share")}</button>` : ""}</div>
    ${state.palette ? "" : findFab()}`
}

function paintPalette(overlay) {
  if (!state.palette) {
    if (painted.pal) { overlay.innerHTML = ""; painted.pal = false; painted.query = "" }
    return
  }
  const h = paletteHits(state.query, state.entries)
  const hits = `${h.go.length ? `<div class="grp">Go to</div>` : ""}
    ${h.go.map((x, i) => `<button class="${i === 0 && !state.query ? "hit on" : "hit"}" data-act="go" data-app="${x.app}"><span>${esc(x.name)}</span></button>`).join("")}
    ${Object.values(apps).map((a) => a.palette?.(state.query.trim()) ?? "").join("")}
    ${h.files.length ? `<div class="grp">Files</div>` : ""}
    ${h.files.map((f) => `<button class="hit" data-act="open-file" data-id="${esc(f.id)}" data-name="${esc(f.name)}"><span>${esc(f.name)}<span class="in">${f.path.split("/").slice(1, -1).map(esc).join(`<span class="sep">›</span>`)}</span></span><span class="k">${pretty(f.size)}</span></button>`).join("")}
    ${h.cmds.length ? `<div class="grp">Commands</div>` : ""}
    ${h.cmds.map((c) => `<button class="hit" data-act="${esc(c.act)}"><span>${esc(c.name)}</span></button>`).join("")}
    `
  if (painted.pal && overlay.querySelector(".palette")) {
    overlay.querySelector(".hits").innerHTML = hits.trim() // the bar stays: the field keeps its text and focus
    for (const a of Object.values(apps)) a.fillPalette?.(overlay)
    painted.query = state.query
    return
  }
  painted.pal = true
  painted.query = state.query
  overlay.innerHTML = `<div class="scrim" data-act="palette-off"></div>
    <div class="palette"><div class="hits">${hits.trim()}</div>${searchBar("q", state.query, "Search", "palette-off", "palette-clear")}</div>`
  // A deck frame never grabs focus (the keys belong to the deck) — except a search scene, whose point is the field.
  if (!framed || deckQ.get("scene") === "search") overlay.querySelector(".q")?.focus({ preventScroll: true })
  for (const a of Object.values(apps)) a.fillPalette?.(overlay)
}

// --- § services: session, thumbs, sync, backup — shared by every app ---

async function doUnlock(auto = false) {
  if (unlocking) return
  unlocking = true
  dispatch({ type: "err", err: "" })
  await healthReady // create-vs-unlock branches on creds/recovery
  await passkeyReady
  pending = null
  try {
    if (drive.hasFiles() && !nativeMiss) {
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
    if (!state.canPasskey) {
      if (!auto) dispatch({ type: "session", session: "code" })
      return
    }
    if (state.creds) {
      try {
        await drive.unlock()
        await finishUnlock()
        return
      } catch (e) {
        if (cancelled(e) || auto) return
        if (e?.needRecovery && e.cred) {
          pending = { cred: e.cred, prf: drive.wrapSecret(e.cred, e.prf), existing: true }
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
      const secret = drive.wrapSecret(cred, prf)
      if (first) {
        await drive.registerWith(cred, secret, navigator.platform || "device")
        state.creds++
        await finishUnlock()
        // The one moment the owner is surely here: the paper code, before anything else. Palette → Recovery code rotates it later.
        try { alert(`Your recovery code — the only way in from a device without this passkey. Keep it somewhere safe:\n\n${await drive.makeRecovery("paper")}`) } catch (e) { alert(e.message) }
        return
      }
      pending = { cred, prf: secret, existing: false }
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
            pending = { cred: e2.cred, prf: drive.wrapSecret(e2.cred, e2.prf), existing: true }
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
  dispatch({ type: "err", err: "" })
  try {
    await drive.recover(state.code)
    if (!pending?.cred) offerEnroll = true
    if (pending?.cred) {
      if (pending.existing) await drive.sealCurrent(pending.cred, pending.prf)
      else {
        await drive.enrollWith(pending.cred, pending.prf, navigator.platform || "device")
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
    await drive.enroll(navigator.platform || "device")
    state.creds++
    render()
  } catch (e) { if (!cancelled(e)) alert(e.message) }
}

async function finishUnlock() {
  pending = null
  state.code = ""
  state.lockErr = ""
  state.session = "unlocked"
  state.busy = "Loading…"
  render()
  try { await boot() }
  finally { state.busy = ""; render() }
  setTimeout(() => syncTick(), 1000) // first sync + unattended backup right after the first paint, not at the first 15 s tick
  // Not unlocked via Face ID: rotate this device's quick-unlock code (keychain), then republish with it.
  drive.nativeProvision().then(() => drive.publishDisk?.(owned, tombstones, { seek: !!seek?.enabled() })).catch(() => {})
  if (offerEnroll) { offerEnroll = false; void offerPasskey() }
}

async function boot() {
  const fp = await drive.fingerprint()
  for (const k of Object.keys(localStorage)) if (k.startsWith("driveIndex")) localStorage.removeItem(k) // pre-Cache-API home: WebKit's 5MB quota froze big indexes stale
  try {
    for (const k of await caches.keys()) if ((k.startsWith("drv-thumbs-") || k.startsWith("drv-index-") || k.startsWith("drv-seek-")) && !k.endsWith(`-${fp}`)) caches.delete(k)
    indexStore = await caches.open(`drv-index-${fp}`)
  } catch {}
  let cached = null
  try { cached = await (await indexStore.match("/index")).json() } catch {}
  if (cached?.entries) { trash = cached.trash ?? {}; adopt(cached.entries); performance.mark("boot:cache-paint") } // instant paint, same view as the store truth below (no late /Trash pop-in)
  // No cache: paint the index as soon as it is in (its own map: the replay mutates the store's, and photos()
  // caches by identity); the journal delta replays under the busy pill and repaints.
  const res = await drive.loadDrive(cached?.entries ? null : (idx) => { trash = idx.trash; adopt({ ...idx.entries }); performance.mark("boot:index-paint") })
  driveVersion = res.version
  tombstones = res.tomb
  shares = res.shares
  trash = res.trash
  maintAt = res.maintAt
  // Same (non-empty) version as the painted cache: keep object identity (thumb blob URLs live on).
  adopt(cached?.entries && cached.version && cached.version === res.version ? cached.entries : res.entries)
  void saveIndex(owned, res.version)
  drive.publishDisk?.(owned, tombstones, { seek: !!seek?.enabled() })?.catch(() => {})
  // Compact when the delta grew, and at least once a day: that run snapshots and retires.
  if (!res.hadIndex || res.delta >= 50 || maintAt !== new Date().toISOString().slice(0, 10)) {
    drive.compact({ entries: owned, tomb: tombstones, shares, trash, maintAt }, res.version).then(() => { maintAt = new Date().toISOString().slice(0, 10) }, () => {})
  }
  if (Object.values(shares).some((s) => s.op === "follow")) await mountFollows()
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

function ago(t) {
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
  if (s.kind === "activity") {
    const rows = (s.events ?? []).map((e) => `<div class="row"><div class="body"><div class="name">${esc(e.text)}</div><div class="meta">${esc(e.when)}</div></div>
      <button class="alt" data-act="view-at" data-at="${e.at - 1}">Before</button></div>`)
    return `<h2>Activity</h2>
      ${s.events ? rows.join("") || `<div class="meta">Nothing in the last ${ACTIVITY_DAYS} days.</div>` : `<div class="meta">Loading…</div>`}
      <div class="row"><input id="ac-at" type="datetime-local" /><button class="alt" data-act="view-at-input">View at</button></div>`
  }
  if (s.kind === "revert") {
    const recs = drive.revertRecords(owned, s.entries)
    const puts = recs.filter((r) => r.op === "put").length
    const rms = recs[0]?.op === "rm" ? recs[0].ids.length : 0
    return `<h2>Revert to ${esc(pastLabel(s.at))}</h2>
      <div class="meta">${puts} file${puts === 1 ? "" : "s"} restored or moved back, ${rms} moved to Trash. Everything stays in Activity; nothing is destroyed.</div>
      <div class="row"><button class="go" data-act="revert-go">Revert</button><button class="alt" data-act="sheet-off">Cancel</button></div>`
  }
  const rows = Object.entries(shares).map(([key, r]) => r.op === "follow"
    ? `<div class="row">${icon("shared")}<div class="body"><div class="name">${esc(r.name)}</div><div class="meta">followed · ${esc(new URL(r.host).host)}</div></div>
        <button class="alt" data-act="go-path" data-path="/Shared">Open</button><button class="alt" data-act="unshare" data-key="${esc(key)}">Unfollow</button></div>`
    : `<div class="row">${icon("share")}<div class="body"><div class="name">${esc(shareName(r))}</div><div class="meta" data-stats="${esc(r.sid)}">${shareMeta(r)}</div></div>
        <button class="alt" data-act="share-open" data-sid="${esc(r.sid)}">Link</button><button class="alt" data-act="unshare" data-key="${esc(key)}">Delete</button></div>`)
  return `<h2>Shares</h2>
    ${rows.join("") || `<div class="meta">No links yet. Open a folder and tap the share icon, or share a file from its preview.</div>`}
    <div class="row"><input id="sh-follow" placeholder="Paste a link to follow" /><input id="sh-follow-pw" type="password" autocomplete="off" placeholder="Password" style="flex:0 0 110px" /><button class="go" data-act="follow-go">Follow</button></div>`
}

function paintSheet(root) {
  if (painted.sheet === state.sheet) return
  painted.sheet = state.sheet
  if (!state.sheet) { root.innerHTML = ""; return }
  root.innerHTML = `<div class="scrim" data-act="sheet-off"></div><div class="sheet">${sheetHTML(state.sheet)}</div>`
  if (state.sheet.kind === "shares") fillShareStats(root)
  if (state.sheet.kind === "activity" && !state.sheet.events) fillActivity(state.sheet)
}

// --- § history: the journal is the log; a snapshot + the journal is any past state ---

const ACTIVITY_DAYS = 7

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
  return ""
}

async function fillActivity(sheet) {
  try {
    const recs = await drive.journalSince(String(Date.now() - ACTIVITY_DAYS * 864e5))
    const events = []
    for (const [k, rec] of recs.reverse()) {
      const text = describe(rec)
      if (!text) continue // meta patches (placeholders, keys) are plumbing, not events
      const at = Number(k.split("-")[0])
      events.push({ at, text, when: pastLabel(at) })
    }
    if (state.sheet === sheet) dispatch({ type: "sheet", sheet: { ...sheet, events } })
  } catch (e) { if (state.sheet === sheet) dispatch({ type: "sheet", sheet: { ...sheet, events: [{ at: 0, text: e.message, when: "" }] } }) }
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
    dispatch({ type: "sheet", sheet: { kind: "shares" } })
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
        ? `/photos/${new Date(when).getFullYear()}/${f.name}`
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

// Decrypted-thumb cache (Cache API), namespaced by MK fingerprint like the index
// cache: disposable, plaintext-on-device after unlock — same doctrine as the index cache.
let thumbStore = null
async function thumbCache() {
  if (thumbStore !== null) return thumbStore
  try { thumbStore = await caches.open(`drv-thumbs-${await drive.fingerprint()}`) }
  catch { thumbStore = undefined }
  return thumbStore
}
// Placeholder: ≤8px RGB packed [w, h, rgb…] → b64, ~70 chars carried by the journal
// entry (op meta) — the whole library's blurry grid ships inside .index, zero requests.
function phOf(bmp) {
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
function phUrl(p) {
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
function stageMeta(id, patch) {
  const e = state.entries[id]
  if (e) for (const [k, v] of Object.entries(patch)) e[k] ??= v
  const p = apps.photos?.find?.(id)
  if (p && patch.ph && !p.ph) p.ph = patch.ph
  Object.assign(metaPatch[id] ??= {}, patch)
  clearTimeout(metaTimer)
  metaTimer = setTimeout(flushMeta, 4000)
  if (Object.keys(metaPatch).length >= 64) flushMeta()
}
async function flushMeta() {
  clearTimeout(metaTimer)
  const m = metaPatch
  metaPatch = {}
  if (!Object.keys(m).length || !drive.mk) return
  try { await drive.journal({ op: "meta", m }) } catch { Object.assign(metaPatch, m) }
}
// Generate grid thumb (384px q0.7 ≈ Google-grid weight) + placeholder from the original.
async function genThumb({ id, o }) {
  const bmp = await createImageBitmap(new Blob([await drive.get(`/o/${o}`)]))
  stageMeta(id, { ph: phOf(bmp) })
  const t = await scaleBlob(bmp, 384, 0.7)
  bmp.close()
  const bytes = new Uint8Array(await t.arrayBuffer())
  if (drive.mk) drive.put(`/t/${o}`, bytes).then((tk) => stageMeta(id, { tk }), () => {})
  return bytes
}
let firstThumbAt = false
// Cache/store thumb, or null when not minted yet — never falls back to the original.
async function thumbOnlyBytes(p) {
  const cache = await thumbCache()
  const key = `/t/${p.o}`
  const hit = cache && await cache.match(key).catch(() => null)
  if (hit) return new Uint8Array(await hit.arrayBuffer())
  let bytes
  try { bytes = await drive.get(key) }
  catch (e) {
    if (e.status !== 404) throw e
    return null
  }
  cache?.put(key, new Response(bytes, { headers: { "content-type": "image/jpeg" } })).catch(() => {})
  return bytes
}
async function thumbBytes(p) {
  const got = await thumbOnlyBytes(p)
  if (got) return got
  const bytes = await genThumb(p)
  const cache = await thumbCache()
  cache?.put(`/t/${p.o}`, new Response(bytes, { headers: { "content-type": "image/jpeg" } })).catch(() => {})
  return bytes
}
async function loadThumb(el, p) {
  const bytes = await thumbBytes(p)
  p.url = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }))
  if (el.isConnected) {
    el.onload = () => el.classList.add("on")
    el.src = p.url
  }
  if (!firstThumbAt) { firstThumbAt = true; performance.mark("photos:first-thumb") }
}
async function scaleBlob(bmp, max, quality) {
  const s = Math.min(1, max / Math.max(bmp.width, bmp.height))
  const canvas = new OffscreenCanvas(Math.round(bmp.width * s), Math.round(bmp.height * s))
  canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height)
  return canvas.convertToBlob({ type: "image/jpeg", quality })
}

// --- sync: poll the journal so every device converges; the app backs up photos and synced folders ---

const SYNC_MS = 15000
let driveVersion = null // journal keys sort by time; set by boot()
let tombstones = {} // path → deleted-at ms, replayed from the journal; mirrors skip resurrecting these
let shares = {} // sid → share | follow record, replayed from the journal
let trash = {} // id → deleted entry + at, replayed from the journal; painted under /Trash
let maintAt = "" // day of the last snapshot + retention pass (in .index)
let owned = {} // my journal's entries; state.entries = owned + mounted + trash view
let mounted = {} // sid → { id → entry } of each followed share, mounted under /Shared/<name>
let indexStore = null // Cache API drv-index-<fp>; set by boot() — the index outgrows localStorage on big libraries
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

function applyRec(entries, rec, when = Date.now()) {
  drive.apply({ entries, tomb: tombstones, shares, trash }, rec, when)
}
// The object behind a painted or owned entry (live, trash, past, mount all carry o).
const objOf = (id) => (state.entries[id] ?? owned[id] ?? trash[id]).o

// `entries` = my journal (owned). The painted map adds followed shares mounted under
// /Shared/<name> and trashed entries under /Trash/<path>; only owned entries reach the
// journal, the index cache, the shells. No extras → same object (thumb URLs live on).
function adopt(entries) {
  owned = entries
  const extra = Object.values(mounted)
  if (Object.keys(trash).length) extra.push(Object.fromEntries(Object.entries(trash).map(([id, t]) => [id, { ...t, path: `/Trash${t.path}`, trash: true }])))
  state.entries = state.past ? state.past.view : extra.length ? Object.assign({}, entries, ...extra) : entries
  painted.entries = null
  render()
  drive.syncShares(shares, entries).catch(() => {})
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

// Delete = a journal rm; the entry waits in trash for RETENTION, its object untouched.
async function doDelete(ids) {
  const rec = { op: "rm", ids }
  await drive.journal(rec)
  const entries = { ...owned }
  applyRec(entries, rec)
  state.sel = ""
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

// Index cache write: Cache API, not localStorage — a photo library's index passes
// WebKit's 5MB quota, and a silently failed write leaves a stale cache that every
// boot repaints (folders picked since then pop in ~1s late, forever). Carries the
// trash: the cached paint shows /Trash exactly when the store truth will.
async function saveIndex(entries, version) {
  try { await indexStore.put("/index", new Response(JSON.stringify({ entries, trash, version }))) } catch {}
}

// Journal carries the object keys (k, tk): a later share needs no head read. `h` = sha-256 of
// the bytes: the identity behind every dedup (upload, import), computed once here if not given.
async function saveObject(bytes, path, mtime, h = drive.hash(bytes)) {
  const id = drive.randId()
  const k = await drive.put(`/o/${id}`, bytes)
  let ph, tk
  if (IMAGE.test(path)) {
    // Thumb + placeholder at upload: kills the later 404 → full-download fallback.
    try {
      const bmp = await createImageBitmap(new Blob([bytes]))
      ph = phOf(bmp)
      const t = await scaleBlob(bmp, 384, 0.7)
      bmp.close()
      tk = await drive.put(`/t/${id}`, new Uint8Array(await t.arrayBuffer()))
    } catch { ph = undefined } // undecodable here (HEIC…): thumb stays lazy
  }
  const rec = { op: "put", id, o: id, path, size: bytes.length, h, mtime, k, ...(ph ? { ph, tk } : {}) }
  await drive.journal(rec)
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
  const rec = { op: "put", id, o: id, path, size, mtime, ...(await drive.putReader(`/o/${id}`, size, nativeReader(fileId))) }
  await drive.journal(rec)
  return rec
}

// Other devices write the same journal; replaying the delta IS cross-device sync.
async function refreshDrive() {
  const delta = await drive.journalSince(driveVersion)
  if (!delta.length) return
  const entries = { ...owned }
  for (const [k, rec] of delta) { applyRec(entries, rec, Number(k.split("-")[0]) || 0); driveVersion = k }
  adopt(entries)
  void saveIndex(entries, driveVersion)
  drive.publishDisk?.(entries, tombstones, { seek: !!seek?.enabled() })?.catch(() => {})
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
  if (driveVersion == null || state.session !== "unlocked" || document.hidden || syncBusy || !drive.mk) return
  syncBusy = true
  try {
    await refreshDrive()
    for (const a of Object.values(apps)) await a.tick?.() // a layer's own per-tick work (import progress, pending links)
    if (force || Date.now() - folderSyncAt > 60_000) {
      folderSyncAt = Date.now()
      await syncFolders()
      await mountFollows()
    }
  } catch {} finally { syncBusy = false }
  autoMedia().catch(() => {})
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) syncTick() })
addEventListener("drive-journal", () => syncTick()) // the shell's Files extension just wrote the journal

// A long run the user must sit through (import, copy): one at a time, the tab warns before
// closing, the screen stays awake, the busy pill carries progress and the alert the outcome.
async function attended(run) {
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
const failed = (errors) => (errors.length ? `\nFailed:\n${errors.slice(0, 5).join("\n")}${errors.length > 5 ? `\n…and ${errors.length - 5} more` : ""}` : "")

let mediaBusy = false // one photo pipeline at a time: a second tap must not stack a run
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
        dispatch({ type: "busy", text: `Backing up ${++done}/${todo.length}` })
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
  if (!drive.hasPhotos() || !drive.mk || mediaBusy || document.hidden || Date.now() - autoAt < AUTO_MS) return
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
  const parts = [{ name: drive.link?.name ?? (state.past ? pastLabel(state.past.at) : "Past"), path: "/" }]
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

function glyph(r) {
  if (!r.dir) return icon("file")
  if (r.path === "/Trash") return icon("trash")
  if (r.mount) return icon("shared")
  const n = r.name.toLowerCase()
  if (n === "photos") return icon("photos")
  if (n === "notes") return icon("notes")
  if (n === "music") return icon("music")
  if (n === "videos" || n === "video") return icon("videos")
  return icon("folder")
}

function rowHTML(r, on) {
  const name = r.dir ? r.name.replace(/^./, (c) => c.toUpperCase()) : r.name
  const date = r.mtime ? new Date(r.mtime).toISOString().slice(0, 10) + " - " : ""
  const meta = date + (r.dir ? `${String(r.n).replace(/\B(?=(\d{3})+(?!\d))/g, ",")} item${r.n === 1 ? "" : "s"}` : pretty(r.size))
  return `<button class="q-row${on ? " on" : ""}" data-dir="${r.dir ? "1" : "0"}" data-path="${esc(r.path || "")}" data-id="${esc(r.id || "")}" data-name="${esc(r.name)}" data-n="${r.n || 0}" data-size="${r.size || 0}">
    ${glyph(r)}
    <div class="body"><div class="name">${esc(name)}</div><div class="meta">${esc(meta)}</div></div>
    <div class="${r.dir ? "chev" : "chev off"}">›</div>
  </button>`
}

// --- file preview: pane on wide, overlay on phone; thumbs/ph reused, originals only on demand ---

function kindOf(name) {
  if (IMAGE.test(name)) return "image"
  if (VIDEO.test(name)) return "video"
  if (AUDIO.test(name)) return "audio"
  if (PDF.test(name)) return "pdf"
  if (TEXT.test(name)) return "text"
  return "file"
}

function previewHTML(id, closable = false) {
  const e = state.entries[id]
  if (!e) return ""
  const name = (e.path || "").split("/").pop() || ""
  const kind = kindOf(name)
  const when = e.mtime ? new Date(e.mtime).toLocaleDateString() : ""
  // image/video open the full original in the lightbox; blur ph paints instantly, thumb crossfades in
  const media = kind === "image"
    ? `<div class="th t${tint(id)}" data-act="photo" data-id="${esc(id)}">${e.ph ? `<img class="blur" src="${phUrl(e)}" alt="">` : ""}<img data-fid="${esc(id)}" decoding="async" alt=""></div>`
    : kind === "video"
      ? `<div class="th t${tint(id)}" data-act="photo" data-id="${esc(id)}"><div class="pv-glyph">${icon("videos")}</div></div>`
      : `<div class="th t${tint(id)}"><div class="pv-glyph">${glyph({ dir: false, name })}</div></div>`
  return `<div class="pv" data-id="${esc(id)}">
    <div class="pv-body">${media}</div>
    <div class="pv-head">
      <div class="body"><div class="pv-name">${esc(name)}</div><div class="pv-meta">${esc(pretty(e.size))}${when ? " · " + esc(when) : ""}</div></div>
      ${e.trash ? `<button class="go" data-act="restore" data-id="${esc(id)}">Restore</button>`
      : e.past ? `<button class="go" data-act="restore-past" data-id="${esc(id)}">Restore</button>`
      : drive.mk && !e.mount ? `<button class="go" data-act="share-file" data-id="${esc(id)}">Share</button><button class="alt" data-act="rm" data-id="${esc(id)}">Delete</button>` : ""}
      <button class="go" data-act="download" data-id="${esc(id)}" data-name="${esc(name)}">Download</button>
      ${closable ? `<button class="ghost" data-act="pv-close" aria-label="Close">✕</button>` : ""}
    </div>
  </div>`
}

// Fill the async part of a painted preview: thumb for images (cache-first, backfills
// t/<id> via genThumb), original fetch for text/pdf/audio — only on explicit selection.
async function fillPreview(root, id) {
  const e = state.entries[id]
  if (!root || !e) return
  const name = (e.path || "").split("/").pop() || ""
  const kind = kindOf(name)
  try {
    if (kind === "image") {
      const bytes = await thumbBytes({ id, o: e.o })
      const img = root.querySelector(`.pv[data-id="${CSS.escape(id)}"] img[data-fid]`)
      if (!img?.isConnected) return
      img.onload = () => img.classList.add("on")
      img.src = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }))
      return
    }
    if (kind === "video" || kind === "file") return
    if (kind === "text" && (e.size ?? 0) > 262144) return // oversized text keeps the tint card
    const bytes = await drive.get(`/o/${e.o}`)
    const body = root.querySelector(`.pv[data-id="${CSS.escape(id)}"] .pv-body`)
    if (!body?.isConnected) return
    if (kind === "text") body.innerHTML = `<pre class="pv-text">${esc(new TextDecoder().decode(bytes))}</pre>`
    else if (kind === "pdf") body.innerHTML = `<iframe class="pv-frame" src="${URL.createObjectURL(new Blob([bytes], { type: "application/pdf" }))}"></iframe>`
    else body.innerHTML = `<audio controls src="${URL.createObjectURL(new Blob([bytes]))}"></audio>`
  } catch {}
}

function paintFiles(main) {
  const isWide = wide()
  const cs = cols(state.path, state.entries, isWide)
  const sel = isWide && state.entries[state.sel] ? state.sel : ""
  const split = isWide && (cs.length > 1 || sel)
  const prev = [...main.querySelectorAll("#files-split .pane")].map((p) => p.scrollTop)
  const panes = cs.map((c) => c.rows.map((r) => rowHTML(r, r.dir ? isOnPath(r.path, state.path) : r.id === sel)).join(""))
  main.innerHTML = `<div class="view"><div class="${split ? "split" : ""}" id="files-split">
    ${split
      ? panes.map((p) => `<div class="pane">${p}</div>`).join("") + (sel ? `<div class="pane pv-pane">${previewHTML(sel)}</div>` : "")
      : panes[0]}
  </div></div>`
  const el = main.querySelector("#files-split")
  if (split && el) {
    el.querySelectorAll(".pane").forEach((p, i) => { if (prev[i]) p.scrollTop = prev[i] })
    el.scrollLeft = el.scrollWidth
  }
  if (sel) fillPreview(el, sel)
}

// Lightbox for any image/video entry (kind derived from the path; the photos section only contributes the
// warm thumb URL when it is present). A header (Back, name, date) and, below, the look-alikes from the seek
// index in a carousel, four in view — tapping one opens it in place.
async function openPhoto(id) {
  const e = state.entries[id]
  const name = (e?.path || "").split("/").pop() || ""
  const video = VIDEO.test(name)
  if (!e || (!IMAGE.test(name) && !video)) return
  const warm = apps.photos?.find?.(id)
  const when = warm?.t || e.mtime
  const overlay = document.createElement("div")
  overlay.className = "lightbox photo"
  overlay.innerHTML = `<div class="hdr">
      <button class="ghost" data-act="close" aria-label="Back">${icon("back")}</button>
      <div class="ttl"><span class="app">${esc(name)}</span><span class="place">${when ? esc(new Date(when).toLocaleDateString()) : ""}</span></div>
      <div class="acts"></div>
    </div>
    <div class="media">${video ? `<video controls autoplay></video>` : `<img alt="">`}</div>`
  overlay.addEventListener("click", (ev) => {
    const t = ev.target.closest("[data-act]")
    if (t?.dataset.act === "close" || ev.target.classList.contains("media")) overlay.remove()
    else if (t?.dataset.act === "photo") { overlay.remove(); openPhoto(t.dataset.id) }
  })
  document.body.appendChild(overlay)
  const media = overlay.querySelector("video, img")
  if (warm?.url) media.src = warm.url
  if (seek?.enabled() && !video) seek.load().then(() => {
    const ids = seek.similar(id, 24).filter((x) => x !== id && findPhoto(x)?.image)
    if (!ids.length || !overlay.isConnected) return
    overlay.insertAdjacentHTML("beforeend", `<div class="similar">${ids.map((x) => tileHTML(findPhoto(x))).join("")}</div>`)
    sweepSoon()
  }).catch(() => {})
  try {
    const bytes = await drive.get(`/o/${objOf(id)}`)
    if (!video) media.onerror = async () => {
      // HEIC/TIFF originals Chrome cannot decode: keep the 384px JPEG thumb view.
      media.onerror = null
      if (warm?.url) { media.src = warm.url; return }
      try { media.src = URL.createObjectURL(new Blob([await drive.get(`/t/${objOf(id)}`)], { type: "image/jpeg" })) } catch {}
    }
    media.src = URL.createObjectURL(new Blob([bytes], { type: video ? "video/mp4" : "image/jpeg" }))
  } catch (err) { alert(err.message) }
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
    if (!t) { if (e.target === overlay) overlay.remove(); return }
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

// ------------------------------------------------------------------
// Everything below is OPTIONAL. Each § block registers into `apps`;
// delete a block (or www/seek.js) and the app above still boots —
// core never references a symbol defined below this line.
// ------------------------------------------------------------------

// --- § photos: gallery, rail, virtual grid, photo search (meta + seek) ---

function photoMonths(entries) {
  const by = {}
  const yearCounts = {}
  for (const [id, e] of Object.entries(entries)) {
    const path = e.path || ""
    const name = path.split("/").pop() || ""
    const image = IMAGE.test(name)
    const video = VIDEO.test(name)
    if ((!image && !video) || e.trash) continue
    const seg = path.match(/^\/photos\/(\d{4})\//)
    const t = e.t // EXIF taken (ms) — truth; path year + filename date are heuristics for the rest
    const d = new Date(t || e.mtime || 0)
    const year = t ? String(d.getFullYear()) : seg ? seg[1] : String(d.getFullYear())
    const m = (t ? d.getMonth() + 1 : name.match(/^\d{4}-(\d{2})-\d{2}/) ? Number(RegExp.$1) : d.getMonth() + 1) || 1
    ;(by[year] ||= {})[m] ||= []
    by[year][m].push({ id, o: e.o, path, size: e.size, mtime: e.mtime, t, cam: e.cam, ph: e.ph, name, image, video })
    yearCounts[year] = (yearCounts[year] || 0) + 1
  }
  const years = Object.keys(by).sort((a, b) => b - a)
  const months = []
  for (const year of years) {
    for (const m of Object.keys(by[year]).map(Number).sort((a, b) => b - a)) {
      by[year][m].sort((a, b) => (b.t || b.mtime || 0) - (a.t || a.mtime || 0))
      months.push({ year, m, label: `${MONTHS_SHORT[m - 1]} ${year}`, items: by[year][m] })
    }
  }
  const total = Object.values(yearCounts).reduce((a, b) => a + b, 0)
  return { by, years, months, yearCounts, total }
}

let photoCache = null
function photos() {
  if (photoCache && photoCache.entries === state.entries) return photoCache
  const value = photoMonths(state.entries)
  value.entries = state.entries
  value.monthByLabel = new Map(value.months.map((mo) => [mo.label, mo]))
  value.byId = new Map()
  for (const mo of value.months) for (const p of mo.items) value.byId.set(p.id, p)
  photoCache = value
  return value
}

function findPhoto(id) {
  return photos().byId.get(id)
}

function photosFolder() { // the root folder behind the gallery, in the drive's casing (/photos written here, /Photos imported)
  const p = Object.values(state.entries).find((e) => /^\/photos\//i.test(e.path || ""))?.path
  return p ? p.slice(0, p.indexOf("/", 1)) : "/photos"
}

function tileHTML(p) {
  if (!p.image) return `<div class="th t${tint(p.id)}" data-act="photo" data-id="${esc(p.id)}"></div>`
  const blur = !p.url && p.ph ? `<img class="blur" src="${phUrl(p)}" alt="">` : ""
  const img = p.url
    ? `<img data-pid="${esc(p.id)}" src="${p.url}" decoding="async" class="on" alt="">`
    : `<img data-pid="${esc(p.id)}" decoding="async" alt="">`
  return `<div class="th t${tint(p.id)}" data-act="photo" data-id="${esc(p.id)}">${blur}${img}</div>`
}

function photoCols() { return wide() ? 5 : 3 }

function monthHeight(n, tile, cols) {
  const gap = 2
  const rows = Math.max(1, Math.ceil(n / cols))
  return rows * tile + (rows - 1) * gap
}

function fillPhotoWindow() {
  const scroller = document.getElementById("scroller")
  if (!scroller) return
  const ph = photos()
  const cols = photoCols()
  const cw = scroller.clientWidth
  if (!cw) return
  const gap = 2
  const tile = (cw - gap * (cols - 1)) / cols
  const pad = scroller.clientHeight * 1.5
  const top = scroller.scrollTop - pad
  const bot = scroller.scrollTop + scroller.clientHeight + pad
  let y = 0
  for (const section of scroller.children) {
    const n = Number(section.dataset.n) || 0
    const h = monthHeight(n, tile, cols)
    if (section.style.height !== h + "px") section.style.height = h + "px"
    const show = y + h >= top && y <= bot
    if (show) {
      if (section.dataset.on !== "1") {
        const mo = ph.monthByLabel.get(section.dataset.label)
        if (mo) {
          section.firstElementChild.innerHTML = mo.items.map(tileHTML).join("")
          section.dataset.on = "1"
        }
      }
    } else if (section.dataset.on === "1") {
      section.firstElementChild.innerHTML = ""
      section.dataset.on = "0"
    }
    y += h
  }
}

function paintPhotos(main) {
  const ph = photos()
  const y0 = ph.years[0] || ""
  // A header at arrival (Back, Photos, count) over the mosaic; it slides away on scroll and the floating Back takes over (css: .hdr.top.away).
  main.innerHTML = `<div class="photos"><div class="hdr top">
    <button class="ghost" data-act="photos-folder" aria-label="Back">${icon("back")}</button>
    <div class="ttl"><span class="app">Photos</span><span class="place">${ph.total ? `${ph.total.toLocaleString()} photo${ph.total === 1 ? "" : "s"}` : ""}</span></div>
    <div class="acts"></div>
  </div>
    <div class="view" id="scroller">${ph.months.map((mo) => `<div data-label="${esc(mo.label)}" data-n="${mo.items.length}">
      <div class="mosaic p"></div>
    </div>`).join("")}</div>
    <div class="rail" id="rail">${ph.years.map((yr) => `<div class="rail-y${yr === y0 ? " on" : ""}" style="flex:${ph.yearCounts[yr] || 1}"><span>${railLabel(yr, ph)}</span></div>`).join("")}</div>
    <div class="chip-date" style="top:${CHIP}px">${ph.months[0] ? esc(ph.months[0].label) : ""}</div>
  </div>`
  const scroller = main.querySelector("#scroller")
  scroller.addEventListener("scroll", () => onPhotoScroll(scroller), { passive: true })
  const rail = main.querySelector("#rail")
  const onRail = (e) => {
    const row = e.target.closest?.(".rail-y")
    if (row && !(e.clientY > 0)) {
      seekYear([...rail.querySelectorAll(".rail-y")].indexOf(row), 0.5)
      return
    }
    railSeek(e)
  }
  rail.addEventListener("pointerdown", (e) => { rail.setPointerCapture?.(e.pointerId); railSeek(e) })
  rail.addEventListener("mousedown", onRail)
  rail.addEventListener("click", onRail)
  rail.addEventListener("pointermove", (e) => { hoverRail(e); if (e.buttons) railSeek(e) })
  rail.addEventListener("pointerenter", (e) => { rail.classList.add("live"); hoverRail(e) }) // .live: a phone shows the year badges only while the rail is touched
  rail.addEventListener("pointerleave", (e) => {
    const chip = main.querySelector(".chip-date")
    const rest = () => { rail.classList.remove("live"); if (chip) delete chip.dataset.hover; onPhotoScroll(scroller) }
    if (e.pointerType === "mouse") rest()
    else setTimeout(rest, 700)
  })
  requestAnimationFrame(() => { fillPhotoWindow(); onPhotoScroll(scroller) })
  performance.mark("photos:grid")
  setTimeout(backfillThumbs, 5000)
  setTimeout(() => apps.photos.kick?.(), 8000)
  // Desktop: the full text stack takes ~3.5 s to warm (tokenizer parse, 172 MB
  // session, shader compile) — opening the gallery is intent enough to start.
  // Shells and phone browsers stay lazy (RAM) and warm at search-bar open instead.
  if (seek?.enabled() && !seek.lean()) setTimeout(() => seek.warmText?.(), 1500)
}

function railLabel(year, ph) {
  const h = ((ph.yearCounts[year] || 0) / (ph.total || 1)) * ((document.getElementById("rail")?.clientHeight || innerHeight) - CHIP)
  return h > 15 || year === ph.years[0] || year === ph.years.at(-1) ? year : ""
}

function railRows() {
  return [...document.querySelectorAll("#rail .rail-y")]
}

function railPoint(y) {
  const { years } = photos()
  const rows = railRows()
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i].getBoundingClientRect()
    if (y < r.top) return { year: years[i], m: 12, within: 0 }
    if (y < r.bottom) {
      const slice = Math.min(11.999, ((y - r.top) / Math.max(1, r.height)) * 12)
      return { year: years[i], m: 12 - Math.floor(slice), within: slice % 1 }
    }
  }
  return { year: years.at(-1), m: 1, within: 1 }
}

function railY(year, m, within) {
  const { years } = photos()
  const i = years.indexOf(year)
  if (i < 0) return CHIP
  const r = railRows()[i]?.getBoundingClientRect()
  if (!r) return CHIP
  return r.top + ((12 - m + within) / 12) * r.height
}

function seekYear(i, frac) {
  const { years } = photos()
  const year = years[i]
  const el = document.getElementById("scroller")
  if (!year || !el) return
  const sections = [...el.querySelectorAll(`[data-label$=" ${year}"]`)]
  if (!sections.length) return
  const start = sections[0].offsetTop
  const end = sections.at(-1).offsetTop + sections.at(-1).offsetHeight
  el.scrollTop = Math.max(0, start + frac * (end - start) - 80)
}

function railSeek(event) {
  event.preventDefault?.()
  const el = document.getElementById("scroller")
  const { years, by } = photos()
  const rows = railRows()
  if (!el || !rows.length) return
  if (event.clientY < rows[0].getBoundingClientRect().top) return
  const { year, m, within } = railPoint(event.clientY)
  const months = Object.keys(by[year] || {}).map(Number)
  const exact = months.includes(m)
  const target = exact ? m : Math.max(...months.filter((x) => x < m), -1)
  let section
  if (target > 0) section = el.querySelector(`[data-label="${MONTHS_SHORT[target - 1]} ${year}"]`)
  else {
    const next = years[years.indexOf(year) + 1]
    section = next ? el.querySelector(`[data-label$=" ${next}"]`) : null
  }
  if (!section) return
  el.scrollTop = Math.max(0, section.offsetTop + (exact ? within * section.offsetHeight : 0) - 80)
}

function hoverRail(event) {
  const { year, m } = railPoint(event.clientY)
  if (!year) return
  const rail = document.getElementById("rail")
  const top = rail?.getBoundingClientRect().top || 0
  const y = Math.max(CHIP, Math.min(event.clientY - top, rail?.clientHeight || innerHeight))
  const chip = document.querySelector(".chip-date")
  if (chip) {
    chip.dataset.hover = "1"
    chip.textContent = `${MONTHS_SHORT[m - 1]} ${year}`
    chip.style.top = y + "px"
  }
}

function onPhotoScroll(el) {
  fillPhotoWindow()
  document.querySelector(".hdr.top")?.classList.toggle("away", el.scrollTop > 24)
  const marker = el.scrollTop + 80
  let label = ""
  let progress = 0
  for (const section of el.querySelectorAll("[data-label]")) {
    if (section.offsetTop <= marker) {
      label = section.dataset.label
      progress = Math.min(1, (marker - section.offsetTop) / Math.max(1, section.offsetHeight))
    }
  }
  const chip = document.querySelector(".chip-date")
  if (label) {
    const [short, year] = label.split(" ")
    const m = MONTHS_SHORT.indexOf(short) + 1
    if (m) {
      const y = railY(year, m, progress)
      const rail = document.getElementById("rail")
      const top = rail?.getBoundingClientRect().top || 0
      const pill = Math.max(CHIP, y - top)
      if (chip && !chip.dataset.hover) {
        chip.textContent = label
        chip.style.top = pill + "px"
      }
      for (const n of document.querySelectorAll("#rail .rail-y")) {
        n.classList.toggle("on", n.textContent.trim() === year || n.querySelector("span")?.textContent === year)
      }
    }
  }
  sweepSoon()
}

// Grid thumb loader: viewport-driven queue over the virtualized mosaic + seek pane.
const pendingThumbs = new Set()
let sweepTimer = null
const thumbQ = []
let thumbActive = 0
function sweepSoon() { clearTimeout(sweepTimer); sweepTimer = setTimeout(sweep, 50) }
function sweep() {
  const roots = [document.getElementById("scroller"), document.getElementById("seekpane"), document.querySelector(".lightbox .similar")].filter(Boolean)
  if (!roots.length) return
  for (const root of roots) for (const img of root.querySelectorAll("img[data-pid]")) {
    if (img.getAttribute("src")) continue
    const p = img._p || findPhoto(img.dataset.pid)
    if (!p) continue
    // Re-created tile (month re-rendered mid-load): the blob URL exists, apply it.
    if (p.url) { img.classList.add("on"); img.src = p.url; continue }
    img._p = p
    pendingThumbs.add(img)
  }
  for (const img of [...pendingThumbs]) {
    if (!img.isConnected) { pendingThumbs.delete(img); continue }
    const r = img.getBoundingClientRect()
    if (r.bottom > -600 && r.top < innerHeight + 600) {
      pendingThumbs.delete(img)
      enqueueThumb(img, img._p)
    }
  }
}
function enqueueThumb(el, p) {
  if (!p || p.url || p._q) return
  p._q = true
  thumbQ.push([el, p])
  pumpThumbs()
}
function pumpThumbs() {
  while (thumbActive < 8 && thumbQ.length) {
    const [el, p] = thumbQ.shift()
    thumbActive++
    loadThumb(el, p).catch(() => { p._q = false }).finally(() => { thumbActive--; pumpThumbs() })
  }
}
setInterval(() => (pendingThumbs.size) && sweep(), 500)

// Idle backfill: one /ls of t/ names the missing thumbs; regenerate them one at a
// time (each PUT is permanent for every device — the 404 storm shrinks to zero).
let backfillBusy = false
async function backfillThumbs() {
  if (backfillBusy) return
  backfillBusy = true
  try {
    const have = new Set((await drive.ls("/t")).map((o) => o.path.slice(3)))
    const missing = [...photos().byId.values()].filter((p) => p.image && !have.has(p.o))
    let minted = 0
    for (const p of missing) {
      if (!drive.mk || document.hidden) return // re-kicked on next photos paint
      try {
        const bytes = await genThumb(p)
        const cache = await thumbCache()
        cache?.put(`/t/${p.o}`, new Response(bytes, { headers: { "content-type": "image/jpeg" } })).catch(() => {})
        // Fresh thumbs sit in the local cache: hand them to seek now instead
        // of letting them wait for the 5-minute kick (cache-hit, no refetch).
        if (++minted % 32 === 0) kickSeek()
      } catch {}
      await new Promise((r) => setTimeout(r, 1000))
    }
    if (minted) kickSeek()
    // Second pass: thumbed photos without a placeholder — derive ph from the
    // thumb (~30 KB, cache-first) instead of the multi-MB original.
    for (const p of [...photos().byId.values()].filter((x) => x.image && !x.ph && have.has(x.id))) {
      if (!drive.mk || document.hidden) return
      try {
        const bmp = await createImageBitmap(new Blob([await thumbBytes(p)]))
        stageMeta(p.id, { ph: phOf(bmp) })
        bmp.close()
      } catch {}
      await new Promise((r) => setTimeout(r, 250))
    }
    await flushMeta()
  } catch {} finally { backfillBusy = false }
}

// --- photos search: bar covers the header; every keystroke runs the search ---

let photoSeek = { q: "", ids: [] }
let pqTimer = null
// Metadata predicates: "2013", "june 2013", "2013-06", "redmi", "redmi 2019" —
// pure local filter on index fields (t, cam), instant, works without the model.
// Unrecognized tokens hand the query to the vector search untouched.
function metaHits(query) {
  const ph = photos()
  let year = null, month = null
  const camToks = []
  for (const tok of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const ym = tok.match(/^((?:19|20)\d{2})(?:-(\d{1,2}))?$/)
    if (ym) { year = ym[1]; if (ym[2] >= 1 && ym[2] <= 12) month = Number(ym[2]); continue }
    const mi = tok.length >= 3 ? MONTHS.findIndex((m) => m.toLowerCase().startsWith(tok)) : -1
    if (mi >= 0) { month = mi + 1; continue }
    camToks.push(tok)
  }
  if (year == null && month == null && !camToks.length) return null
  // Camera tokens must exist in the library, else it's a semantic query ("cat").
  if (camToks.length) {
    const cams = new Set()
    for (const mo of ph.months) for (const p of mo.items) if (p.cam) cams.add(p.cam.toLowerCase())
    if (!camToks.every((tok) => [...cams].some((c) => c.includes(tok)))) return null
  }
  const ids = []
  for (const mo of ph.months) {
    if (year != null && mo.year !== year) continue
    if (month != null && mo.m !== month) continue
    for (const p of mo.items) {
      if (camToks.length && !camToks.every((tok) => (p.cam || "").toLowerCase().includes(tok))) continue
      ids.push(p.id)
      if (ids.length >= 150) return ids
    }
  }
  return ids
}
function schedulePhotoSeek() {
  const q = (state.pq || "").trim()
  clearTimeout(pqTimer)
  if (!q) return
  const meta = metaHits(q)
  if (meta) {
    photoSeek = { q, ids: meta }
    paintSeekPane()
    return
  }
  if (!seek?.enabled()) return
  // 100 ms: compute is ~91 ms warm (28 ms GPU embed + 62 ms scan). Queued
  // prefixes are skipped before embedding; an in-flight forward (~28 ms)
  // completes but its scan is skipped — a longer debounce would now dominate
  // the perceived latency instead of protecting anything.
  pqTimer = setTimeout(async () => {
    try {
      const ids = await seek.search(q, 60)
      if (!ids || state.app !== "photos" || (state.pq || "").trim() !== q) return
      photoSeek = { q, ids: ids.filter((id) => findPhoto(id)?.image) }
      paintSeekPane()
    } catch (e) {
      if (state.app !== "photos" || (state.pq || "").trim() !== q) return
      photoSeek = { q, ids: [], err: e?.message || "search failed" }
      paintSeekPane()
    }
  }, 100)
}
function paintSeekPane() {
  paintSeekBadge() // `extra` runs on every render: the badge follows palette / photo search open and close
  const root = document.querySelector(".photos")
  const q = state.app === "photos" && state.pq != null ? state.pq.trim() : ""
  let pane = document.getElementById("seekpane")
  if (!root || !q) { pane?.remove(); return }
  if (!pane) {
    pane = document.createElement("div")
    pane.id = "seekpane"
    pane.className = "view seekpane"
    root.appendChild(pane)
  }
  const fresh = photoSeek.q === q
  if (!seek?.enabled() && !fresh) {
    pane.dataset.key = "off"
    pane.innerHTML = seek
      ? `<div class="seek-note"><button class="go" data-act="seek-on">Enable photo search</button><div>One-time model download; indexing runs on this device. Dates and cameras ("june 2013", "redmi") search instantly without it.</div></div>`
      : `<div class="seek-note">No matches</div>` // seek layer absent: dates/cameras only
    return
  }
  const key = `${q}:${fresh ? photoSeek.ids.length : "…"}:${photoSeek.err || ""}:${seek?.state ?? ""}`
  if (pane.dataset.key === key) return
  pane.dataset.key = key
  if (!fresh) {
    // Keep the previous hits under the fingers while the next query embeds. A first search on
    // this device is a one-time download: say so here, the badge below only carries progress.
    if (!pane.querySelector(".mosaic")) {
      const once = /loading|downloading|compiling|warming/.test(seek?.state ?? "") ? "<div>First search on this device: the model downloads once, then every search runs here.</div>" : ""
      pane.innerHTML = `<div class="seek-note">${esc(seek?.state || "Searching…")}${once}</div>`
    }
    return
  }
  if (photoSeek.err) {
    pane.innerHTML = `<div class="seek-note">Search failed: ${esc(photoSeek.err)}<div>Retry with a keystroke.</div></div>`
    return
  }
  const empty = !seek ? "No matches"
    : !seek.count() ? "Nothing indexed yet — open the app on a desktop to build the index"
    : `No matches · ${seek.count()} indexed${/pending|waiting|indexing/.test(seek.state) ? ", still filling" : ""}`
  pane.innerHTML = photoSeek.ids.length
    ? `<div class="mosaic p">${photoSeek.ids.map((id) => tileHTML(findPhoto(id))).join("")}</div>`
    : `<div class="seek-note">${esc(empty)}<div>${esc(seek?.state || "")}</div></div>`
  sweepSoon()
}

apps.photos = {
  title: "Photos",
  paint: paintPhotos,
  extra: paintSeekPane,
  find: findPhoto,
  chrome(hdr) { // no header: Back (to the Photos folder) floats top-left, Search bottom-right; open, the search is the bottom bar
    hdr.className = "hdr over"
    if (hdr.querySelector(state.pq == null ? ".fab.back + .fab.find" : ".pq")) return true // same chrome (the Files header has a .find too): the field keeps its text and focus
    hdr.innerHTML = `<button class="ghost fab back" data-act="photos-folder" aria-label="Back">${icon("back")}</button>
      ${state.pq == null ? `<button class="ghost fab find" data-act="photo-search" aria-label="Search">${icon("search")}</button>`
        : `<div class="photos-bar">${searchBar("pq", state.pq, "Search photos", "photo-search-off", "photo-search-clear")}</div>`}`
    if (!framed) hdr.querySelector(".pq")?.focus() // a framed app (deck, past.app) never grabs focus: on a phone that raises the keyboard and scrolls the page
    return true
  },
  act(act, t) {
    if (act === "photo-search") { if (seek?.enabled()) seek.warmText?.(); dispatch({ type: "pq", value: "" }); return true }
    if (act === "photo-search-off") { photoSeek = { q: "", ids: [] }; dispatch({ type: "pq", value: null }); return true }
    if (act === "photos-folder") { dispatch({ type: "go", app: "files", path: photosFolder() }); return true } // Back: the folder behind the gallery; its own Back is the root
    if (act === "photo-search-clear") {
      const q = document.querySelector(".pq")
      if (q) { q.value = ""; q.focus() }
      state.pq = ""
      schedulePhotoSeek()
      paintSeekPane()
      return true
    }
    if (act === "seek-on") { seekOn(); render(); return true }
    if (act === "seek-index-now") { indexNow(); return true }
    return false
  },
  input(e) {
    if (!e.target.classList.contains("pq")) return
    state.pq = e.target.value
    schedulePhotoSeek()
    paintSeekPane()
  },
  escape() {
    if (state.pq == null) return
    photoSeek = { q: "", ids: [] }
    dispatch({ type: "pq", value: null })
  },
}

// --- § seek-ui: semantic photo hits in the palette (encrypted index, on-device model) ---
// Loads www/seek.js and decorates the photos app. Delete this block or the file:
// the palette loses the Photos section, the search pane keeps dates/cameras.

// Dynamic import ON PURPOSE: seek.js is a deletable layer — a static import
// would crash the whole boot when the file is removed; this one just degrades.
import("./seek.js").then((m) => {
  seek = m.seek
  if (!apps.photos) return
  seek.onchange = () => {
    if (state.palette) render()
    if (!state.palette && state.pq != null) paintSeekPane()
    paintSeekBadge()
  }
  apps.photos.fillPalette = fillSeekThumbs
  apps.photos.kick = kickSeek
  apps.photos.commands = () => !photos().total ? []
    : !seek.enabled() ? [{ name: "Enable photo search", act: "seek-on" }]
    : drive.nativeKind() === "ios" && seekPending() ? [{ name: `Index ${seekPending()} photos now`, act: "seek-index-now" }] : []
  if (state.pq) seekOn() // a ?q= scene painted before this module loaded
  setInterval(kickSeek, 300_000) // pick up freshly minted thumbs; no-op while busy or hidden
}).catch(() => {})
// The iOS and Mac shells index natively (ios/Drive/Index.swift): the iPhone on the charger, the Mac while idle; the palette can start it now.
// Progress is polled from the shell; the chunks it writes fold in through the usual sync kicks.
function seekPending() {
  let n = 0
  for (const p of photos().byId.values()) if (p.image && !seek.has(p.id)) n++
  return n
}
async function indexNow() {
  dispatch({ type: "palette", open: false })
  if (!(await drive.nativeCall("indexNow").catch(() => null))?.started) return
  const tick = async () => {
    const st = await drive.nativeCall("indexState").catch(() => null)
    if (!st) return
    if (st.running) { dispatch({ type: "busy", text: st.pending ? `indexing · ${st.pending} left` : st.ocrPending ? `reading text · ${st.ocrPending} left` : "indexing" }); setTimeout(tick, 2000) }
    else { dispatch({ type: "busy", text: "" }); if (st.note) alert(st.note); kickSeek() }
  }
  tick()
}

let seekHits = { q: "", ids: [] }
// Bottom pill while a search surface is open and seek is not done: model download,
// indexing x/y, OCR, thumbs pending. Same look as the app's `.busy`, beside it in body.
function paintSeekBadge() {
  const open = state.palette || state.pq != null
  const busy = open && seek?.state && /downloading|loading|compiling|warming|indexing|reading|waiting|pending/.test(seek.state)
  let b = document.getElementById("seekbadge")
  if (!busy) { b?.remove(); return }
  if (!b) { b = document.createElement("div"); b.id = "seekbadge"; b.className = "busy"; document.body.appendChild(b) }
  if (b.dataset.state !== seek.state) {
    b.dataset.state = seek.state
    const m = seek.state.match(/^(.*) (\d+%)$/) // the number gets a reserved three-digit slot: no shuffle at each ten
    b.innerHTML = m ? `${esc(m[1])} <span class="pct">${m[2]}</span>` : esc(seek.state)
    const pct = m?.[2] ?? seek.state.match(/(\d+)\/(\d+)/)?.slice(1).reduce((a, t) => `${Math.round((a / t) * 100)}%`) ?? "0%"
    b.style.setProperty("--p", pct)
  }
}
let seekTimer = null
function seekSection(q) {
  if (!seek.enabled() || !q) return ""
  if (seekHits.q !== q) {
    clearTimeout(seekTimer)
    seekTimer = setTimeout(() => runSeek(q), 100) // aligned with the photos field: compute is ~91 ms warm
  }
  const fresh = seekHits.q === q
  const note = fresh ? (seek.state || `${seek.count()} indexed`) : (seek.state || "…")
  const tiles = fresh && seekHits.ids.length
    ? `<div class="ph-grid">${seekHits.ids.map((id) => `<button class="pth" data-act="photo" data-id="${esc(id)}"><img data-sid="${esc(id)}" alt=""></button>`).join("")}</div>`
    : ""
  return `<div class="grp">Photos · ${esc(note)}</div>${tiles}`
}
async function runSeek(q) {
  try {
    const ids = await seek.search(q, 12)
    if (!ids || !state.palette || state.query.trim() !== q) return
    seekHits = { q, ids: ids.filter((id) => findPhoto(id)) }
    render()
  } catch { seekHits = { q, ids: [] } }
}
function fillSeekThumbs(overlay) {
  for (const img of overlay.querySelectorAll("img[data-sid]")) {
    if (img.getAttribute("src")) continue
    const p = findPhoto(img.dataset.sid)
    if (!p) continue
    if (p.url) { img.classList.add("on"); img.src = p.url; continue }
    loadThumb(img, p).catch(() => {})
  }
}
function kickSeek() {
  if (!drive.mk) return // sync self-gates: it adopts account-wide opt-in from existing chunks
  seek.sync([...photos().byId.values()].filter((p) => p.image), (id) => thumbOnlyBytes(findPhoto(id))).catch(() => {})
}
// Search asked for (palette command, ?q= scene): flag on, downloads start (`sync` orders them), pending query runs.
function seekOn() {
  if (!seek) return
  if (!seek.enabled()) seek.enable()
  kickSeek()
  schedulePhotoSeek()
}

// --- § import: Google Takeout zips, read locally, sealed, uploaded (www/importer/import.js) ---
// Pick or drop zips → plan from the central directories (no bytes read) → a sheet lists
// Photos/<year>, Drive and the rest with counts and bytes; ticked groups import in that
// order, photos first. Records land in the journal like another device's writes and
// refreshDrive replays them. Delete this block and the directory: nothing else names them.
// Shells: the native picker copies the zips into the app (`importPick`), the plan reads them by
// ranges (`importRead`), and the shell runs the uploads itself (`importStart`) — now, then as a
// background task once the app is put away, an OS notification at the end. Restores are journaled
// here at once; album links wait in localStorage until their photo has landed (`importTick`).

let takeout = null // { plan, zips, groups: [{ key, items, photos, videos, bytes, on }] } behind the sheet
let importState = null // shell: { total, done, failed, zips: [{ name, state, text }], left } while a native import or a Takeout queue runs
let importSig = "", importPoll = null, importShown = false, importWants = false

const nativeZip = ({ id, name, size }) => ({
  id, name, size,
  slice(a = 0, b = size) {
    const length = Math.max(0, Math.min(b, size) - a)
    const arrayBuffer = async () => drive.b64dec((await drive.nativeCall("importRead", { id, offset: a, length })).body).buffer
    return { size: length, arrayBuffer, stream: () => new ReadableStream({ async pull(c) { c.enqueue(new Uint8Array(await arrayBuffer())); c.close() } }) }
  },
})
async function pickNative() {
  if (mediaBusy) return
  dispatch({ type: "busy", text: "Copying zips…" })
  try {
    await previewTakeout((await drive.nativeCall("importPick")).map(nativeZip))
    if (!takeout) await drive.nativeCall("importCancel") // no sheet: the copies go
  } catch (e) { if (!/cancel/i.test(e.message)) alert(e.message) }
  finally { dispatch({ type: "busy", text: "" }) }
}
async function startNative(plan, items, quiet = false) {
  dispatch({ type: "busy", text: "Keeping sidecars…" })
  try {
    const { nativePlan, putBundles } = await import("./importer/import.js")
    await putBundles(drive, plan) // before the shell may delete the zip
    dispatch({ type: "busy", text: "Starting import…" })
    const { uploads, links } = await nativePlan(drive, plan, items)
    localStorage.driveImportLinks = JSON.stringify([...JSON.parse(localStorage.driveImportLinks || "[]"), ...links])
    await drive.nativeCall(uploads.length || quiet ? "importStart" : "importCancel", { items: uploads }) // quiet: a Takeout zip, appended to the shell's queue - nothing new means nothing appended, never a cancel
    await refreshDrive()
    await importTick()
    if (uploads.length && !quiet) alert(`Importing ${uploads.length} files. It goes on in the background; you will be notified when it is done.`)
  } catch (e) { if (quiet) throw e; alert(e.message) }
  finally { dispatch({ type: "busy", text: "" }) }
}
// Mac shell: Takeout download links go to the shell, which fetches zips a few ahead of the import (Takeout.swift) and
// raises `drive-import` for each as its turn comes — planned here with every group ticked, then imported like a picked batch.
// `takeoutNext` tells the shell this zip is planned (or had nothing new), or why not: the shell shows `why` and offers it again.
async function queueLinks(text) {
  const urls = text.match(/https?:\/\/[^\s"'<>,\]\[]+/g) ?? [] // a plain list, a JSON array, a page's worth of prose: only the links matter
  if (!urls.length) return
  if (state.app !== "import") dispatch({ type: "go", app: "import" })
  await drive.nativeCall("importLinks", { urls }).catch((e) => alert(e.message))
  await importTick() // the rows appear now, not at the next sync tick
}
addEventListener("drive-import", async (e) => {
  let why = null, stats = null
  try {
    const { planTakeout } = await import("./importer/import.js")
    const plan = await planTakeout(drive, e.detail.map(nativeZip))
    const media = plan.items.filter((it) => !it.link && !it.restore)
    stats = { files: plan.items.length, photos: media.filter((it) => /^\/photos\//.test(it.path) && !VIDEO.test(it.path)).length, videos: media.filter((it) => VIDEO.test(it.path)).length, bytes: media.reduce((s, it) => s + it.e.size, 0) }
    await startNative(plan, plan.items, true) // no new file: still keeps the sidecars; takeoutNext then frees the zip
  } catch (err) { why = err.message || String(err) } // locked, offline, a bad zip: the shell shows it and offers the zip again
  finally { drive.nativeCall("takeoutNext", { id: e.detail[0]?.id, ...(why ? { ok: false, why } : { ok: true, stats }) }).catch(() => {}) }
})
// Every sync tick on a shell: progress for the palette, links whose photo has landed, the final word.
async function importTick() {
  if (!drive.hasFiles()) return
  const st = await drive.nativeCall("importState").catch(() => null)
  if (st?.finished) await refreshDrive() // the last records landed after this tick's refresh
  const pending = JSON.parse(localStorage.driveImportLinks || "null")
  if (pending) {
    const { resolveLinks } = await import("./importer/import.js")
    const { found, left } = resolveLinks(owned, pending)
    for (const { src, path } of found) await drive.journal(drive.linkRec(src, path))
    if (left.length && st && !st.finished) localStorage.driveImportLinks = JSON.stringify(left)
    else delete localStorage.driveImportLinks // the rest never got their photo: in the errors below
    if (found.length) await refreshDrive()
  }
  if (st?.finished) {
    await drive.nativeCall("importCancel").catch(() => {})
    if (!st.zips) alert(`Imported ${st.done - st.failed} files.${failed(st.errors)}`) // a queue of zips: the shell notifies at the end, an alert here would freeze the page
  }
  const now = st && (st.zips || !st.finished) ? st : null
  const sig = now ? JSON.stringify(now) : ""
  if (sig !== importSig) { importSig = sig; importState = now; render() }
  // The Takeout page comes up by itself: once per load while a run is on, and each time Google wants the user.
  const wants = !!now?.google?.wantsUser
  if (now?.busy && state.app !== "import" && !drive.link && (!importShown || (wants && !importWants))) dispatch({ type: "go", app: "import" })
  if (now?.busy) importShown = true
  importWants = wants
  clearTimeout(importPoll)
  if (now?.busy) importPoll = setTimeout(importTick, 2000) // the page follows the run, not the sync tick: it is what brings Google's window up
}

const pickZip = Object.assign(document.createElement("input"), { type: "file", multiple: true, accept: ".zip,application/zip", hidden: true })
const dropzone = Object.assign(document.createElement("div"), { className: "dropzone", textContent: "Drop Takeout zips" })
document.body.append(pickZip, dropzone)
pickZip.addEventListener("change", () => {
  const files = [...pickZip.files]
  pickZip.value = ""
  previewTakeout(files)
})
// Dropzone: the whole window while unlocked — zips, or Takeout links where the shell can fetch them.
// dragleave with no relatedTarget = left the window.
const dropKind = (e) => (e.dataTransfer?.types.includes("Files") ? "files" : e.dataTransfer?.types.includes("text/uri-list") && drive.hasLinks() ? "links" : null)
const dropOk = (e) => dropKind(e) && state.session === "unlocked" && !drive.link
addEventListener("dragover", (e) => { if (!dropOk(e)) return; e.preventDefault(); document.body.classList.add("dropping") })
addEventListener("dragleave", (e) => { if (!e.relatedTarget) document.body.classList.remove("dropping") })
addEventListener("drop", (e) => {
  document.body.classList.remove("dropping")
  if (!dropOk(e)) return
  e.preventDefault()
  if (dropKind(e) === "links") queueLinks(e.dataTransfer.getData("text/uri-list"))
  else previewTakeout([...e.dataTransfer.files])
})

const groupOf = (path) => { const y = path.match(/^\/photos\/(\d{4})\//)?.[1]; return y ? `Photos/${y}` : path.startsWith("/Albums/") ? "Albums" : path.startsWith("/gdrive/") ? "Drive" : "Other" }
const groupRank = (k) => (k.startsWith("Photos/") ? 0 : k === "Albums" ? 1 : k === "Drive" ? 2 : 3)
async function previewTakeout(files) {
  files = files.filter((f) => /\.zip$/i.test(f.name))
  if (!files.length) { alert("Drop Google Takeout .zip archives."); return }
  if (mediaBusy) return
  dispatch({ type: "busy", text: "Reading zips…" })
  try {
    const { planTakeout } = await import("./importer/import.js")
    const plan = await planTakeout(drive, files)
    const by = new Map()
    for (const it of plan.items) {
      const key = groupOf(it.path)
      if (!by.has(key)) by.set(key, { key, items: [], photos: 0, videos: 0, bytes: 0, restore: 0, on: true })
      const g = by.get(key)
      g.items.push(it)
      if (it.restore) g.restore++
      else if (!it.link) g.bytes += it.e.size // a restore or a link uploads nothing
      if (VIDEO.test(it.path)) g.videos++
      else g.photos++
    }
    // Photos newest year first, then Albums (links to them), Drive, the rest: the import runs in this order.
    const groups = [...by.values()].sort((a, b) => groupRank(a.key) - groupRank(b.key) || b.key.localeCompare(a.key))
    takeout = { plan, zips: files.length, groups }
    if (state.app !== "import") dispatch({ type: "go", app: "import" })
    dispatch({ type: "sheet", sheet: { kind: "import" } })
  } catch (e) { alert(e.message) }
  finally { dispatch({ type: "busy", text: "" }) }
}
document.addEventListener("change", (e) => {
  const key = e.target.dataset?.group
  if (!key || !takeout) return
  takeout.groups.find((g) => g.key === key).on = e.target.checked
  dispatch({ type: "sheet", sheet: { kind: "import" } })
})

// What the palette and the page say about a running shell import: files of this zip, zips still to come.
const importLine = (st) => [st.total != null && `${st.done}/${st.total} files${st.failed ? ` · ${st.failed} failed` : ""}`, st.left && `${st.left} zip${st.left === 1 ? "" : "s"} to go`].filter(Boolean).join(" · ")
// The Takeout page: Upload a zip, the archive page's address + Import (Mac shell) — the field holds the running address and
// its button says Cancel while a run is on — and the run as the shell reports it: what is happening now, the clock, the
// size of the job, what was planned so far, Google's session, the disk and "Download all now", the zips behind a summary.
function paintTakeout(main) {
  main.innerHTML = `<div class="takeout">
    <div class="row"><button class="alt" data-act="takeout-pick">Upload a zip</button><span class="meta">or drop it anywhere on this window</span></div>
    ${drive.hasLinks() ? `<form class="row" id="tk-form"><input id="tk-link" type="url" placeholder="https://accounts.google.com/AccountChooser?continue=https://takeout.google.com/..." spellcheck="false" autocomplete="off"><button class="go" type="submit">Import</button></form>
    <div class="meta">The archive page from Takeout's email. Google may ask you to sign in, in its own window.</div>` : ""}
    <div id="tk-run"></div>
  </div>`
  paintRun()
}
const dur = (ms) => {
  const m = Math.round(ms / 60000), h = Math.floor(m / 60)
  return h >= 24 ? `${Math.floor(h / 24)} d ${h % 24} h` : h ? `${h} h ${String(m % 60).padStart(2, "0")}` : m ? `${m} min` : `${Math.round(ms / 1000)} s`
}
function paintRun() {
  const q = document.getElementById("tk-run")
  if (!q) return
  const st = importState
  // The field: the running address, and Cancel, while the run is on. Touched only when that changes: typing survives the 2 s repaint.
  const form = document.getElementById("tk-form")
  if (form && form.dataset.busy !== String(!!st?.busy)) {
    form.dataset.busy = String(!!st?.busy)
    const f = form.querySelector("input"), b = form.querySelector("button")
    f.readOnly = !!st?.busy
    if (st?.busy) { f.value = st.source ?? ""; b.textContent = "Cancel"; b.type = "button"; b.dataset.act = "import-abort"; b.className = "alt" }
    else { f.value = ""; b.textContent = "Import"; b.type = "submit"; delete b.dataset.act; b.className = "go" }
  }
  if (!st?.zips) { q.innerHTML = ""; return }
  const zips = st.zips, n = zips.length
  const sum = (k) => zips.reduce((s, z) => s + (z[k] ?? 0), 0) // the page's stats per zip, merged into its row
  const eta = st.eta ?? null // the shell: the pace of the last eight zips, none right after a relaunch or an idle spell
  const over = zips.filter((z) => z.state === "done" || z.state === "failed").length
  const cur = zips.find((z) => z.state === "importing"), dl = zips.find((z) => z.state === "downloading")
  const now = [cur && `${cur.name} of ${n} · ${cur.text}`, dl && `${dl.name} downloading ${dl.text}`, !cur && !dl && (st.busy ? `${over} of ${n} zips` : `${over} of ${n} zips · finished`)].filter(Boolean).join(" · ")
  const elapsed = st.startedAt ? (st.endedAt ?? Date.now()) - st.startedAt : 0
  const g = st.google ?? {}
  const since = g.checkedAt ? Date.now() - g.checkedAt : null
  const check = since != null ? ` · checked ${dur(since)} ago${since < g.checkEvery ? `, asks again in ~${dur(g.checkEvery - since)}` : ", may ask at the next download"}` : ""
  const google = g.wantsUser ? `Google wants you: sign in or confirm in its window` : g.signedIn ? `Google signed in${g.expires ? ` until ${new Date(g.expires).toLocaleDateString()}` : ""}${check}` : `Google signed out: its window will ask`
  // Rates: each zip's download and import as it happened, and the mean of the ones over.
  const rate = (r) => (r && r.s > 0 && r.bytes > 0 ? `${pretty(r.bytes / r.s)}/s · ${dur(r.s * 1000)}` : "")
  const mean = (k) => { const rs = zips.map((z) => z[k]).filter((r) => r && r.s > 0 && r.bytes > 0); const b = rs.reduce((s, r) => s + r.bytes, 0), t = rs.reduce((s, r) => s + r.s, 0); return b && t ? `${pretty(b / t)}/s over ${rs.length}` : "" }
  const rates = [mean("down") && `↓ ${mean("down")}`, mean("up") && `↑ ${mean("up")}`].filter(Boolean).join(" · ")
  const p = st.prefetch ?? {}
  const rows = zips.map((z) => `<div class="row"><div class="body"><div class="name">${esc(z.name)}${z.file ? ` <span class="meta">${esc(z.file)}</span>` : ""}</div><div class="meta${z.state === "failed" ? " err" : ""}">${esc(z.text)}${z.down ? ` · ↓ ${rate(z.down)}` : ""}${z.up ? ` · ↑ ${rate(z.up)}` : ""}</div></div></div>`)
  q.innerHTML = `<div class="bar"><b>${Math.round(st.pct * 100)} %</b><i style="width:${Math.round(st.pct * 100)}%"></i></div>
    <div class="meta">${now}</div>
    <div class="meta">${dur(elapsed)}${eta != null ? ` · about ${dur(eta)} left` : ""}</div>
    ${st.zip ? `<div class="meta">${n} zip${n === 1 ? "" : "s"} · ${pretty(st.zip)} each · ~${pretty(st.zip * n)}</div>` : ""}
    ${sum("files") ? `<div class="meta">${sum("files")} files · ${sum("photos")} photos · ${sum("videos")} videos · ${pretty(sum("bytes"))} planned so far</div>` : ""}
    ${rates ? `<div class="meta">${rates}</div>` : ""}
    <div class="meta">${google}</div>
    <div class="row"><span class="meta">Disk ${pretty(p.free)} free</span><button class="alt" data-act="takeout-prefetch"${p.on ? "" : " disabled"}>Download all now</button>${st.left && !p.on ? `<span class="meta">needs ${pretty(p.need)}</span>` : ""}</div>
    <details${open ? " open" : ""}><summary class="meta">${n} zip${n === 1 ? "" : "s"}</summary><div class="list">${rows.join("")}</div></details>`
}
document.addEventListener("submit", (e) => { if (e.target.id === "tk-form") { e.preventDefault(); apps.import.act("takeout-links") } })
apps.import = {
  title: "Takeout",
  paint: paintTakeout,
  extra: paintRun,
  commands: () => (drive.link || state.app === "import" ? [] : [{ name: importState?.busy ? `Importing · ${importLine(importState)}` : "Import Takeout", act: "import-takeout" }]),
  tick: importTick,
  sheet(s) {
    if (s.kind !== "import") return null
    const { plan, zips, groups } = takeout
    const on = groups.filter((g) => g.on)
    const n = on.reduce((s, g) => s + g.items.length, 0), bytes = on.reduce((s, g) => s + g.bytes, 0)
    const count = (g) => (g.key === "Albums" ? `${g.items.length} links · ${new Set(g.items.map((it) => it.path.split("/")[2])).size} albums` : g.key.startsWith("Photos/") ? `${g.photos} photos · ${g.videos} videos` : `${g.items.length} files`)
    const rows = groups.map((g) => `<label class="row"><input type="checkbox" data-group="${esc(g.key)}"${g.on ? " checked" : ""}>
      <div class="body"><div class="name">${esc(g.key)}</div><div class="meta">${count(g)} · ${pretty(g.bytes)}${g.restore ? ` · ${g.restore} back from Trash` : ""}</div></div></label>`)
    const notes = [`${zips} zip${zips === 1 ? "" : "s"}`, plan.present && `${plan.present} already on the drive`].filter(Boolean)
    return `<h2>Import Takeout</h2>
      <div class="meta">${notes.join(" · ")}</div>
      ${rows.join("") || `<div class="meta">Nothing new in these archives.</div>`}
      <div class="row"><button class="go" data-act="import-go"${n ? "" : " disabled"}>Import ${n} files · ${pretty(bytes)}</button><button class="alt" data-act="import-cancel">Cancel</button></div>`
  },
  act(act) {
    if (act === "import-takeout") { dispatch({ type: "go", app: "import" }); importTick(); return true }
    if (act === "takeout-links") {
      const f = document.getElementById("tk-link")
      queueLinks(f.value)
      f.value = ""
      return true
    }
    if (act === "takeout-prefetch") { drive.nativeCall("takeoutPrefetch").then(importTick).catch((e) => alert(e.message)); return true }
    if (act === "takeout-pick") { if (drive.hasFiles()) pickNative(); else pickZip.click(); return true }
    if (act === "import-cancel") {
      takeout = null
      dispatch({ type: "sheet", sheet: null })
      if (drive.hasFiles()) drive.nativeCall("importCancel").catch(() => {})
      return true
    }
    if (act === "import-abort") {
      delete localStorage.driveImportLinks
      importState = null; importSig = ""
      drive.nativeCall("importCancel", { all: true }).catch(() => {})
      render()
      return true
    }
    if (act !== "import-go") return false
    const { plan, groups } = takeout
    const items = groups.filter((g) => g.on).flatMap((g) => g.items)
    takeout = null
    dispatch({ type: "sheet", sheet: null })
    if (drive.hasFiles()) { startNative(plan, items); return true }
    attended(async (progress) => {
      progress("Importing…")
      const { importTakeout } = await import("./importer/import.js")
      const r = await importTakeout(drive, plan, { items, onProgress: ({ done, total, bytes }) => progress(`Importing ${done}/${total} · ${pretty(bytes)}`) })
      await refreshDrive()
      return `Imported ${r.imported} files · ${pretty(r.bytes)} in ${Math.round(r.seconds)} s.${r.restored ? `\n${r.restored} restored from Trash.` : ""}${r.same ? `\n${r.same} already on the drive under another name, same bytes.` : ""}${r.linked ? `\n${r.linked} album links.` : ""}${r.bundled ? `\n${r.bundled} sidecar bundle${r.bundled === 1 ? "" : "s"} under /takeout/sidecars.` : ""}${failed(r.errors)}`
    })
    return true
  },
}

// --- § transfer: keep a copy of a followed share — ciphertext copied as is, file keys re-wrapped under my MK ---
// A move between two Past accounts is this plus the owner deleting: pull only, the owner never holds my MK.
// Resume is the drive: a destination path already present with the same size is skipped.

// The share mounted at `path` (a folder under /Shared/<name>): its sid, name and the files below `path`.
function mountAt(path) {
  const m = path.match(/^\/Shared\/([^/]+)/)
  const sid = m && Object.values(state.entries).find((e) => e.mount && e.path.startsWith(m[0] + "/"))?.mount
  if (!sid) return null
  const under = path.replace(/\/$/, "") + "/"
  const files = Object.entries(mounted[sid]).filter(([, e]) => e.path.startsWith(under)).map(([id, e]) => [id, e.path.slice("/Shared".length)])
  return { sid, name: m[1], files }
}

function keepCopy({ sid, files }) {
  attended(async (progress) => {
    const have = new Map(Object.values(owned).map((e) => [e.path, e.size]))
    const todo = files.filter(([id, path]) => have.get(path) !== mounted[sid][id].size)
    const errors = []
    let done = 0, bytes = 0
    const entries = { ...owned }
    const t0 = Date.now()
    const copy = async (reader, from, to, k) => {
      const r = await reader.xfer("GET", from)
      if (!r.ok) throw Object.assign(new Error(`GET ${from}: ${r.status}`), { status: r.status })
      const sealed = r.blob ? await r.blob() : new Blob([await r.arrayBuffer()])
      const w = await drive.xfer("PUT", to, await drive.rewrap(sealed, k))
      if (!w.ok) throw new Error(`PUT ${to}: ${w.status}`)
    }
    const run = async ([src, path]) => {
      const reader = drive.mounts[mounted[sid][src].o]
      const { path: _, o, k, tk, ...fields } = reader.link.files[src]
      try {
        const id = drive.randId()
        await copy(reader, `/o/${o}`, `/o/${id}`, k)
        let thumb = {}
        if (tk) try { await copy(reader, `/t/${o}`, `/t/${id}`, tk); thumb = { tk } } catch (e) { if (e.status !== 404) throw e }
        const rec = { op: "put", id, o: id, ...fields, ...thumb, k, path }
        await drive.journal(rec)
        applyRec(entries, rec)
        bytes += fields.size
      } catch (e) { errors.push(`${path}: ${e.message}`) }
      done++
      progress(`Copying ${done}/${todo.length} · ${pretty(bytes)}`)
      if (done % 8 === 0) adopt({ ...entries })
    }
    let next = 0
    await Promise.all(Array.from({ length: Math.min(4, todo.length) }, async () => {
      while (next < todo.length) await run(todo[next++])
    }))
    adopt(entries)
    return `Copied ${done - errors.length} files · ${pretty(bytes)} in ${Math.round((Date.now() - t0) / 1000)} s.${files.length - todo.length ? `\n${files.length - todo.length} already on the drive, skipped.` : ""}${failed(errors)}`
  })
}

apps.transfer = {
  commands() {
    const m = state.app === "files" && !drive.link && !state.past ? mountAt(state.path) : null
    return m ? [{ name: `Keep a copy of ${state.path.slice("/Shared/".length).replace(/\/$/, "")}`, act: "keep-copy" }] : []
  },
  act(act) {
    if (act !== "keep-copy") return false
    dispatch({ type: "palette", open: false })
    keepCopy(mountAt(state.path))
    return true
  },
}

// --- § boot: events + entry — last, so every section is registered ---

$app.addEventListener("click", (e) => {
  const t = e.target.closest("[data-act], .q-row, .crumb, .go, .alt")
  if (t) onAct(t)
})

// One action router for the app and the phone preview overlay (which lives outside #app).
function onAct(t) {
  const act = t.dataset.act
  if (act) for (const a of Object.values(apps)) if (a.act?.(act, t)) return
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
      .then((code) => alert(`On that computer:\n\n  bunx pastapp login ${location.origin}${BASE} ${code}\n\nThe code is shown once. Revoke it from Devices.`))
      .catch((e) => alert(e.message))
    return
  }
  if (act === "enroll") {
    dispatch({ type: "palette", open: false })
    drive.enroll(navigator.platform || "device")
      .then(() => { state.creds++; render() })
      .catch((e) => { if (!cancelled(e)) alert(e.message) })
    return
  }
  if (act === "code") { dispatch({ type: "session", session: "code", err: "" }); return }
  if (act === "back-lock") { pending = null; state.code = ""; dispatch({ type: "session", session: "locked", err: "" }); return }
  if (act === "up") { dispatch({ type: "up" }); return }
  if (act === "search") { if (seek?.enabled()) seek.warmText?.(); dispatch({ type: "palette", open: true }); return }
  if (act === "palette-off") { dispatch({ type: "palette", open: false }); return }
  if (act === "palette-clear") { const q = document.querySelector(".palette .q"); if (q) { q.value = ""; q.focus() } dispatch({ type: "query", value: "" }); return }
  if (act === "go") { dispatch({ type: "go", app: t.dataset.app, path: t.dataset.app === "files" ? "/" : undefined }); return }
  if (act === "upload") { dispatch({ type: "palette", open: false }); document.getElementById("pick").click(); return }
  if (act === "backup") { doBackup(); return }
  if (act === "freeup") { doFreeup(); return }
  if (act === "sync-folder") { doAddFolder(); return }
  if (act === "open-file") { dispatch({ type: "palette", open: false }); openBlob(t.dataset.id, t.dataset.name); return }
  if (act === "download") { openBlob(t.dataset.id, t.dataset.name); return }
  if (act === "share-folder") { dispatch({ type: "sheet", sheet: { kind: "share", src: { prefix: state.path } } }); return }
  if (act === "share-file") { dispatch({ type: "sheet", sheet: { kind: "share", src: { ids: [t.dataset.id] } } }); return }
  if (act === "rm") { doDelete([t.dataset.id]).catch((e) => alert(e.message)); return }
  if (act === "rm-folder") {
    const path = state.path
    dispatch({ type: "go", app: "files", path: path.slice(0, path.lastIndexOf("/")) || "/" })
    doDelete(drive.shareIds(owned, { prefix: path })).catch((e) => alert(e.message))
    return
  }
  if (act === "restore") { doRestore(t.dataset.id).catch((e) => alert(e.message)); return }
  if (act === "trash") { dispatch({ type: "go", app: "files", path: "/Trash" }); return }
  if (act === "activity") { dispatch({ type: "sheet", sheet: { kind: "activity" } }); return }
  if (act === "view-at") { viewAt(Number(t.dataset.at)); return }
  if (act === "view-at-input") { const v = document.getElementById("ac-at").value; if (v) viewAt(new Date(v).getTime()); return }
  if (act === "back-now") { leavePast(); return }
  if (act === "revert") { dispatch({ type: "sheet", sheet: { kind: "revert", at: state.past.at, entries: state.past.entries } }); return }
  if (act === "revert-go") { doRevert(state.sheet); return }
  if (act === "restore-past") { doRestorePast(t.dataset.id).catch((e) => alert(e.message)); return }
  if (act === "shares") { dispatch({ type: "sheet", sheet: { kind: "shares" } }); return }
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
      // A root folder named like a registered app opens that app (/photos, /Photos → gallery), as its glyph promises.
      const seg = (t.dataset.path || "").replace(/^\//, "").toLowerCase()
      dispatch(apps[seg] && seg !== "files" ? { type: "go", app: seg } : { type: "go", app: "files", path: t.dataset.path })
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
    if (state.session === "unlocked") { if (!state.palette && seek?.enabled()) seek.warmText?.(); dispatch({ type: "palette", open: !state.palette }) }
  }
  if (e.key !== "Escape") return
  if (state.palette) dispatch({ type: "palette", open: false })
  else if (state.sheet) dispatch({ type: "sheet", sheet: null })
  else apps[state.app]?.escape?.()
})

document.getElementById("pick").addEventListener("change", upload)

state.app = fromPath()

// Deck (www/design): the same app, framed. ?scene= paints one screen of the demo drive; ?scheme= / ?design= and the
// deck's postMessage pick the palette and the design variant (body.design-b rules live in app.css).
const deckQ = new URLSearchParams(location.search)
const dress = ({ scheme, design }) => {
  if (scheme) document.documentElement.dataset.scheme = scheme
  if (design) document.body.className = design === "a" ? "" : "design-" + design
}
const framed = parent !== window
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
  if (scene === "photos") { state.app = "photos"; if (q.has("q")) { state.pq = q.get("q"); seekOn() } } // ?q= opens the photo search on that query, search on
  else { state.app = "files"; state.path = path }
  if (scene === "preview") state.sel = byPath(q.get("file"))
  if (scene === "search") state.palette = true
  if (scene === "share") state.sheet = { kind: "share", src: { prefix: path } }
  history.replaceState({}, "", state.app === "files" ? `${BASE}/` : `${BASE}/${state.app}`)
}
const linkSid = location.pathname.slice(BASE.length).match(/^\/s\/([0-9a-f]{32})$/)?.[1]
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
  render() // the deck's lock frame: no session restore, no auto-unlock
} else if (await drive.restore()) {
  state.session = "unlocked"
  state.busy = "Loading…"
  render()
  try { await boot() } catch {} // offline/expired: cached paint stands, 401 locks via drive-lock
  state.busy = ""
  render()
} else {
  render()
  // Shells ask their session; a browser that enrolled a passkey here asks it right away (no gesture needed since
  // Safari 17.4; an older Safari refuses silently and the Unlock button stands). A framed app never prompts.
  if (drive.hasFiles() || (drive.credId() && !framed)) queueMicrotask(() => { void doUnlock(true) })
}
