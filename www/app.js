import { reactive, html, component } from "/vendor/arrow.js"
import { drive } from "/drive.js"

const IMAGE = /\.(jpe?g|png|gif|webp|heic|heif|tiff?|bmp)$/i
const MONTHS = ["janvier", "février", "mars", "avril", "mai", "juin", "juillet", "août", "septembre", "octobre", "novembre", "décembre"]
const MONTHS_SHORT = ["janv.", "févr.", "mars", "avr.", "mai", "juin", "juil.", "août", "sept.", "oct.", "nov.", "déc."]
const DEMO = new URLSearchParams(location.search).has("demo")
const HEALTH = DEMO ? { creds: 0, recovery: false } : await fetch("/health").then((r) => r.json()).catch(() => ({ creds: 0, recovery: false }))
const mq = typeof matchMedia === "function" ? matchMedia("(min-width: 768px)") : null

const state = reactive({
  locked: !DEMO,
  bootCreds: HEALTH.creds ?? 0,
  canPasskey: false,
  codeOpen: false,
  codeInput: "",
  lockErr: "",
  view: "switcher",
  large: !!mq?.matches,
  palette: false,
  paletteQ: "",
  cwd: "/",
  entries: {},
  busy: "",
  photoPlace: "",
  chip: "",
})

mq?.addEventListener("change", (e) => {
  state.large = e.matches
  if (e.matches && state.view === "switcher") state.view = "files"
})

function pretty(n) {
  if (n == null) return "—"
  if (n < 1024) return n + " o"
  if (n < 1048576) return (n / 1024).toFixed(1).replace(".", ",") + " ko"
  if (n < 1073741824) return (n / 1048576).toFixed(1).replace(".", ",") + " Mo"
  return (n / 1073741824).toFixed(1).replace(".", ",") + " Go"
}

function prefixOf(cwd) {
  return cwd === "/" ? "/" : cwd.replace(/\/$/, "") + "/"
}

function rowsAt(cwd) {
  const prefix = prefixOf(cwd)
  const dirs = new Map()
  const files = []
  for (const [id, e] of Object.entries(state.entries)) {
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

function roots() {
  return rowsAt("/").filter((r) => r.dir)
}

function photoMonths() {
  const by = {}
  for (const [id, e] of Object.entries(state.entries)) {
    const path = e.path || ""
    const name = path.split("/").pop() || ""
    if (!IMAGE.test(name)) continue
    const seg = path.match(/^\/photos\/(\d{4})\//)
    const d = new Date(e.mtime || 0)
    const year = seg ? seg[1] : String(d.getFullYear())
    const m = (name.match(/^\d{4}-(\d{2})-\d{2}/) ? Number(RegExp.$1) : d.getMonth() + 1) || 1
    ;(by[year] ||= {})[m] ||= []
    by[year][m].push({ ...e, id, name })
  }
  const years = Object.keys(by).sort((a, b) => b - a)
  const months = []
  for (const year of years) {
    for (const m of Object.keys(by[year]).map(Number).sort((a, b) => b - a)) {
      months.push({ year, m, label: `${MONTHS_SHORT[m - 1]} ${year}`, items: by[year][m] })
    }
  }
  return { by, years, months, total: months.reduce((n, x) => n + x.items.length, 0) }
}

function homeView() {
  const p = location.pathname.replace(/\/$/, "") || "/"
  if (p === "/photos") return "photos"
  if (p === "/drive") return "files"
  return state.large ? "files" : "switcher"
}

function viewName() {
  if (state.view === "photos") return "Photos"
  if (state.view === "files") return "Files"
  return "Drive"
}

function viewPlace() {
  if (state.view === "photos") return state.photoPlace || ""
  if (state.cwd === "/") return "Drive"
  return state.cwd.split("/").filter(Boolean)
}

function primed() {
  const ph = photoMonths()
  if (ph.months[0]) state.photoPlace = `${MONTHS[ph.months[0].m - 1]} ${ph.months[0].year}`
  state.view = homeView()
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
  try { localStorage[cacheKey] = JSON.stringify({ entries: res.entries }) } catch {}
  drive.publishDisk?.(res.entries)?.catch(() => {})
  if (!res.hadIndex || res.delta >= 50) drive.compact(res.entries, res.version).catch(() => {})
  primed()
}

function goView(v) {
  state.view = v
  state.palette = false
  if (v === "files" && !state.cwd) state.cwd = "/"
}

function left() {
  if (state.large) {
    if (state.view !== "files") { goView("files"); return }
    if (state.cwd !== "/") {
      const parts = state.cwd.split("/").filter(Boolean)
      parts.pop()
      state.cwd = parts.length ? "/" + parts.join("/") : "/"
    }
    return
  }
  state.view = "switcher"
}

function hideBack() {
  return state.large && state.view === "files" && state.cwd === "/"
}

let pending = null

function cancelled(e) {
  const n = e?.name || ""
  const m = String(e?.message || "")
  return n === "NotAllowedError" || n === "AbortError" || /not allowed|abort|cancel|denied/i.test(m)
}

async function doUnlock() {
  state.lockErr = ""
  pending = null
  if (!state.canPasskey) {
    state.codeOpen = true
    return
  }
  if (state.bootCreds) {
    try {
      await drive.unlock()
      await finishUnlock()
      return
    } catch (e) {
      if (cancelled(e)) return
      if (e?.needRecovery && e.cred) {
        pending = { cred: e.cred, prf: drive.wrapSecret(e.cred, e.prf), existing: true }
        state.codeOpen = true
        return
      }
    }
  }
  try {
    const first = !state.bootCreds && !HEALTH.recovery
    const { cred, prf } = await drive.createCredential(first ? "create" : "enroll")
    const secret = drive.wrapSecret(cred, prf)
    if (first) {
      await drive.registerWith(cred, secret, navigator.platform || "device")
      state.bootCreds++
      await finishUnlock()
      return
    }
    pending = { cred, prf: secret, existing: false }
    state.codeOpen = true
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
          state.codeOpen = true
          return
        }
      }
    }
    state.lockErr = /already set up/i.test(String(e?.message)) ? "" : (e.message || "")
    state.codeOpen = true
  }
}

async function finishUnlock() {
  state.codeOpen = false
  state.lockErr = ""
  state.locked = false
  pending = null
  await boot()
}

async function doRecover() {
  if (!state.codeInput) return
  state.lockErr = ""
  try {
    await drive.recover(state.codeInput)
    state.codeInput = ""
    if (pending?.cred) {
      if (pending.existing) await drive.sealCurrent(pending.cred, pending.prf)
      else {
        await drive.enrollWith(pending.cred, pending.prf, navigator.platform || "device")
        state.bootCreds++
      }
    }
    await finishUnlock()
  } catch (e) { state.lockErr = e.message }
}

async function openFile(r) {
  if (r.dir) { state.cwd = r.path; return }
  try {
    const bytes = await drive.get(`/o/${r.id}`)
    const a = document.createElement("a")
    a.href = URL.createObjectURL(new Blob([bytes]))
    a.download = r.name
    a.click()
  } catch (e) { alert(e.message) }
}

function paletteHits() {
  const q = state.paletteQ.trim().toLowerCase()
  const go = [
    { name: "Files", view: "files" },
    { name: "Photos", view: "photos" },
  ].filter((x) => !q || x.name.toLowerCase().includes(q))
  const files = []
  for (const [id, e] of Object.entries(state.entries)) {
    const path = e.path || ""
    const name = path.split("/").pop() || ""
    if (q && !path.toLowerCase().includes(q) && !name.toLowerCase().includes(q)) continue
    files.push({ id, path, name, size: e.size })
    if (files.length >= 8) break
  }
  const cmds = [{ name: "Upload" }].filter((x) => !q || x.name.toLowerCase().includes(q))
  return { go, files, cmds }
}

function pick() {
  state.palette = false
  document.getElementById("pick").click()
}

async function upload(event) {
  const files = [...event.target.files]
  event.target.value = ""
  if (DEMO || !files.length) return
  let n = 0
  for (const f of files) {
    state.busy = `Encrypting ${++n}/${files.length}…`
    try {
      const id = drive.randId()
      const bytes = new Uint8Array(await f.arrayBuffer())
      const when = f.lastModified || Date.now()
      const path = IMAGE.test(f.name)
        ? `/photos/${new Date(when).getFullYear()}/${f.name}`
        : `${state.cwd === "/" ? "" : state.cwd.replace(/\/$/, "")}/${f.name}`
      await drive.put(`/o/${id}`, bytes)
      await drive.journal({ op: "put", id, path, size: bytes.length, mtime: when })
      state.entries = { ...state.entries, [id]: { path, size: bytes.length, mtime: when } }
    } catch (e) { alert(`${f.name}: ${e.message}`); break }
  }
  state.busy = ""
}

function seed() {
  const entries = {}
  let n = 0
  for (let y = 2024; y >= 2019; y--) {
    for (let m = 12; m >= 1; m--) {
      const count = m === 7 ? 28 : 12
      for (let d = 1; d <= count; d++) {
        const id = "p" + n++
        const mm = String(m).padStart(2, "0")
        const dd = String(d).padStart(2, "0")
        entries[id] = { path: `/photos/${y}/${y}-${mm}-${dd}.jpg`, size: 1_800_000 + n * 97, mtime: Date.UTC(y, m - 1, d) }
      }
    }
  }
  for (const [folder, count] of [["Archive", 48], ["Notes", 12], ["Music", 30], ["Videos", 9]]) {
    for (let i = 1; i <= count; i++) {
      entries["f" + n++] = { path: `/${folder}/item-${String(i).padStart(2, "0")}`, size: 4096 * i, mtime: Date.now() - i * 86400000 }
    }
  }
  return entries
}

function tint(id) {
  let h = 2166136261
  for (let i = 0; i < id.length; i++) h = Math.imul(h ^ id.charCodeAt(i), 16777619)
  return (h >>> 0) % 360
}

const Slot = (n = 56) => html`
  <svg width="${n}" height="${n}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round">
    <rect x="2.75" y="2.75" width="18.5" height="18.5" rx="5"/>
    <rect x="6.5" y="10.2" width="11" height="3.6" rx="1.8" fill="currentColor" stroke="none"/>
  </svg>
`

const Icon = (name) => {
  const paths = {
    photos: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3.2" y="3.2" width="7.8" height="7.8" rx="1.6"/><rect x="13" y="3.2" width="7.8" height="7.8" rx="1.6"/><rect x="3.2" y="13" width="7.8" height="7.8" rx="1.6"/><circle cx="16.9" cy="16.9" r="3.9"/></svg>`,
    notes: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"><rect x="5.5" y="3" width="13" height="18" rx="2"/><path d="M8.5 8.5h7M8.5 12h7M8.5 15.5h4.5"/></svg>`,
    music: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.1" stroke-linecap="round"><path d="M6 16V9M10 16V5.5M14 16V8M18 16V6.5"/></svg>`,
    videos: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3.5" y="5.5" width="17" height="13" rx="2.2"/><path d="M10 9.2v5.6l5-2.8z" fill="currentColor" stroke="none"/></svg>`,
    file: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linejoin="round"><path d="M7 3.5h7.5L19 8v12.5H7z"/><path d="M14.5 3.5V8H19"/></svg>`,
    drive: Slot(18),
    search: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><circle cx="10.5" cy="10.5" r="6.2"/><path d="M15.2 15.2 20 20"/></svg>`,
    back: html`<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M14.5 5 7 12l7.5 7"/></svg>`,
  }
  return paths[name] || paths.file
}

function glyphFor(r) {
  if (!r.dir) return Icon("file")
  const n = r.name.toLowerCase()
  if (n === "photos") return Icon("photos")
  if (n === "notes") return Icon("notes")
  if (n === "music") return Icon("music")
  if (n === "videos" || n === "video") return Icon("videos")
  return Icon("drive")
}

const Lock = component(() => html`
  <div class="lock">
    ${Slot()}
    <div class="name">Drive</div>
    ${() => state.lockErr ? html`<div class="err">${() => state.lockErr}</div>` : ""}
    ${() => state.codeOpen ? html`
      <input class="field" type="password" autocomplete="off" placeholder="xxxx-xxxx-…"
        value="${() => state.codeInput}"
        @input="${(e) => { state.codeInput = e.target.value }}"
        @keyup="${(e) => e.key === "Enter" && doRecover()}" />
      <button class="go" @click="${() => doRecover()}">Unlock</button>
      <button class="alt" @click="${() => { state.codeOpen = false; state.codeInput = ""; state.lockErr = ""; pending = null }}">back</button>
    ` : html`
      <button class="go" @click="${() => doUnlock()}">Unlock</button>
    `}
  </div>
`)

const Chrome = component(() => html`
  <div class="float">
    ${() => hideBack()
      ? html`<span class="ghost"></span>`
      : html`<button class="ghost" @click="${() => left()}">${() => state.large ? Icon("back") : Slot(20)}</button>`}
    <div class="ttl">
      <span class="app">${() => viewName()}</span>
      <span class="place">${() => {
        const p = viewPlace()
        if (Array.isArray(p)) {
          const last = p[p.length - 1]
          const rest = p.slice(0, -1)
          return html`<span class="dim">Drive${rest.length ? html`<span class="sep">›</span>${rest.join(" › ")}` : ""}</span><span class="sep">›</span>${last}`
        }
        return p
      }}</span>
    </div>
    <button class="ghost" @click="${() => { state.palette = true; state.paletteQ = "" }}">${Icon("search")}</button>
  </div>
`)

const Switcher = component(() => html`
  <div class="sw">
    <div class="sw-mark">${Slot(28)}</div>
    <button class="sw-row" @click="${() => goView("files")}">Files</button>
    <button class="sw-row" @click="${() => goView("photos")}">Photos</button>
  </div>
`)

function fileRow(r) {
  return html`
    <button class="q-row" @click="${() => openFile(r)}">
      ${glyphFor(r)}
      <div class="body">
        <div class="name">${r.dir ? r.name.replace(/^./, (c) => c.toUpperCase()) : r.name}</div>
        <div class="meta">${r.dir ? String(r.n).replace(/\B(?=(\d{3})+(?!\d))/g, " ") : pretty(r.size)}</div>
      </div>
      <div class="${r.dir ? "chev" : "chev off"}">›</div>
    </button>
  `.key(r.dir ? r.path : r.id)
}

const Files = component(() => html`
  <div class="view">
    ${() => state.large ? html`
      <div class="split">
        <div class="pane q-side">${() => roots().map((r) => fileRow(r))}</div>
        <div class="pane pad-chrome">${() => rowsAt(state.cwd).map((r) => fileRow(r))}</div>
      </div>
    ` : html`
      <div class="pad-chrome">${() => rowsAt(state.cwd).map((r) => fileRow(r))}</div>
    `}
  </div>
`)

function photoTile(p) {
  return html`<div class="${"th t" + (tint(p.id) % 8)}"></div>`.key(p.id)
}

const Photos = component(() => html`
  <div class="view" id="scroller" @scroll="${(e) => onPhotoScroll(e.currentTarget)}">
    <div class="pad-chrome">
      ${() => photoMonths().months.slice(0, 8).map((mo) => html`
        <div data-label="${mo.label}">
          <div class="mosaic p">${mo.items.map(photoTile)}</div>
        </div>
      `.key(mo.label))}
    </div>
    <div class="rail">
      ${() => photoMonths().years.map((y) => html`<span class="${(state.photoPlace || "").endsWith(y) ? "y on" : "y"}">${y}</span>`)}
    </div>
    ${() => state.chip ? html`<div class="chip-date">${() => state.chip}</div>` : ""}
  </div>
`)

function onPhotoScroll(el) {
  const marker = el.scrollTop + 80
  let label = ""
  for (const section of el.querySelectorAll("[data-label]")) {
    if (section.offsetTop <= marker) label = section.dataset.label
  }
  if (label) {
    const [short, year] = label.split(" ")
    const m = MONTHS_SHORT.indexOf(short) + 1
    if (m) state.photoPlace = `${MONTHS[m - 1]} ${year}`
    state.chip = label
  }
}

const Palette = component(() => html`
  <div class="scrim" @click="${() => { state.palette = false }}"></div>
  <div class="palette">
    <input class="q" type="search" placeholder="Search" value="${() => state.paletteQ}"
      @input="${(e) => { state.paletteQ = e.target.value }}" />
    ${() => {
      const h = paletteHits()
      return html`
        ${h.go.length ? html`<div class="grp">Go to</div>` : ""}
        ${h.go.map((x, i) => html`
          <button class="${i === 0 && !state.paletteQ ? "hit on" : "hit"}" @click="${() => goView(x.view)}">
            <span>${x.name}</span>
          </button>
        `.key(x.view))}
        ${h.files.length ? html`<div class="grp">Files</div>` : ""}
        ${h.files.map((f) => html`
          <button class="hit" @click="${() => { state.palette = false; openFile({ ...f, dir: false, name: f.name }) }}">
            <span>${f.path}</span><span class="k">${pretty(f.size)}</span>
          </button>
        `.key(f.id))}
        ${h.cmds.length ? html`<div class="grp">Commands</div>` : ""}
        ${h.cmds.map((c) => html`
          <button class="hit" @click="${() => pick()}">
            <span>${c.name}</span>
          </button>
        `.key(c.name))}
      `
    }}
  </div>
`)

html`
  <div class="${() => "root" + (!state.locked && state.view === "photos" ? " has-rail" : "") + (!state.locked && state.view === "switcher" && !state.large ? " sw-home" : "")}">
    ${() => state.busy ? html`<div class="busy">${() => state.busy}</div>` : ""}
    ${() => state.locked ? Lock() : Chrome()}
    ${() => state.locked ? "" : state.view === "switcher" && !state.large ? Switcher() : state.view === "photos" ? Photos() : Files()}
    ${() => state.palette ? Palette() : ""}
  </div>
`(document.getElementById("app"))

window.addEventListener("keydown", (e) => {
  if ((e.metaKey || e.ctrlKey) && e.key === "k") {
    e.preventDefault()
    if (!state.locked) { state.palette = !state.palette; state.paletteQ = "" }
  }
  if (e.key === "Escape") state.palette = false
})

document.getElementById("pick").addEventListener("change", upload)

if (DEMO) {
  state.entries = seed()
  primed()
} else {
  try {
    state.canPasskey = !!drive.nativeKind() || (!!window.PublicKeyCredential && (await PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable()))
  } catch { state.canPasskey = false }
  if (await drive.restore()) {
    state.locked = false
    await boot()
  }
}
