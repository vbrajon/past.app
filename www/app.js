import { drive } from "/drive.js"

const IMAGE = /\.(jpe?g|png|gif|webp|heic|heif|tiff?|bmp)$/i
const VIDEO = /\.(mov|mp4|m4v|avi)$/i
const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const CHIP = 26
const bootCode = new URLSearchParams(location.search).get("code")
const HEALTH = await fetch("/health").then((r) => r.json()).catch(() => ({ creds: 0, recovery: false }))

const state = {
  session: "locked", // locked | unlocking | code | unlocked
  lockErr: "",
  code: bootCode || "",
  canPasskey: false,
  creds: HEALTH.creds ?? 0,
  app: fromPath(),
  path: "/",
  palette: false,
  query: "",
  busy: "",
  entries: {},
}

let pending = null
let unlocking = false
let nativeMiss = false
const $app = document.getElementById("app")
const painted = { shell: "", app: "", path: "", pal: null, query: "", entries: null }
window.addEventListener("drive-lock", () => dispatch({ type: "session", session: "locked" }))

function fromPath() {
  const p = location.pathname.replace(/\/$/, "") || "/"
  if (p === "/photos") return "photos"
  if (p === "/drive") return "files"
  return "switcher"
}

function wide() {
  return matchMedia("(min-width: 768px)").matches
}

function esc(s) {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]))
}

function cancelled(e) {
  const n = e?.name || ""
  const m = String(e?.message || "")
  return n === "NotAllowedError" || n === "AbortError" || /not allowed|abort|cancel|denied/i.test(m)
}

// --- dispatch ---

function dispatch(a) {
  switch (a.type) {
    case "go":
      if (a.app) state.app = a.app
      if (a.path != null) state.path = a.path
      state.palette = false
      break
    case "up":
      if (state.app === "files" && state.path !== "/") {
        const p = state.path.split("/").filter(Boolean)
        p.pop()
        state.path = p.length ? "/" + p.join("/") : "/"
      } else {
        state.app = "switcher"
        state.path = "/"
      }
      state.palette = false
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

// --- derive ---

function pretty(n) {
  if (n == null) return "—"
  if (n < 1024) return n + " B"
  if (n < 1048576) return (n / 1024).toFixed(1) + " KB"
  if (n < 1073741824) return (n / 1048576).toFixed(1) + " MB"
  return (n / 1073741824).toFixed(1) + " GB"
}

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
    else dirs.set(rest.slice(0, i), (dirs.get(rest.slice(0, i)) || 0) + 1)
  }
  const dirRows = [...dirs.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([name, n]) => ({
    name, dir: true, n, path: (cwd === "/" ? "" : cwd.replace(/\/$/, "")) + "/" + name,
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
  const parts = [{ name: "Drive", path: "/" }]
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

function photoMonths(entries) {
  const by = {}
  const yearCounts = {}
  for (const [id, e] of Object.entries(entries)) {
    const path = e.path || ""
    const name = path.split("/").pop() || ""
    const image = IMAGE.test(name)
    const video = VIDEO.test(name)
    if (!image && !video) continue
    const seg = path.match(/^\/photos\/(\d{4})\//)
    const d = new Date(e.mtime || 0)
    const year = seg ? seg[1] : String(d.getFullYear())
    const m = (name.match(/^\d{4}-(\d{2})-\d{2}/) ? Number(RegExp.$1) : d.getMonth() + 1) || 1
    ;(by[year] ||= {})[m] ||= []
    by[year][m].push({ id, path, size: e.size, mtime: e.mtime, name, image, video })
    yearCounts[year] = (yearCounts[year] || 0) + 1
  }
  const years = Object.keys(by).sort((a, b) => b - a)
  const months = []
  for (const year of years) {
    for (const m of Object.keys(by[year]).map(Number).sort((a, b) => b - a)) {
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

function paletteHits(query, entries) {
  const q = query.trim().toLowerCase()
  const go = [
    { name: "Files", app: "files" },
    { name: "Photos", app: "photos" },
  ].filter((x) => !q || x.name.toLowerCase().includes(q))
  const files = []
  for (const [id, e] of Object.entries(entries)) {
    const path = e.path || ""
    const name = path.split("/").pop() || ""
    if (q && !path.toLowerCase().includes(q) && !name.toLowerCase().includes(q)) continue
    files.push({ id, path, name, size: e.size })
    if (files.length >= 8) break
  }
  const cmds = [
    { name: "Upload", act: "upload" },
    ...(drive.hasPhotos() ? [{ name: "Backup photos", act: "backup" }, { name: "Free up space", act: "freeup" }] : []),
    ...(drive.hasFiles() ? [{ name: "Add sync folder", act: "sync-folder" }] : []),
    { name: "Add passkey", act: "enroll" },
    { name: "Recovery code", act: "recovery" },
  ].filter((x) => !q || x.name.toLowerCase().includes(q))
  return { go, files, cmds }
}

function tint(id) {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619)
  return (h >>> 0) % 8
}

// --- html ---

function slot(n = 56) {
  return `<svg width="${n}" height="${n}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><rect x="2.75" y="2.75" width="18.5" height="18.5" rx="5"/><rect x="6.5" y="10.2" width="11" height="3.6" rx="1.8" fill="currentColor" stroke="none"/></svg>`
}

const ICONS = {
  photos: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3.2" y="3.2" width="7.8" height="7.8" rx="1.6"/><rect x="13" y="3.2" width="7.8" height="7.8" rx="1.6"/><rect x="3.2" y="13" width="7.8" height="7.8" rx="1.6"/><circle cx="16.9" cy="16.9" r="3.9"/></svg>`,
  notes: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="5.5" y="3" width="13" height="18" rx="2"/><path d="M8.5 8.5h7M8.5 12h7M8.5 15.5h4.5"/></svg>`,
  music: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M6 16V9M10 16V5.5M14 16V8M18 16V6.5"/></svg>`,
  videos: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3.5" y="5.5" width="17" height="13" rx="2.2"/><path d="M10 9.2v5.6l5-2.8z" fill="currentColor" stroke="none"/></svg>`,
  file: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M7 3.5h7.5L19 8v12.5H7z"/><path d="M14.5 3.5V8H19"/></svg>`,
  search: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.2"/><path d="M15.2 15.2 20 20"/></svg>`,
  back: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 5 7 12l7.5 7"/></svg>`,
}

function icon(name) { return ICONS[name] || ICONS.file }
function glyph(r) {
  if (!r.dir) return icon("file")
  const n = r.name.toLowerCase()
  if (n === "photos") return icon("photos")
  if (n === "notes") return icon("notes")
  if (n === "music") return icon("music")
  if (n === "videos" || n === "video") return icon("videos")
  return slot(18)
}

function rowHTML(r, on) {
  const name = r.dir ? r.name.replace(/^./, (c) => c.toUpperCase()) : r.name
  const meta = r.dir ? String(r.n).replace(/\B(?=(\d{3})+(?!\d))/g, ",") : pretty(r.size)
  return `<button class="q-row${on ? " on" : ""}" data-dir="${r.dir ? "1" : "0"}" data-path="${esc(r.path || "")}" data-id="${esc(r.id || "")}" data-name="${esc(r.name)}" data-n="${r.n || 0}" data-size="${r.size || 0}">
    ${glyph(r)}
    <div class="body"><div class="name">${esc(name)}</div><div class="meta">${esc(meta)}</div></div>
    <div class="${r.dir ? "chev" : "chev off"}">›</div>
  </button>`
}

function title(app) {
  if (app === "photos") return "Photos"
  if (app === "files") return "Files"
  return "Drive"
}

// --- render ---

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
    <div class="name">Drive</div>
    ${state.lockErr ? `<div class="err">${esc(state.lockErr)}</div>` : ""}
    ${code ? `<input class="field" type="password" autocomplete="off" placeholder="xxxx-xxxx-…" value="${esc(state.code)}" />
      <button class="go" data-act="recover">Unlock</button>
      <button class="alt" data-act="back-lock">Back</button>`
    : `<button class="go" data-act="unlock">Unlock</button>
      <button class="alt" data-act="code">Recovery code</button>`}
  </div>`
  const field = $app.querySelector("input.field")
  if (field) {
    field.focus()
    field.selectionStart = field.value.length
  }
}

function paintShell() {
  const home = state.app === "switcher"
  $app.className = "root" + (home ? " sw-home" : "")
  if (painted.shell !== "main") {
    painted.shell = "main"
    painted.app = ""
    painted.path = ""
    painted.pal = null
    $app.innerHTML = `${state.busy ? `<div class="busy">${esc(state.busy)}</div>` : `<div class="busy" hidden></div>`}
      <div class="hdr"></div>
      <div class="body" id="main"></div>
      <div id="overlay"></div>`
  }
  const busy = $app.querySelector(".busy")
  if (state.busy) { busy.hidden = false; busy.textContent = state.busy }
  else busy.hidden = true

  paintChrome($app.querySelector(".hdr"), home)
  const main = $app.querySelector("#main")
  const navKey = state.app + ":" + (state.app === "files" ? state.path : "") + ":" + (state.entries === painted.entries ? "1" : "0")
  if (painted.app !== state.app || (state.app === "files" && painted.path !== state.path) || painted.entries !== state.entries) {
    painted.app = state.app
    painted.path = state.path
    painted.entries = state.entries
    if (state.app === "switcher") paintSwitcher(main)
    else if (state.app === "files") paintFiles(main)
    else if (state.app === "photos") paintPhotos(main)
  }
  paintPalette($app.querySelector("#overlay"))
}

function paintChrome(hdr, home) {
  if (home) { hdr.innerHTML = ""; return }
  const back = state.app === "files" && state.path !== "/"
  let place = ""
  if (state.app === "photos") {
    const ph = photos()
    place = ph.months[0] ? `${MONTHS[ph.months[0].m - 1]} ${ph.months[0].year}` : ""
    const scroller = document.getElementById("scroller")
    const chip = document.querySelector(".chip-date")
    if (chip?.textContent && !chip.dataset.hover) {
      const [short, year] = chip.textContent.split(" ")
      const m = MONTHS_SHORT.indexOf(short) + 1
      if (m) place = `${MONTHS[m - 1]} ${year}`
    }
    if (scroller && !chip) { /* first paint */ }
  } else {
    const parts = crumbs(state.path)
    place = parts.map((p, i) => {
      if (i === 0 && parts.length === 1) return esc(p.name)
      const sep = i ? `<span class="sep">›</span>` : ""
      if (i < parts.length - 1) return `${sep}<button class="crumb" data-path="${esc(p.path)}">${esc(p.name)}</button>`
      return `${sep}<span>${esc(p.name)}</span>`
    }).join("")
  }
  hdr.innerHTML = `
    <button class="ghost" data-act="up">${back ? icon("back") : slot(20)}</button>
    <div class="ttl">
      <span class="app">${title(state.app)}</span>
      <span class="place">${place}</span>
    </div>
    <button class="ghost" data-act="search" aria-label="Search">${icon("search")}</button>`
}

function paintSwitcher(main) {
  main.innerHTML = `<div class="sw">
    <div class="sw-mark">${slot(28)}</div>
    <button class="sw-row" data-act="go" data-app="files">Files</button>
    <button class="sw-row" data-act="go" data-app="photos">Photos</button>
    ${drive.hasPhotos() ? `<button class="sw-row sw-sub" data-act="backup">Backup</button>
    <button class="sw-row sw-sub" data-act="freeup">Free up</button>` : ""}
    ${drive.hasFiles() ? `<button class="sw-row sw-sub" data-act="sync-folder">Sync folder</button>` : ""}
  </div>`
}

function paintFiles(main) {
  const isWide = wide()
  const cs = cols(state.path, state.entries, isWide)
  const miller = isWide && cs.length > 1
  main.innerHTML = `<div class="view"><div class="${miller ? "split" : ""}" id="files-split">
    ${miller
      ? cs.map((c) => `<div class="pane">${c.rows.map((r) => rowHTML(r, r.dir && isOnPath(r.path, state.path))).join("")}</div>`).join("")
      : cs[0].rows.map((r) => rowHTML(r, false)).join("")}
  </div></div>`
  const split = main.querySelector("#files-split")
  if (miller && split) split.scrollLeft = split.scrollWidth
}

function tileHTML(p) {
  const img = !p.image ? "" : p.url
    ? `<img data-pid="${esc(p.id)}" src="${p.url}" alt="">`
    : `<img data-pid="${esc(p.id)}" alt="">`
  return `<div class="th t${tint(p.id)}" data-act="photo" data-id="${esc(p.id)}">${img}</div>`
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
  main.innerHTML = `<div class="photos">
    <div class="view" id="scroller">${ph.months.map((mo) => `<div data-label="${esc(mo.label)}" data-n="${mo.items.length}">
      <div class="mosaic p"></div>
    </div>`).join("")}</div>
    <div class="rail" id="rail">${ph.years.map((yr) => `<div class="rail-y${yr === y0 ? " on" : ""}" style="flex:${ph.yearCounts[yr] || 1}"><span>${railLabel(yr, ph)}</span></div>`).join("")}</div>
    <div class="chip-date" style="top:${CHIP}px">${ph.months[0] ? esc(ph.months[0].label) : ""}</div>
    <div class="chip-mark" style="top:${CHIP - 2}px"></div>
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
    seek(e)
  }
  rail.addEventListener("pointerdown", (e) => { rail.setPointerCapture?.(e.pointerId); seek(e) })
  rail.addEventListener("mousedown", onRail)
  rail.addEventListener("click", onRail)
  rail.addEventListener("pointermove", (e) => { hoverRail(e); if (e.buttons) seek(e) })
  rail.addEventListener("pointerenter", hoverRail)
  rail.addEventListener("pointerleave", (e) => {
    const chip = main.querySelector(".chip-date")
    if (e.pointerType === "mouse") {
      if (chip) delete chip.dataset.hover
      onPhotoScroll(scroller)
    } else {
      setTimeout(() => { if (chip) delete chip.dataset.hover; onPhotoScroll(scroller) }, 700)
    }
  })
  requestAnimationFrame(() => { fillPhotoWindow(); onPhotoScroll(scroller) })
}

function paintPalette(overlay) {
  if (!state.palette) {
    if (painted.pal) { overlay.innerHTML = ""; painted.pal = false; painted.query = "" }
    return
  }
  const h = paletteHits(state.query, state.entries)
  const hits = `${h.go.length ? `<div class="grp">Go to</div>` : ""}
    ${h.go.map((x, i) => `<button class="${i === 0 && !state.query ? "hit on" : "hit"}" data-act="go" data-app="${x.app}"><span>${esc(x.name)}</span></button>`).join("")}
    ${h.files.length ? `<div class="grp">Files</div>` : ""}
    ${h.files.map((f) => `<button class="hit" data-act="open-file" data-id="${esc(f.id)}" data-name="${esc(f.name)}"><span>${esc(f.path)}</span><span class="k">${pretty(f.size)}</span></button>`).join("")}
    ${h.cmds.length ? `<div class="grp">Commands</div>` : ""}
    ${h.cmds.map((c) => `<button class="hit" data-act="${esc(c.act)}"><span>${esc(c.name)}</span></button>`).join("")}`
  if (painted.pal && overlay.querySelector(".palette")) {
    const box = overlay.querySelector(".palette")
    const q = box.querySelector(".q")
    const keep = q === document.activeElement
    const pos = q?.selectionStart
    const rest = box.querySelectorAll(".grp, .hit")
    rest.forEach((n) => n.remove())
    box.insertAdjacentHTML("beforeend", hits)
    if (keep && q) { q.focus(); if (pos != null) q.setSelectionRange(pos, pos) }
    painted.query = state.query
    return
  }
  painted.pal = true
  painted.query = state.query
  overlay.innerHTML = `<div class="scrim" data-act="palette-off"></div>
    <div class="palette">
      <input class="q" type="search" placeholder="Search" value="${esc(state.query)}" />
      ${hits}
    </div>`
  overlay.querySelector(".q")?.focus()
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

function seek(event) {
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
  const mark = document.querySelector(".chip-mark")
  if (chip) {
    chip.dataset.hover = "1"
    chip.textContent = `${MONTHS_SHORT[m - 1]} ${year}`
    chip.style.top = y + "px"
  }
  if (mark) mark.style.top = (y - 2) + "px"
}

function onPhotoScroll(el) {
  fillPhotoWindow()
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
  const mark = document.querySelector(".chip-mark")
  const hdrPlace = document.querySelector(".hdr .place")
  if (label) {
    const [short, year] = label.split(" ")
    const m = MONTHS_SHORT.indexOf(short) + 1
    if (m) {
      if (hdrPlace && !chip?.dataset.hover) hdrPlace.textContent = `${MONTHS[m - 1]} ${year}`
      const y = railY(year, m, progress)
      const rail = document.getElementById("rail")
      const top = rail?.getBoundingClientRect().top || 0
      const pill = Math.max(CHIP, y - top)
      if (chip && !chip.dataset.hover) {
        chip.textContent = label
        chip.style.top = pill + "px"
      }
      if (mark && !chip?.dataset.hover) mark.style.top = (pill - 2) + "px"
      for (const n of document.querySelectorAll("#rail .rail-y")) {
        n.classList.toggle("on", n.textContent.trim() === year || n.querySelector("span")?.textContent === year)
      }
    }
  }
  sweepSoon()
}

// --- thumbs ---

const pendingThumbs = new Set()
let sweepTimer = null
const thumbQ = []
let thumbActive = 0
function sweepSoon() { clearTimeout(sweepTimer); sweepTimer = setTimeout(sweep, 50) }
function sweep() {
  const el = document.getElementById("scroller")
  if (!el) return
  for (const img of el.querySelectorAll("img[data-pid]")) {
    if (img.getAttribute("src") || img._p) continue
    const p = findPhoto(img.dataset.pid)
    if (!p) continue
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
  while (thumbActive < 3 && thumbQ.length) {
    const [el, p] = thumbQ.shift()
    thumbActive++
    loadThumb(el, p).catch(() => { p._q = false }).finally(() => { thumbActive--; pumpThumbs() })
  }
}
async function loadThumb(el, p) {
  let bytes
  try { bytes = await drive.get(`/t/${p.id}`) }
  catch (e) {
    if (e.status !== 404) throw e
    const t = await shrink(new Blob([await drive.get(`/o/${p.id}`)]), 512)
    bytes = new Uint8Array(await t.arrayBuffer())
    drive.put(`/t/${p.id}`, bytes).catch(() => {})
  }
  p.url = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }))
  if (el.isConnected) el.src = p.url
}
async function shrink(blob, max) {
  const bmp = await createImageBitmap(blob)
  const s = Math.min(1, max / Math.max(bmp.width, bmp.height))
  const canvas = new OffscreenCanvas(Math.round(bmp.width * s), Math.round(bmp.height * s))
  canvas.getContext("2d").drawImage(bmp, 0, 0, canvas.width, canvas.height)
  bmp.close()
  return canvas.convertToBlob({ type: "image/jpeg", quality: 0.8 })
}
function findPhoto(id) {
  return photos().byId.get(id)
}

async function openPhoto(id) {
  const p = findPhoto(id)
  if (!p || (!p.image && !p.video)) return
  const overlay = document.createElement("div")
  overlay.className = "lightbox"
  const media = document.createElement(p.video ? "video" : "img")
  if (p.video) { media.controls = true; media.autoplay = true }
  overlay.appendChild(media)
  overlay.onclick = (e) => e.target === overlay && overlay.remove()
  document.body.appendChild(overlay)
  if (p.url) media.src = p.url
  try {
    const bytes = await drive.get(`/o/${p.id}`)
    media.src = URL.createObjectURL(new Blob([bytes], { type: p.video ? "video/mp4" : "image/jpeg" }))
  } catch (e) { alert(e.message) }
}

async function openBlob(id, name) {
  try {
    const bytes = await drive.get(`/o/${id}`)
    const a = document.createElement("a")
    a.href = URL.createObjectURL(new Blob([bytes]))
    a.download = name
    a.click()
  } catch (e) { alert(e.message) }
}

// --- events ---

$app.addEventListener("click", (e) => {
  const t = e.target.closest("[data-act], .q-row, .crumb, .go, .alt, .sw-row")
  if (!t) return
  const act = t.dataset.act
  if (act === "unlock") { doUnlock(); return }
  if (act === "recover") { doRecover(); return }
  if (act === "recovery") {
    dispatch({ type: "palette", open: false })
    drive.revoke("recovery").catch(() => {}).then(() => drive.makeRecovery()).then((code) => alert(code)).catch((e) => alert(e.message))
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
  if (act === "search") { dispatch({ type: "palette", open: true }); return }
  if (act === "palette-off") { dispatch({ type: "palette", open: false }); return }
  if (act === "go") { dispatch({ type: "go", app: t.dataset.app, path: t.dataset.app === "files" ? "/" : undefined }); return }
  if (act === "upload") { dispatch({ type: "palette", open: false }); document.getElementById("pick").click(); return }
  if (act === "backup") { doBackup(); return }
  if (act === "freeup") { doFreeup(); return }
  if (act === "sync-folder") { doAddFolder(); return }
  if (act === "open-file") { dispatch({ type: "palette", open: false }); openBlob(t.dataset.id, t.dataset.name); return }
  if (act === "photo") { openPhoto(t.dataset.id); return }
  if (t.classList.contains("crumb") && t.dataset.path) { dispatch({ type: "go", app: "files", path: t.dataset.path }); return }
  if (t.classList.contains("q-row")) {
    if (t.dataset.dir === "1") dispatch({ type: "go", app: "files", path: t.dataset.path })
    else openBlob(t.dataset.id, t.dataset.name)
    return
  }
  if (t.classList.contains("sw-row") && t.dataset.app) {
    dispatch({ type: "go", app: t.dataset.app, path: t.dataset.app === "files" ? "/" : undefined })
  }
})

$app.addEventListener("input", (e) => {
  if (e.target.classList.contains("field")) state.code = e.target.value
  if (e.target.classList.contains("q")) dispatch({ type: "query", value: e.target.value })
})

$app.addEventListener("keydown", (e) => {
  if (e.target.classList.contains("field") && e.key === "Enter") { e.preventDefault(); doRecover() }
})

window.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "k") {
    e.preventDefault()
    if (state.session === "unlocked") dispatch({ type: "palette", open: !state.palette })
  }
  if (e.key === "Escape" && state.palette) dispatch({ type: "palette", open: false })
})

document.getElementById("pick").addEventListener("change", upload)
setInterval(() => (pendingThumbs.size) && sweep(), 500)

// --- session ---

async function doUnlock(auto = false) {
  if (unlocking) return
  unlocking = true
  dispatch({ type: "err", err: "" })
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
    if (!state.canPasskey) return
    const mine = localStorage.driveCredId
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
  // Not unlocked via Face ID: rotate this device's quick-unlock code (keychain), then republish with it.
  drive.nativeProvision().then(() => drive.publishDisk?.(state.entries)).catch(() => {})
  if (offerEnroll) { offerEnroll = false; void offerPasskey() }
}

async function boot() {
  const fp = await drive.fingerprint()
  const cacheKey = `driveIndex:${fp}`
  for (const k of Object.keys(localStorage)) if (k.startsWith("driveIndex") && k !== cacheKey) localStorage.removeItem(k)
  try {
    const cached = JSON.parse(localStorage[cacheKey] || "null")
    if (cached?.entries) state.entries = cached.entries
  } catch {}
  const res = await drive.loadDrive()
  state.entries = res.entries
  driveVersion = res.version
  try { localStorage[cacheKey] = JSON.stringify({ entries: res.entries }) } catch {}
  drive.publishDisk?.(res.entries)?.catch(() => {})
  if (!res.hadIndex || res.delta >= 50) drive.compact(res.entries, res.version).catch(() => {})
}

async function upload(event) {
  const files = [...event.target.files]
  event.target.value = ""
  if (!files.length) return
  let n = 0
  for (const f of files) {
    dispatch({ type: "busy", text: `Encrypting ${++n}/${files.length}…` })
    try {
      const bytes = new Uint8Array(await f.arrayBuffer())
      const when = f.lastModified || Date.now()
      const path = IMAGE.test(f.name)
        ? `/photos/${new Date(when).getFullYear()}/${f.name}`
        : `${state.path === "/" ? "" : state.path.replace(/\/$/, "")}/${f.name}`
      const id = await saveObject(bytes, path, when)
      adopt({ ...state.entries, [id]: { path, size: bytes.length, mtime: when } })
    } catch (e) { alert(`${f.name}: ${e.message}`); break }
  }
  dispatch({ type: "busy", text: "" })
}

// --- sync: poll the journal so every device converges; the app backs up photos and synced folders ---

const SYNC_MS = 15000
let driveVersion = null // journal keys sort by time; set by boot()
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

function adopt(entries) {
  state.entries = entries
  painted.entries = null
  render()
}

async function saveObject(bytes, path, mtime) {
  const id = drive.randId()
  await drive.put(`/o/${id}`, bytes)
  await drive.journal({ op: "put", id, path, size: bytes.length, mtime })
  return id
}

// Other devices write the same journal; replaying the delta IS cross-device sync.
async function refreshDrive() {
  const delta = await drive.journalSince(driveVersion)
  if (!delta.length) return
  const entries = { ...state.entries }
  for (const [k, rec] of delta) { drive.apply(entries, rec); driveVersion = k }
  adopt(entries)
  drive.publishDisk?.(entries)?.catch(() => {})
}

// Up-sync every picked folder: new or newer local files become drive objects at /<folder>/<relpath>.
async function syncFolders() {
  if (!drive.hasFiles()) return
  const trees = (await drive.nativeCall("filesTrees").catch(() => null)) || []
  for (const t of trees) {
    const files = (await drive.nativeCall("filesList", { treeId: t.treeId }).catch(() => null)) || []
    const have = byPath(state.entries)
    for (const f of files) {
      if (f.dir) continue
      const path = `/${t.name}/${f.relpath}`
      const cur = have.get(path)
      if (cur && (cur.size === f.size || cur.mtime >= f.mtime)) continue
      const r = await drive.nativeCall("filesRead", { id: f.id })
      const bytes = drive.b64dec(typeof r === "string" ? r : r.body)
      const mtime = f.mtime || Date.now()
      const id = await saveObject(bytes, path, mtime)
      if (cur) await drive.journal({ op: "rm", id: cur.id })
      const entries = { ...state.entries, [id]: { path, size: bytes.length, mtime } }
      if (cur) delete entries[cur.id]
      adopt(entries)
    }
  }
}

async function syncTick(force = false) {
  if (driveVersion == null || state.session !== "unlocked" || document.hidden || syncBusy || !drive.mk) return
  syncBusy = true
  try {
    await refreshDrive()
    if (force || Date.now() - folderSyncAt > 60_000) {
      folderSyncAt = Date.now()
      await syncFolders()
    }
  } catch {} finally { syncBusy = false }
}
setInterval(() => syncTick(), SYNC_MS)
document.addEventListener("visibilitychange", () => { if (!document.hidden) syncTick() })

async function doBackup() {
  dispatch({ type: "palette", open: false })
  await drive.nativeCall("bgStart", { title: "Backup in progress" }).catch(() => {})
  try {
    const list = (await drive.photosCall("photosList")) || []
    const have = new Set(Object.values(state.entries).map((e) => e.path))
    const todo = list.filter((a) => !have.has(photoPath(a)))
    let n = 0
    for (const a of todo) {
      dispatch({ type: "busy", text: `Backing up ${++n}/${todo.length}…` })
      const r = await drive.photosCall("photosRead", { id: a.id })
      const bytes = drive.b64dec(typeof r === "string" ? r : r.body)
      const mtime = a.mtime || Date.now()
      const id = await saveObject(bytes, photoPath(a), mtime)
      adopt({ ...state.entries, [id]: { path: photoPath(a), size: bytes.length, mtime } })
    }
    dispatch({ type: "busy", text: "" })
    alert(todo.length ? `Backed up ${todo.length} items.` : "Everything is backed up.")
  } catch (e) {
    dispatch({ type: "busy", text: "" })
    if (!cancelled(e)) alert(e.message)
  } finally {
    await drive.nativeCall("bgEnd").catch(() => {})
  }
}

// Delete local media ONLY after the drive object is re-checked present (GET).
async function doFreeup() {
  dispatch({ type: "palette", open: false })
  try {
    const list = (await drive.photosCall("photosList")) || []
    const have = byPath(state.entries)
    const safe = []
    let n = 0
    for (const a of list) {
      const cur = have.get(photoPath(a))
      if (!cur) continue
      dispatch({ type: "busy", text: `Verifying ${++n}…` })
      if (await drive.exists(`/o/${cur.id}`).catch(() => false)) safe.push(a.id)
    }
    dispatch({ type: "busy", text: "" })
    if (!safe.length) { alert("Nothing to free: no local item is verified on the drive."); return }
    const r = await drive.photosCall("photosDelete", { ids: safe })
    alert(`Freed ${r?.deleted ?? safe.length} items.`)
  } catch (e) {
    dispatch({ type: "busy", text: "" })
    if (!cancelled(e)) alert(e.message)
  }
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

try {
  state.canPasskey = !!drive.nativeKind() || (!!window.PublicKeyCredential && (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()))
} catch { state.canPasskey = false }

if (bootCode) {
  try {
    await drive.recover(bootCode)
    stripCodeParam()
    state.session = "unlocked"
    state.lockErr = ""
    state.code = ""
    await boot()
    void offerPasskey()
  } catch (e) {
    stripCodeParam()
    state.session = "code"
    state.lockErr = e.message || String(e)
  }
  render()
} else if (await drive.restore()) {
  state.session = "unlocked"
  await boot()
  render()
} else {
  render()
  if (drive.hasFiles()) queueMicrotask(() => { void doUnlock(true) })
}
