// Photos: gallery, rail, virtual grid, photo search (meta + seek). An app of the page: registers into app.js's
// registry, takes core's state and services from its exports. Delete this file's <script> in index.html and the
// page boots without a Photos app.
import { drive } from "../drive.js"
import { CHIP, IMAGE, MONTHS, MONTHS_SHORT, VIDEO, dispatch, esc, flushMeta, framed, genThumb, genVideoThumb, listThumbs, loadThumb, phUrl, register, render, searchBar, state, thumbCache, thumbOnlyBytes, tint, videoCells, warmThumbs, wide } from "../app.js"


// A Live Photo lands as two files: the still and, beside it, a clip of the same name — the still's
// motion, not a second photo. The clip folds into its still: one tile, no play badge. Same folder
// only, since a phone recycles IMG_2131 from one year to the next.
function photoMonths(entries) {
  const by = {}
  const yearCounts = {}
  const items = []
  const clips = []
  const stills = new Map()
  for (const [id, e] of Object.entries(entries)) {
    const path = e.path || ""
    const name = path.split("/").pop() || ""
    const image = IMAGE.test(name)
    const video = VIDEO.test(name)
    if ((!image && !video) || e.trash) continue
    const p = { id, o: e.o, path, size: e.size, k: e.k, mtime: e.mtime, t: e.t, cam: e.cam, lens: e.lens, city: e.city, state: e.state, country: e.country, by: e.by, dur: e.dur, ph: e.ph, name, image, video }
    if (video) clips.push(p)
    else { stills.set(path.replace(/\.[^.]+$/, "").toLowerCase(), p); items.push(p) }
  }
  for (const clip of clips) {
    const still = stills.get(clip.path.replace(/\.[^.]+$/, "").toLowerCase())
    if (still) still.live = clip
    else items.push(clip)
  }
  for (const p of items) {
    const seg = p.path.match(/^\/photos\/(\d{4})\//)
    const t = p.t // EXIF taken (ms) — truth; path year + filename date are heuristics for the rest
    const d = new Date(t || p.mtime || 0)
    const year = t ? String(d.getFullYear()) : seg ? seg[1] : String(d.getFullYear())
    const m = (t ? d.getMonth() + 1 : p.name.match(/^\d{4}-(\d{2})-\d{2}/) ? Number(RegExp.$1) : d.getMonth() + 1) || 1
    ;(by[year] ||= {})[m] ||= []
    by[year][m].push(p)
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
let lastScroll = 0
function photos() {
  if (photoCache && photoCache.entries === state.entries) return photoCache
  const value = photoMonths(state.entries)
  value.entries = state.entries
  value.monthByLabel = new Map(value.months.map((mo) => [mo.label, mo]))
  value.byId = new Map()
  // A clip's id resolves to the still it belongs to: a search or a look-alike hit on the motion
  // shows the pair's face, not a second tile.
  for (const mo of value.months) for (const p of mo.items) { value.byId.set(p.id, p); if (p.live) value.byId.set(p.live.id, p) }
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
  const blur = !p.url && p.ph ? `<img class="blur" src="${phUrl(p)}" alt="">` : ""
  const img = p.url
    ? `<img data-pid="${esc(p.id)}" src="${p.url}" decoding="async" class="on" alt="">`
    : `<img data-pid="${esc(p.id)}" decoding="async" alt="">`
  return `<div class="th t${tint(p.id)}" data-act="photo" data-id="${esc(p.id)}">${blur}${img}${p.video ? `<span class="play"></span>` : ""}</div>`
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
  const previous = main.querySelector("#scroller")
  let scrollTop = previous?.scrollTop || 0
  let anchor = null
  if (scrollTop) {
    const top = previous.getBoundingClientRect().top
    // Keep a surviving visible photo in place, even when newer rows arrive above it.
    for (const tile of previous.querySelectorAll(".th")) {
      const rect = tile.getBoundingClientRect()
      const photo = ph.byId.get(tile.dataset.id)
      if (rect.bottom > top && photo) {
        anchor = { photo, offset: rect.top - top }
        break
      }
    }
  }
  const y0 = ph.years[0] || ""
  if (!previous) document.querySelector(".root")?.classList.remove("away")
  main.innerHTML = `<div class="photos">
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
  // Size every month before restoring: empty virtual sections cannot hold scrollTop.
  if (previous) {
    const cols = photoCols()
    const tile = (scroller.clientWidth - 2 * (cols - 1)) / cols
    let y = parseFloat(getComputedStyle(scroller).paddingTop)
    for (const section of scroller.children) {
      const month = ph.monthByLabel.get(section.dataset.label)
      const height = monthHeight(month.items.length, tile, cols)
      section.style.height = height + "px"
      const index = anchor ? month.items.indexOf(anchor.photo) : -1
      if (index !== -1) scrollTop = y + Math.floor(index / cols) * (tile + 2) - anchor.offset
      y += height
    }
    scroller.scrollTop = scrollTop
  }
  lastScroll = scroller.scrollTop
  onPhotoScroll(scroller)
  performance.mark("photos:grid")
  backfillThumbs() // the warm pass runs at unlock (app.js); this only mints what t/ still lacks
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
  const root = document.querySelector(".root")
  const y = el.scrollTop
  if (state.pq != null) root?.classList.remove("away")
  else if (y < 8) root?.classList.remove("away")
  else if (y > lastScroll + 4) root?.classList.add("away")
  else if (y < lastScroll - 4) root?.classList.remove("away")
  lastScroll = y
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
    // A tile dropped while the store asked for air stays pending: the 500 ms sweep retries it.
    if (r.bottom > -600 && r.top < innerHeight + 600 && enqueueThumb(img, img._p)) pendingThumbs.delete(img)
  }
}
function enqueueThumb(el, p) {
  if (!p || p.url || p._q) return true
  if (p._until > Date.now() || drive._pauseUntil > Date.now()) return false
  p._q = true
  thumbQ.push([el, p])
  pumpThumbs()
  return true
}
function pumpThumbs() {
  while (thumbActive < 8 && thumbQ.length) {
    const [el, p] = thumbQ.shift()
    thumbActive++
    loadThumb(el, p).catch((e) => {
      p._q = false
      if (e?.status === 429 || e?.status === 500 || e?.status === 503) {
        p._until = Date.now() + 30_000
        if (el.isConnected && !el.getAttribute("src")) pendingThumbs.add(el) // the sweep picks it up once the store breathes again
      }
    }).finally(() => { thumbActive--; pumpThumbs() })
  }
}
setInterval(() => (pendingThumbs.size) && sweep(), 500)

// The header says what is left to mint: a repaint per thumb would rebuild the grid, so the
// subtitle is written in place. Nothing to mint, nothing shown.
function showMint() {
  const el = document.querySelector(".root .hdr .ttl .place")
  if (el && state.app === "photos") el.textContent = app.place()
}
// Idle backfill: one /ls of t/ names the missing thumbs; regenerate them one at a
// time (each PUT is permanent for every device — the 404 storm shrinks to zero).
let backfillBusy = false
// Photos and videos with no t/ at all — a count of the drive, not of this pass: one whose
// decode failed (a tiled HEIC on Chrome) is still a photo without a thumbnail, and saying
// "1" while the search says "92 waiting for thumbs" would be a lie of omission.
let toMint = 0
const countMint = (have) => {
  toMint = [...photos().byId.values()].filter((p) => (p.image || p.video) && !have.has(p.o)).length
  showMint()
}
async function backfillThumbs() {
  if (backfillBusy || thumbActive || thumbQ.length || !drive.mk || document.hidden || document.querySelector(".lightbox")) return
  if (drive.paused()) return
  backfillBusy = true
  try {
    const have = await listThumbs()
    if (thumbActive || thumbQ.length || !drive.mk || document.hidden || document.querySelector(".lightbox")) return
    const missing = [...photos().byId.values()].filter((p) => (p.image || p.video) && !have.has(p.o) && !p._noThumb)
    countMint(have)
    let minted = 0
    for (const p of missing) {
      if (thumbActive || thumbQ.length || !drive.mk || document.hidden || document.querySelector(".lightbox")) break
      try {
        const bytes = p.video ? await genVideoThumb(p) : await genThumb(p)
        if (!bytes) { p._noThumb = true; continue }
        have.add(p.o)
        const cache = await thumbCache()
        cache?.put(`/t/${p.o}`, bytes).catch(() => {})
        if (++minted % 32 === 0 && !document.querySelector(".lightbox")) kickSeek()
        toMint--
        showMint()
      } catch (e) {
        if (e?.status === 429 || e?.status === 500 || e?.status === 503) break
        p._noThumb = true
      }
      await new Promise((r) => setTimeout(r, 200))
    }
    if (minted && !document.querySelector(".lightbox")) kickSeek()
    await warmThumbs([...photos().byId.values()])
    await flushMeta()
  } catch {} finally { backfillBusy = false }
}
// Minting no longer waits for the gallery: a drive is a drive whatever screen is on, and the
// backlog is what makes every other device instant. Still off while the tab is hidden, while the
// grid is loading tiles, and while the viewer holds the bandwidth.
document.addEventListener("visibilitychange", () => { if (!document.hidden) backfillThumbs() })
addEventListener("online", backfillThumbs)
setInterval(() => { if (!document.hidden) backfillThumbs() }, 60_000)

// --- photos search: bar covers the header; every keystroke runs the search ---

let photoSeek = { q: "", ids: [] }
let pqTimer = null
let seek = null // the seek layer below, once loaded; everything guards with seek?. — declared here: register() paints before that block runs
// Metadata predicates: "2013", "june 2013", "2013-06", "redmi", "video", "italy", "monterosso al mare", "IMG_2193" —
// pure local filter on index fields (t, cam, lens, place, by, name, kind), instant, works without the model.
// Unrecognized tokens hand the query to the vector search untouched.
// A filename token has to start the name or be one of its segments: "vacation.jpg" is no hit
// for "cat" — that one is the model's job.
const nameHit = (name, tok) => name.startsWith(tok) || name.split(/[^a-z0-9]+/).includes(tok)
const KIND = { photo: "image", photos: "image", image: "image", images: "image", video: "video", videos: "video", clip: "video", clips: "video" }
const placeOf = (p) => [p.city, p.state, p.country].filter(Boolean).join(" ").toLowerCase()
function metaHits(query) {
  const ph = photos()
  let year = null, month = null, kind = null
  const toks = []
  for (const tok of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const ym = tok.match(/^((?:19|20)\d{2})(?:-(\d{1,2}))?$/)
    if (ym) { year = ym[1]; if (ym[2] >= 1 && ym[2] <= 12) month = Number(ym[2]); continue }
    const mi = tok.length >= 3 ? MONTHS.findIndex((m) => m.toLowerCase().startsWith(tok)) : -1
    if (mi >= 0) { month = mi + 1; continue }
    if (KIND[tok]) { kind = KIND[tok]; continue }
    toks.push(tok)
  }
  if (year == null && month == null && kind == null && !toks.length) return null
  const matches = (p, tok) => (p.cam || "").toLowerCase().includes(tok) || (p.lens || "").toLowerCase().includes(tok) || placeOf(p).includes(tok) || (p.by || "").toLowerCase() === tok || nameHit(p.name.toLowerCase(), tok)
  // Every leftover token must name a camera, a place or a file here, else it's a semantic query ("cat").
  for (const tok of toks) {
    if (!ph.months.some((mo) => mo.items.some((p) => matches(p, tok)))) return null
  }
  const ids = []
  for (const mo of ph.months) {
    if (year != null && mo.year !== year) continue
    if (month != null && mo.m !== month) continue
    for (const p of mo.items) {
      if (kind === "video" ? !p.video : kind === "image" ? p.video : false) continue
      if (!toks.every((tok) => matches(p, tok))) continue
      ids.push(p.id)
    }
  }
  return ids
}
// What the library holds, as chips: kind, cameras, places, years — a tap types the filter. Counts come from the
// index alone; nothing is fetched.
function facetsHTML() {
  const ph = photos()
  const all = ph.months.flatMap((mo) => mo.items)
  const top = (key, n = 8) => { const c = {}; for (const p of all) { const v = key(p); if (v) c[v] = (c[v] || 0) + 1 } return Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, n) }
  const chips = (title, rows, q = (v) => v) => rows.length ? `<div class="facet"><div class="meta">${title}</div><div class="chips">${rows.map(([v, n]) => `<button class="chip" data-act="pq-set" data-q="${esc(q(v))}">${esc(v)} <span>${n}</span></button>`).join("")}</div></div>` : ""
  const videos = all.filter((p) => p.video).length
  return `<div class="facets">
    ${chips("Type", [["Photos", all.length - videos], ["Videos", videos]].filter(([, n]) => n))}
    ${chips("Camera", top((p) => p.cam))}
    ${chips("Place", top((p) => p.country))}
    ${chips("City", top((p) => p.city))}
    ${chips("Year", ph.years.map((y) => [y, ph.yearCounts[y]]))}
  </div>`
}
let adopting = null
let asked = "" // the query the last schedule took: a query set by other means (a ?q= scene) is scheduled when its pane paints
function schedulePhotoSeek() {
  const q = (state.pq || "").trim()
  clearTimeout(pqTimer)
  asked = q
  if (!q) return
  const meta = metaHits(q)
  if (meta) {
    photoSeek = { q, ids: meta }
    paintSeekPane()
    return
  }
  if (!seek?.enabled()) {
    // Not opted in on this device yet — but an index in the store means some device was: adopt it and search,
    // rather than showing "Enable" to a visitor who typed a query (the site's "sunset" frame, a second device).
    adopting ??= seek?.load().then(() => { if (seek.count() && !seek.enabled()) { seek.enable(); schedulePhotoSeek(); paintSeekPane() } }).catch(() => {})
    return
  }
  // 100 ms: compute is ~91 ms warm (28 ms GPU embed + 62 ms scan). Queued
  // prefixes are skipped before embedding; an in-flight forward (~28 ms)
  // completes but its scan is skipped — a longer debounce would now dominate
  // the perceived latency instead of protecting anything.
  pqTimer = setTimeout(async () => {
    try {
      const ids = await seek.search(q, 60)
      if (!ids || state.app !== "photos" || (state.pq || "").trim() !== q) return
      photoSeek = { q, ids: ids.filter((id) => findPhoto(id)) }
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
  const open = state.app === "photos" && state.pq != null
  const q = open ? state.pq.trim() : ""
  let pane = document.getElementById("seekpane")
  const n = document.querySelector(".hdr .bar .n")
  if (n) n.textContent = q && photoSeek.q === q && !photoSeek.err ? String(photoSeek.ids.length) : "" // the count rides the field, beside ✕
  if (!root || !open) { pane?.remove(); return }
  if (!pane) {
    pane = document.createElement("div")
    pane.id = "seekpane"
    pane.className = "view seekpane"
    root.appendChild(pane)
  }
  if (!q) { // the field is open and empty: what there is to filter on
    if (pane.dataset.key !== "facets") { pane.dataset.key = "facets"; pane.innerHTML = facetsHTML() }
    return
  }
  const fresh = photoSeek.q === q
  if (!fresh && asked !== q) schedulePhotoSeek()
  if (!seek?.enabled() && !fresh) {
    pane.dataset.key = "off"
    pane.innerHTML = seek
      ? `<div class="seek-note"><button class="go" data-act="seek-on">Enable photo search</button><div>One-time model download; indexing runs on this device. Dates, cameras and places ("june 2013", "redmi", "italy", "video") search instantly without it.</div></div>`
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

// One similarity ranking per viewer target, after the optional index has loaded.
let lookOff = false
const lookRequests = new WeakMap()
function paintLook(overlay, id, ids, status = "No similar photos or videos") {
  ids = ids.filter((x) => x !== id && findPhoto(x))
  overlay.querySelector(".look")?.remove()
  overlay.insertAdjacentHTML("beforeend", `<div class="look${lookOff ? " off" : ""}"><button class="grab" type="button" aria-label="Similar"></button><div class="similar">${ids.length ? ids.map((x) => tileHTML(findPhoto(x))).join("") : `<div class="similar-status" role="status">${esc(status)}</div>`}</div></div>`)
  bindLook(overlay)
  sweepSoon()
}
function bindLook(overlay) {
  const grab = overlay.querySelector(".look .grab")
  if (!grab) return
  let y0 = 0, dragged = false
  const apply = () => {
    overlay.querySelector(".look")?.classList.toggle("off", lookOff)
  }
  grab.addEventListener("pointerdown", (e) => {
    y0 = e.clientY
    dragged = false
    grab.setPointerCapture(e.pointerId)
  })
  grab.addEventListener("pointermove", (e) => {
    if (Math.abs(e.clientY - y0) > 8) dragged = true
  })
  grab.addEventListener("pointerup", (e) => {
    if (!dragged) return
    lookOff = e.clientY > y0
    apply()
  })
  grab.addEventListener("click", (e) => {
    e.preventDefault()
    e.stopPropagation()
    if (dragged) return
    lookOff = !lookOff
    apply()
  })
}

const app = {
  title: "Photos",
  mint: backfillThumbs, // core runs it once the warm pass is through (app.js)
  paint: paintPhotos,
  extra: paintSeekPane,
  find: findPhoto,
  place() {
    const n = photos().total
    if (!n) return ""
    const left = toMint > 0 ? ` · ${toMint.toLocaleString()} without a thumbnail` : ""
    return `${n.toLocaleString()} photo${n === 1 ? "" : "s"}${left}`
  },
  chrome(hdr) { // closed: the shell header. Open: the field covers it
    if (state.pq == null) return false
    hdr.className = "hdr"
    if (hdr.querySelector(".pq")) return true
    hdr.innerHTML = searchBar("pq", state.pq, "Search photos", "photo-search-off", "photo-search-clear")
    if (!framed) hdr.querySelector(".pq")?.focus() // a framed app (deck, past.app) never grabs focus: on a phone that raises the keyboard and scrolls the page
    return true
  },
  act(act, el) {
    if (state.app !== "photos") return false
    if (act === "pq-set") { // a facet chip: the filter lands in the field as if typed
      const q = document.querySelector(".pq")
      if (q) { q.value = el.dataset.q; q.focus() }
      state.pq = el.dataset.q
      schedulePhotoSeek()
      paintSeekPane()
      return true
    }
    if (act === "search") { document.querySelector(".root")?.classList.remove("away"); if (seek?.enabled()) seek.warmText?.(); dispatch({ type: "pq", value: "" }); return true }
    if (act === "photo-search-off") { photoSeek = { q: "", ids: [] }; document.querySelector(".root")?.classList.remove("away"); dispatch({ type: "pq", value: null }); return true }
    if (act === "up") { dispatch({ type: "go", app: "files", path: photosFolder() }); return true } // Back: the folder behind the gallery; its own Back is the root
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
    if (act === "seek-pause") { seek.pause(true); dispatch({ type: "palette", open: false }); return true }
    if (act === "seek-resume") { seek.pause(false); dispatch({ type: "palette", open: false }); kickSeek(); return true }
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
  async lightbox(overlay, id, video, signal) {
    const request = {}
    lookRequests.set(overlay, request)
    const current = () => !signal?.aborted && overlay.isConnected && overlay.dataset.id === id && lookRequests.get(overlay) === request
    if (!current()) return
    paintLook(overlay, id, [], "") // the strip's own height, no caption: the ranking is one frame away on a loaded index
    try {
      const index = await seekReady
      if (!current()) return
      if (!index) { paintLook(overlay, id, [], "Similar unavailable"); return }
      await index.load()
      if (!current()) return
      if (!index.count()) { paintLook(overlay, id, [], "Nothing indexed yet"); return }
      // A film is one entry but many subjects: the look-alikes follow the playhead. A moment
      // whose strip cell was indexed ranks from its stored vector — a scan, no model, no wait.
      // Between two indexed moments of a long film the picture on screen can still be embedded,
      // but only while the panel is open to show the answer, and at most every 5 seconds.
      if (video) {
        await index.frames()
        if (!current()) return
        let wanted = null
        let ranking = false
        const rank = async () => {
          if (ranking) return
          ranking = true
          try {
            while (wanted && current()) {
              const grab = wanted
              wanted = null
              const bytes = await grab()
              if (!bytes) continue
              const ids = await index.like(bytes, 24)
              if (current()) paintLook(overlay, id, ids)
            }
          } catch {} finally { ranking = false }
        }
        overlay.addEventListener("frame", (ev) => {
          if (!current()) return
          const { at, tick, grab } = ev.detail ?? {}
          const known = at == null ? null : index.frameLike(id, at, 24)
          if (known && !tick) { paintLook(overlay, id, known); return }
          if (lookOff || !grab) return
          wanted = grab
          void rank()
        })
      }
      if (!index.has(id)) { paintLook(overlay, id, [], video ? "Similar follows the picture" : "Not indexed yet"); return }
      paintLook(overlay, id, index.similar(id, 24))
    } catch {
      if (current()) paintLook(overlay, id, [], "Could not load similar")
    }
  },
}

// --- seek: on-device semantic photo search (encrypted index, SigLIP2 in the browser or the shell) ---
// Loads seek.js and decorates the app. Delete this block or the file: the search pane keeps
// dates and cameras, the viewer loses its look-alikes, the palette its "Enable photo search".

// Dynamic import ON PURPOSE: seek.js is a deletable layer — a static import
// would crash this app when the file is removed; this one just degrades.
const seekReady = import("./seek.js").then((m) => {
  seek = m.seek
  seek.onchange = () => {
    if (state.palette) render() // the palette's commands follow the index (Enable, Index N now)
    if (!state.palette && state.pq != null) paintSeekPane()
    paintSeekBadge()
  }
  app.kick = kickSeek
  app.warm = () => { if (seek.enabled() && !seek.lean()) seek.warmText?.() } // the text tower; a lean device (phone, shell) keeps its RAM until the search bar opens
  app.commands = () => !photos().total ? []
    : !seek.enabled() ? [{ name: "Enable photo search", act: "seek-on" }]
    : seek.paused() ? [{ name: "Resume photo indexing", act: "seek-resume" }]
    : drive.nativeKind() === "ios" && seekPending() ? [{ name: `Index ${seekPending()} photos now`, act: "seek-index-now" }]
    : seekPending() && seek.builds() ? [{ name: "Pause photo indexing", act: "seek-pause" }] : []
  app.flags = () => ({ seek: seek.enabled() }) // publishDisk: the shells' background tasks honour the opt-in
  if (state.pq) seekOn() // a ?q= scene painted before this module loaded
  setInterval(kickSeek, 300_000) // pick up freshly minted thumbs; no-op while busy or hidden
  return seek
}).catch(() => null)
register("photos", app)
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

// Bottom pill while seek works on this device — model download, indexing x/y, reading text, filmstrips — whatever
// screen is up: a GPU at 100 % with no word on why is worse than a pill. Same look as the app's `.busy`.
// A click sends it away until the state changes: news is worth an interruption, a number slowly counting
// down is not. States that are only a count ("512 indexed") show while a search surface is open.
let badgeOff = ""
function paintSeekBadge() {
  const open = state.palette || state.pq != null
  const working = seek?.state && /downloading|loading|compiling|warming|indexing|reading/.test(seek.state)
  const busy = working || (open && seek?.state && /waiting|pending/.test(seek.state))
  let b = document.getElementById("seekbadge")
  if (!busy || seek.state === badgeOff) { b?.remove(); return }
  if (!b) {
    b = document.createElement("div")
    b.id = "seekbadge"
    b.className = "busy"
    b.title = "Dismiss"
    b.addEventListener("click", () => { badgeOff = seek.state; b.remove() })
    document.body.appendChild(b)
  }
  if (b.dataset.state !== seek.state) {
    b.dataset.state = seek.state
    const m = seek.state.match(/^(.*) (\d+%)$/) // the number gets a reserved three-digit slot: no shuffle at each ten
    b.innerHTML = m ? `${esc(m[1])} <span class="pct">${m[2]}</span>` : esc(seek.state)
    const pct = m?.[2] ?? seek.state.match(/(\d+)\/(\d+)/)?.slice(1).reduce((a, t) => `${Math.round((a / t) * 100)}%`) ?? "0%"
    b.style.setProperty("--p", pct)
  }
}
function kickSeek() {
  if (!drive.mk) return // sync self-gates: it adopts account-wide opt-in from existing chunks
  const items = photos().months.flatMap((mo) => mo.items) // one object per tile: a Live Photo's clip rides with its still, and needs no strip of its own
  // Photos first, then the moments of the films: a strip is minted from decoded keyframes, the
  // dearest read of the library, and nothing waits on it.
  seek.sync(items.filter((p) => p.image || p.video), (id) => thumbOnlyBytes(findPhoto(id)))
    .then(() => seek.syncFrames(items.filter((p) => p.video), (id) => videoCells(findPhoto(id))))
    .catch(() => {})
}
// Search asked for (palette command, ?q= scene): flag on, downloads start (`sync` orders them), pending query runs.
function seekOn() {
  if (!seek) return
  if (!seek.enabled()) seek.enable()
  kickSeek()
  schedulePhotoSeek()
}

