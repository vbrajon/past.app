// Photos: gallery, rail, virtual grid, photo search (meta + seek). An app of the page: registers into app.js's
// registry, takes core's state and services from its exports and its thumbs from media.js (needed: the gallery is
// thumbs). Delete this file's <script> in index.html and the page boots without a Photos app.
import { drive } from "../../drive.js"
import { IMAGE, VIDEO, catchup, deviceName, dispatch, esc, framed, painted, picked, pretty, register, render, searchBar, state, tint, wide } from "../../app.js"
import { flushMeta, genThumb, genVideoThumb, listThumbs, loadThumb, phUrl, thumbCache, thumbKnown, thumbOnlyBytes, thumbsFetching, thumbsWarm, videoCells, warmThumbs } from "../media/media.js"

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"]
const MONTHS_SHORT = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
const CHIP = 26
const ICON = `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><rect x="3.2" y="3.2" width="7.8" height="7.8" rx="1.6"/><rect x="13" y="3.2" width="7.8" height="7.8" rx="1.6"/><rect x="3.2" y="13" width="7.8" height="7.8" rx="1.6"/><circle cx="16.9" cy="16.9" r="3.9"/></svg>`
// A root folder named Photos — or Photos-Pro, Photos 2019 — is a gallery: a row of Files opens it here, and its glyph says so.
const GALLERY = /^\/photos\b[^/]*$/i
// The drive's own photos folder, in its casing (/photos written here, /Photos imported): the default gallery.
function photosFolder() {
  const p = Object.values(state.entries).find((e) => /^\/photos\//i.test(e.path || ""))?.path
  return p ? p.slice(0, p.indexOf("/", 1)) : "/photos"
}
// Where a picture lands: the gallery open, the gallery folder Files is in, else the drive's own — by year under it.
function galleryAt() {
  if (state.app === "photos" && state.path !== "/") return state.path
  const root = "/" + (state.path.split("/")[1] || "")
  return state.app === "files" && GALLERY.test(root) ? root : photosFolder()
}

// A Live Photo lands as two files: the still and, beside it, a clip of the same name — the still's
// motion, not a second photo. The clip folds into its still: one tile, no play badge. Same folder
// only, since a phone recycles IMG_2131 from one year to the next.
function mediaOf(entries) {
  const items = []
  const clips = []
  const stills = new Map()
  for (const [id, e] of Object.entries(entries)) {
    const path = e.path || ""
    const name = path.split("/").pop() || ""
    const image = IMAGE.test(name)
    const video = VIDEO.test(name)
    if ((!image && !video) || e.trash) continue
    const p = { id, o: e.o, path, size: e.size, k: e.k, mtime: e.mtime, t: e.t, cam: e.cam, lens: e.lens, city: e.city, state: e.state, country: e.country, by: e.by, dur: e.dur, ph: e.ph, desc: e.desc, fav: e.fav, from: e.from, people: e.people, title: e.title, name, image, video }
    if (video) clips.push(p)
    else { stills.set(path.replace(/\.[^.]+$/, "").toLowerCase(), p); items.push(p) }
  }
  for (const clip of clips) {
    const still = stills.get(clip.path.replace(/\.[^.]+$/, "").toLowerCase())
    if (still) still.live = clip
    else items.push(clip)
  }
  return items
}
function photoMonths(items) {
  const by = {}
  const yearCounts = {}
  for (const p of items) {
    const seg = p.path.match(/^\/[^/]+\/(\d{4})\//) // a Takeout's /Photos/2019/, or any gallery folder laid out by year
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
let lastScroll = 0 // where the grid was at the last scroll event — or where the code just put it (railTo, restore): a scroll the code made is no scroll of the user's
function photos() { // the library: every photo and video of the drive, whatever folder — thumbs, the index and Settings work on it
  if (photoCache && photoCache.entries === state.entries) return photoCache
  const items = mediaOf(state.entries)
  const value = photoMonths(items)
  value.entries = state.entries
  value.items = items
  value.byId = new Map()
  // A clip's id resolves to the still it belongs to: a search or a look-alike hit on the motion
  // shows the pair's face, not a second tile.
  for (const p of items) { value.byId.set(p.id, p); if (p.live) value.byId.set(p.live.id, p) }
  photoCache = value
  return value
}

function findPhoto(id) {
  return photos().byId.get(id)
}

// The gallery is one root folder: /Photos and /Photos-Pro are two galleries, a clip in /videos is in neither.
// The open one is the app's path; "/" (the URL /photos, the palette) is the drive's own photos folder.
const folder = () => (state.path === "/" ? photosFolder() : state.path)
let galleryCache = null
function gallery() {
  const lib = photos(), at = folder()
  if (galleryCache && galleryCache.lib === lib && galleryCache.folder === at) return galleryCache
  const prefix = at + "/"
  const value = photoMonths(lib.items.filter((p) => p.path.startsWith(prefix)))
  value.lib = lib
  value.folder = at
  value.monthByLabel = new Map(value.months.map((mo) => [mo.label, mo]))
  value.ids = new Set() // a seek hit on a Live Photo's clip counts for its still, as findPhoto resolves it
  for (const mo of value.months) for (const p of mo.items) { value.ids.add(p.id); if (p.live) value.ids.add(p.live.id) }
  value.keys = value.months.flatMap((mo) => mo.items.map(keyOf)) // what All takes, once per build: the header asks on every paint
  galleryCache = value
  return value
}

const keyOf = (p) => p.live ? `${p.id},${p.live.id}` : p.id // a Live Photo is picked whole: the still and its clip move, share and go together
function tileHTML(p) {
  const blur = !p.url && p.ph ? `<img class="blur" src="${phUrl(p)}" alt="">` : ""
  const img = p.url
    ? `<img data-pid="${esc(p.id)}" src="${p.url}" decoding="async" class="on" alt="">`
    : `<img data-pid="${esc(p.id)}" decoding="async" alt="">`
  const key = keyOf(p)
  return `<div class="th t${tint(p.id)}${picked(key) ? " picked" : ""}" data-act="photo" data-id="${esc(p.id)}" data-key="${esc(key)}">${blur}${img}${p.video ? `<span class="play"></span>` : ""}</div>`
}

function photoCols() { return wide() ? 5 : 3 }

function mosaicHeight(n, tile, cols) {
  const gap = 2
  const rows = Math.max(1, Math.ceil(n / cols))
  return rows * tile + (rows - 1) * gap
}

// Only the rows in and around the window hold tiles — in the grid's months, in the search pane's pages. Every
// section is sized from its count first, so the scroll height is right before a tile exists. A phone's
// WebContent cannot carry a thousand tiles (each blur placeholder is a composited layer, ~1 MB apiece), and a
// month can hold that many. A section keeps its rows until the window nears their edge, then takes the rows a
// screen past it: one rebuild per screen scrolled, not one per row.
function fillWindow(scroller, itemsOf) {
  const cols = photoCols()
  const cw = scroller.clientWidth
  if (!cw) return
  const gap = 2
  const tile = (cw - gap * (cols - 1)) / cols
  const pitch = tile + gap
  const H = scroller.clientHeight
  const need = [scroller.scrollTop - H / 2, scroller.scrollTop + H * 1.5]
  const take = [scroller.scrollTop - H * 1.5, scroller.scrollTop + H * 2.5]
  let y = parseFloat(getComputedStyle(scroller).paddingTop) || 0
  for (const section of scroller.children) {
    const n = Number(section.dataset.n) || 0
    const rows = Math.ceil(n / cols)
    const h = mosaicHeight(n, tile, cols)
    if (section.style.height !== h + "px") section.style.height = h + "px"
    const top = y
    y += h
    const span = ([a, b]) => [Math.max(0, Math.floor((a - top) / pitch)), Math.min(rows, Math.ceil((b - top) / pitch))]
    const [n0, n1] = span(need)
    const [r0, r1] = section.dataset.on ? section.dataset.on.split("-").map(Number) : [0, 0]
    if (n1 <= n0 ? r1 <= r0 : r0 <= n0 && n1 <= r1) continue
    const [t0, t1] = n1 <= n0 ? [0, 0] : span(take)
    const items = t1 > t0 ? itemsOf(section) : []
    if (!items) continue
    section.firstElementChild.innerHTML = items.slice(t0 * cols, t1 * cols).map(tileHTML).join("")
    section.firstElementChild.style.marginTop = t1 > t0 ? t0 * pitch + "px" : ""
    section.dataset.on = t1 > t0 ? `${t0}-${t1}` : ""
  }
}

function fillPhotoWindow() {
  const scroller = document.getElementById("scroller")
  if (scroller) fillWindow(scroller, (section) => gallery().monthByLabel.get(section.dataset.label)?.items)
}

function paintPhotos(main) {
  const ph = gallery()
  const previous = main.querySelector("#scroller")
  let scrollTop = previous?.scrollTop || 0
  let anchor = null
  if (scrollTop) {
    const top = previous.getBoundingClientRect().top
    // Keep a surviving visible photo in place, even when newer rows arrive above it.
    for (const tile of previous.querySelectorAll(".th")) {
      const rect = tile.getBoundingClientRect()
      const photo = findPhoto(tile.dataset.id)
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
    <div class="rail" id="rail">${ph.years.map((yr) => { const l = railLabel(yr, ph); return `<div class="rail-y${yr === y0 ? " on" : ""}" style="flex:${ph.yearCounts[yr] || 1}">${l ? `<span>${l}</span>` : ""}</div>` }).join("")}</div>
    <div class="chip-date" style="top:${CHIP}px">${ph.months[0] ? esc(ph.months[0].label) : ""}</div>
  </div>`
  const scroller = main.querySelector("#scroller")
  const rail = main.querySelector("#rail")
  // A moving grid shows its rail — the year badges, the month chip — for a second past the last scroll;
  // a scroll the code made (rail seek, restored position) is not the user's: no flash.
  let shown = 0
  scroller.addEventListener("scroll", () => {
    if (scroller.scrollTop !== lastScroll) {
      rail.classList.add("scrolling")
      clearTimeout(shown)
      shown = setTimeout(() => rail.classList.remove("scrolling"), 1000)
    }
    onPhotoScroll(scroller)
  }, { passive: true })
  const onRail = (e) => {
    const row = e.target.closest?.(".rail-y")
    if (row && !(e.clientY > 0)) {
      seekYear([...rail.querySelectorAll(".rail-y")].indexOf(row), 0.5)
      return
    }
    railSeek(e)
  }
  // .live: the rail held — a finger from its touch, a mouse from its press; a mouse merely passing lights nothing.
  rail.addEventListener("pointerdown", (e) => { rail.setPointerCapture?.(e.pointerId); rail.classList.add("live"); railSeek(e) })
  rail.addEventListener("mousedown", onRail)
  rail.addEventListener("click", onRail)
  rail.addEventListener("pointermove", (e) => { hoverRail(e); if (e.buttons) railSeek(e) })
  rail.addEventListener("pointerenter", (e) => { if (e.pointerType !== "mouse") rail.classList.add("live"); hoverRail(e) })
  // Let go: the chip back on the position; at the grid's top the header, as always. A finger's badges linger 700 ms.
  const rest = () => {
    rail.classList.remove("live")
    const chip = main.querySelector(".chip-date")
    if (chip) delete chip.dataset.hover
    if (scroller.scrollTop < 8) document.querySelector(".root")?.classList.remove("away")
    onPhotoScroll(scroller)
  }
  rail.addEventListener("pointerup", (e) => { if (e.pointerType === "mouse") rest() })
  rail.addEventListener("pointerleave", (e) => { if (e.pointerType === "mouse") rest(); else setTimeout(rest, 700) })
  // Size every month before restoring: empty virtual sections cannot hold scrollTop.
  if (previous) {
    const cols = photoCols()
    const tile = (scroller.clientWidth - 2 * (cols - 1)) / cols
    let y = parseFloat(getComputedStyle(scroller).paddingTop)
    for (const section of scroller.children) {
      const month = ph.monthByLabel.get(section.dataset.label)
      const height = mosaicHeight(month.items.length, tile, cols)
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
  const { years } = gallery()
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
  const { years } = gallery()
  const i = years.indexOf(year)
  if (i < 0) return CHIP
  const r = railRows()[i]?.getBoundingClientRect()
  if (!r) return CHIP
  return r.top + ((12 - m + within) / 12) * r.height
}

function seekYear(i, frac) {
  const { years } = gallery()
  const year = years[i]
  const el = document.getElementById("scroller")
  if (!year || !el) return
  const sections = [...el.querySelectorAll(`[data-label$=" ${year}"]`)]
  if (!sections.length) return
  const start = sections[0].offsetTop
  const end = sections.at(-1).offsetTop + sections.at(-1).offsetHeight
  railTo(el, start + frac * (end - start) - 80)
}

function railSeek(event) {
  event.preventDefault?.()
  const el = document.getElementById("scroller")
  const { years, by } = gallery()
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
  railTo(el, section.offsetTop + (exact ? within * section.offsetHeight : 0) - 80)
}

// The rail moves the grid and takes the chrome with it — a seek is a scroll down, whichever way it goes. lastScroll
// follows at once, so the scroll events this raises — one or many, now or a frame late — find nothing moved.
function railTo(el, top) {
  el.scrollTop = Math.max(0, top)
  lastScroll = el.scrollTop
  if (state.pq == null) document.querySelector(".root")?.classList.add("away")
  const rail = document.getElementById("rail")
  if (rail) { rail.classList.add("scrolling"); clearTimeout(rail._shown); rail._shown = setTimeout(() => rail.classList.remove("scrolling"), 1000) } // the jump lights the rail like a scroll would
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
  if (state.pq != null || (y < 8 && y !== lastScroll) || y < lastScroll - 4) root?.classList.remove("away")
  else if (y > lastScroll + 4) root?.classList.add("away")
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
      const rows = railRows(), years = gallery().years
      for (let i = 0; i < rows.length; i++) rows[i].classList.toggle("on", years[i] === year)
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
  const queued = []
  for (const img of [...pendingThumbs]) {
    if (!img.isConnected) { pendingThumbs.delete(img); continue }
    const r = img.getBoundingClientRect()
    // A tile dropped while the store asked for air stays pending: the 500 ms sweep retries it.
    if (r.bottom > -600 && r.top < innerHeight + 600 && enqueueThumb(img, img._p)) { pendingThumbs.delete(img); queued.push(img._p) }
  }
  // One POST /sign for the screenful (the cap cache serves every read after), not one GET /sign per tile.
  if (queued.length > 1) Promise.all(queued.filter((p) => p.o).map((p) => drive.url("GET", `/t/${p.o}`).catch(() => {}))).then(pumpThumbs)
  else pumpThumbs()
}
function enqueueThumb(el, p) {
  if (!p || p.url || p._q) return true
  if (p._until > Date.now() || drive._pauseUntil > Date.now()) return false
  p._q = true
  thumbQ.push([el, p])
  return true
}
// Twelve reads in flight — a thumb is 24 KB. A tile whose thumb no device has made reads its whole original (2–3 MB):
// four of those at once on a phone, so the first land in seconds rather than all of them together half a minute later.
const MAKE_PAR = drive.nativeKind() || /iPhone|iPad|Android/.test(navigator.userAgent) ? 4 : 12
let makeActive = 0
function pumpThumbs() {
  for (let i = 0; thumbActive < 12 && i < thumbQ.length;) {
    const making = !thumbKnown(thumbQ[i][1].o)
    if (making && makeActive >= MAKE_PAR) { i++; continue } // a whole original waits its turn; a thumb behind it does not
    const [el, p] = thumbQ.splice(i, 1)[0]
    thumbActive++
    if (making) makeActive++
    loadThumb(el, p).catch((e) => {
      p._q = false
      if (e?.status === 429 || e?.status === 500 || e?.status === 503) {
        p._until = Date.now() + 30_000
        if (el.isConnected && !el.getAttribute("src")) pendingThumbs.add(el) // the sweep picks it up once the store breathes again
      }
    }).finally(() => { thumbActive--; if (making) makeActive--; pumpThumbs() })
  }
}
setInterval(() => (pendingThumbs.size) && sweep(), 500)

// Idle backfill: one /ls of t/ names the missing thumbs; regenerate them one at a
// time (each PUT is permanent for every device — the 404 storm shrinks to zero).
// After the warm pass, never beside it: one worker on the line. `now` is the user's own act.
let backfillBusy = false
const mint = { total: 0, done: 0 } // the pass under way: what the pill counts
const MINT_PAR = drive.nativeKind() || /iPhone|iPad|Android/.test(navigator.userAgent) ? 1 : 2 // a phone decodes one original at a time; a desktop two
async function backfillThumbs(now = false) {
  if (backfillBusy || thumbActive || thumbQ.length || !drive.mk || document.hidden || document.querySelector(".lightbox")) return
  if (drive.paused() || (!now && !thumbsWarm())) return
  backfillBusy = true
  catchup.make.at ||= performance.now()
  catchup.make.end = 0
  try {
    const have = await listThumbs()
    if (thumbActive || thumbQ.length || !drive.mk || document.hidden || document.querySelector(".lightbox")) return
    const missing = photos().items.filter((p) => !have.has(p.o) && !p._noThumb)
    mint.total = missing.length
    mint.done = 0
    paintWorkBadge()
    // Photos MINT_PAR at a time (an original read, one decode, one PUT each), videos one at a time (a decoder each);
    // the grid's own reads and the viewer take precedence — the loop holds while they run, never gives up.
    let minted = 0, stop = false
    const cache = await thumbCache()
    // Tiles on screen the next sweep will queue hold it too — not the rendered rows beyond the window, which stay pending until scrolled to.
    const near = () => [...pendingThumbs].some((img) => { const r = img.getBoundingClientRect(); return r.bottom > -600 && r.top < innerHeight + 600 })
    const hold = async () => { while ((thumbActive || thumbQ.length || near() || document.querySelector(".lightbox") || document.hidden) && drive.mk) await new Promise((r) => setTimeout(r, 500)) }
    const one = async (p) => {
      await hold()
      if (stop || !drive.mk) return
      // A file this device cannot thumbnail — an undecodable original, a store that refuses the PUT — is named in
      // Settings with the reason, and left alone until the page reloads; a store that is down stops the pass instead.
      try {
        const bytes = p.video ? await genVideoThumb(p) : await genThumb(p)
        if (!bytes) { p._noThumb = "the browser cannot decode it"; catchup.make.failed++; return }
        have.add(p.o)
        cache?.put(`/t/${p.o}`, bytes).catch(() => {})
        minted++
        catchup.make.made++
      } catch (e) {
        if (e?.status === 429 || e?.status === 500 || e?.status === 503) stop = true
        else { p._noThumb = e?.message || String(e); catchup.make.failed++ }
      } finally { mint.done++; paintWorkBadge() }
    }
    const stills = missing.filter((p) => !p.video), clips = missing.filter((p) => p.video)
    let i = 0
    await Promise.all(Array.from({ length: Math.min(MINT_PAR, stills.length) }, async () => { while (i < stills.length && !stop) await one(stills[i++]) }))
    for (const p of clips) { if (stop) break; await one(p) }
    if (minted && !document.querySelector(".lightbox")) kickSeek()
    await warmThumbs(photos().items)
    await flushMeta()
  } catch {} finally { backfillBusy = false; catchup.make.end = performance.now(); paintWorkBadge(); cached = null; repaintSettings() }
}
// Minting no longer waits for the gallery: a drive is a drive whatever screen is on, and the
// backlog is what makes every other device instant. Still off while the tab is hidden, while the
// grid is loading tiles, and while the viewer holds the bandwidth.
document.addEventListener("visibilitychange", () => { if (!document.hidden) backfillThumbs() })
addEventListener("online", () => backfillThumbs())
setInterval(() => { if (!document.hidden) backfillThumbs() }, 60_000)

// --- photos search: bar covers the header; every keystroke runs the search ---

let photoSeek = { q: "", ids: [] }
let pqTimer = null
let seek = null // the seek layer below, once loaded; everything guards with seek?. — declared here: register() paints before that block runs
let installedNow = () => {} // Settings › Search model: set once seek is in
let cached = null // Settings › Photos: { here, store, bytes, toMake, makeBytes, failed } as of the last count; null asks for one
// The Photos section of Settings follows the work while it is on screen: a count landed, a pass ended — and every 2 s
// while thumbs are fetched or made. The screen repaints whole (settings.js keeps its scroll).
const repaintSettings = () => { if (state.app === "settings" && state.path === "/") { painted.app = ""; render() } }
// Memories, the shells' "N years ago": off, or on with the hour of the day's notification — one row of choices. A
// shell only (the row needs the bridge); off while background is off, because the plan needs the key. Asked on each
// paint, the row follows.
let memories = null
const MEMORY_HOURS = [9, 12, 18, 21]
function memoriesRowsOf() {
  if (!drive.hasFiles()) return []
  drive.nativeCall("memoriesGet").then((r) => { if (JSON.stringify(r) !== JSON.stringify(memories)) { memories = r; repaintSettings() } }).catch(() => {})
  if (!memories) return [{ name: "Memories", meta: "Looking…" }]
  if (!memories.background) return [{ name: "Memories", meta: "Off · needs Background backup" }]
  return [{
    name: "Memories", meta: memories.on ? `A photo from this day, on the home screen · notified at ${memories.hour}:00` : "Off",
    choices: [{ label: "Off", act: "memories-off", on: !memories.on }, ...MEMORY_HOURS.map((h) => ({ label: `${h}:00`, act: `memories-${h}`, on: memories.on && memories.hour === h }))],
  }]
}
setInterval(() => { if (backfillBusy || thumbsFetching()) repaintSettings() }, 2000)
let counting = false
// Metadata predicates: "2013", "june 2013", "2013-06", "sep 26" (that day in every year), "sep 26 2021" (a memory),
// "redmi", "video", "italy", "monterosso al mare", "IMG_2193", "favourites", "partner", "anna", a word of a caption —
// pure local filter on index fields (t, cam, lens, place, by, name, kind, and a Takeout's fav, from, people, desc,
// title), instant, works without the model.
// Unrecognized tokens hand the query to the vector search untouched.
// A filename token has to start the name or be one of its segments: "vacation.jpg" is no hit
// for "cat" — that one is the model's job.
const nameHit = (name, tok) => name.startsWith(tok) || name.split(/[^a-z0-9]+/).includes(tok)
const KIND = { photo: "image", photos: "image", image: "image", images: "image", video: "video", videos: "video", clip: "video", clips: "video" }
const placeOf = (p) => [p.city, p.state, p.country].filter(Boolean).join(" ").toLowerCase()
// Where Google Photos says a picture came from (a Takeout's `from`), as the Origin chips name it.
const FROM = { partner: "Partner", phone: "Phone", web: "Web", picasa: "Picasa", drive: "Drive", creation: "Creations" }
// A caption or a name is words: a token is a hit on a word it starts, typed as far as it goes.
const wordHit = (text, tok) => text.toLowerCase().split(/[^\p{L}\p{N}]+/u).some((w) => w.startsWith(tok))
function metaHits(query) {
  const ph = gallery()
  let year = null, month = null, day = null, kind = null
  const toks = []
  const nums = [] // 1…31: a day when a month is named, else a word like any other
  for (const tok of query.toLowerCase().split(/\s+/).filter(Boolean)) {
    const ym = tok.match(/^((?:19|20)\d{2})(?:-(\d{1,2}))?$/)
    if (ym) { year = ym[1]; if (ym[2] >= 1 && ym[2] <= 12) month = Number(ym[2]); continue }
    const mi = tok.length >= 3 ? MONTHS.findIndex((m) => m.toLowerCase().startsWith(tok)) : -1
    if (mi >= 0) { month = mi + 1; continue }
    if (KIND[tok]) { kind = KIND[tok]; continue }
    if (/^([1-9]|[12]\d|3[01])$/.test(tok)) { nums.push(tok); continue }
    toks.push(tok)
  }
  if (month != null && nums.length === 1) day = Number(nums[0])
  else toks.push(...nums)
  if (year == null && month == null && kind == null && !toks.length) return null
  const matches = (p, tok) => (p.cam || "").toLowerCase().includes(tok) || (p.lens || "").toLowerCase().includes(tok) || placeOf(p).includes(tok) || (p.by ? deviceName(p.by).toLowerCase().includes(tok) : false) || nameHit(p.name.toLowerCase(), tok)
    || (p.fav === true && /^favou?rites?$/.test(tok)) || FROM[p.from]?.toLowerCase() === tok || (p.people || []).some((n) => wordHit(n, tok)) || (p.desc ? wordHit(p.desc, tok) : false) || (p.title ? nameHit(p.title.toLowerCase(), tok) : false)
  // Every leftover token must name a camera, a place, a file, a person, an origin or a caption word here, else it's a semantic query ("cat").
  for (const tok of toks) {
    if (!ph.months.some((mo) => mo.items.some((p) => matches(p, tok)))) return null
  }
  // A day asked for ("sep 26", "sep 26 2021": a memory's link) is the photo's own date, as the shells date it (t, else
  // mtime) — not its month in the gallery, which falls back on the folder's year and the file's name.
  const at = (p) => new Date(p.t || p.mtime || 0)
  const ids = []
  for (const mo of ph.months) {
    if (day == null && year != null && mo.year !== year) continue
    if (day == null && month != null && mo.m !== month) continue
    for (const p of mo.items) {
      if (kind === "video" ? !p.video : kind === "image" ? p.video : false) continue
      if (day != null && (at(p).getDate() !== day || at(p).getMonth() + 1 !== month || (year != null && String(at(p).getFullYear()) !== year))) continue
      if (!toks.every((tok) => matches(p, tok))) continue
      ids.push(p.id)
    }
  }
  return ids
}
// What the library holds, as chips: kind, favourites, origins, people, cameras, places, years — a tap types the filter.
// Counts come from the index alone; nothing is fetched.
function facetsHTML() {
  const ph = gallery()
  const all = ph.months.flatMap((mo) => mo.items)
  const top = (key, n = 8) => { const c = {}; for (const p of all) for (const v of [key(p)].flat()) if (v) c[v] = (c[v] || 0) + 1; return Object.entries(c).sort((a, b) => b[1] - a[1]).slice(0, n) }
  const chips = (title, rows, q = (v) => v) => rows.length ? `<div class="facet"><div class="meta">${title}</div><div class="chips">${rows.map(([v, n]) => `<button class="chip" data-act="pq-set" data-q="${esc(q(v))}">${esc(v)} <span>${n}</span></button>`).join("")}</div></div>` : ""
  const videos = all.filter((p) => p.video).length
  const favs = all.filter((p) => p.fav === true).length
  return `<div class="facets">
    ${chips("Type", [["Photos", all.length - videos], ["Videos", videos]].filter(([, n]) => n))}
    ${chips("", favs ? [["Favourites", favs]] : [])}
    ${chips("Origin", top((p) => FROM[p.from]))}
    ${chips("People", top((p) => p.people))}
    ${chips("Camera", top((p) => p.cam))}
    ${chips("Device", top((p) => p.by && deviceName(p.by)))}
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
    photoSeek = { q, ids: meta, lib: gallery() }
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
      photoSeek = { q, ids: ids.filter((id) => gallery().ids.has(id)) }
      paintSeekPane()
    } catch (e) {
      if (state.app !== "photos" || (state.pq || "").trim() !== q) return
      photoSeek = { q, ids: [], err: e?.message || "search failed" }
      paintSeekPane()
    }
  }, 100)
}
function paintSeekPane() {
  paintWorkBadge() // `extra` runs on every render: the pill follows palette / photo search open and close
  const root = document.querySelector(".photos")
  const open = state.app === "photos" && state.pq != null
  const q = open ? state.pq.trim() : ""
  let pane = document.getElementById("seekpane")
  if (!root || !open) { pane?.remove(); return }
  const n = document.querySelector(".hdr .bar .n")
  if (n) n.textContent = q && photoSeek.q === q && !photoSeek.err ? String(photoSeek.ids.length) : "" // the count rides the field, beside ✕
  if (!pane) {
    pane = document.createElement("div")
    pane.id = "seekpane"
    pane.className = "view searchpane"
    pane.addEventListener("scroll", () => { fillSeekWindow(); sweepSoon() }, { passive: true })
    root.appendChild(pane)
  }
  if (!q) { // the field is open and empty: what there is to filter on
    if (pane.dataset.key !== "facets") { pane.dataset.key = "facets"; pane.innerHTML = facetsHTML() }
    return
  }
  // Metadata hits are the gallery's as it was: a gallery the sync has since filled (a memory's link opens before the
  // drive is in) takes them again. A metadata query paints itself as it is scheduled: this pass has nothing to add.
  const stale = photoSeek.q === q && photoSeek.lib && photoSeek.lib !== gallery()
  if (stale || (photoSeek.q !== q && asked !== q)) { schedulePhotoSeek(); if (photoSeek.q === q) return }
  const fresh = photoSeek.q === q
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
  // Hits in pages, tiles only around the window (fillWindow): a date or a camera names thousands.
  pane.innerHTML = photoSeek.ids.length
    ? Array.from({ length: Math.ceil(photoSeek.ids.length / PAGE) }, (_, i) => `<div data-i="${i}" data-n="${Math.min(PAGE, photoSeek.ids.length - i * PAGE)}"><div class="mosaic p"></div></div>`).join("")
    : `<div class="seek-note">${esc(empty)}<div>${esc(seek?.state || "")}</div></div>`
  fillSeekWindow()
  sweepSoon()
}
const PAGE = 60
function fillSeekWindow() {
  const pane = document.getElementById("seekpane")
  if (!pane?.firstElementChild?.dataset.n) return
  fillWindow(pane, (section) => { const i = Number(section.dataset.i); return photoSeek.ids.slice(i * PAGE, (i + 1) * PAGE).map(findPhoto) })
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
  mint: backfillThumbs, // media.js runs it once the warm pass is through
  paint: paintPhotos,
  extra() { if (state.app !== "photos") document.querySelector(".root")?.classList.remove("away"); paintSeekPane() }, // the header this app hid comes back with any other screen
  find: findPhoto,
  glyph: (r) => (GALLERY.test(r.path) ? ICON : ""),
  claims: (path) => GALLERY.test(path),
  landing: (name, when) => (IMAGE.test(name) ? `${galleryAt()}/${new Date(when).getFullYear()}/${name}` : ""),
  pickAll: () => (state.pq != null && photoSeek.q ? photoSeek.ids.map(findPhoto).filter(Boolean).map(keyOf) : gallery().keys), // All: a search's hits while one is open, else the gallery
  place() { // the count — and, on a gallery other than the drive's own, the folder it is: "Photos-Pro · 1,240 photos"
    const n = gallery().total, at = folder()
    const count = n ? `${n} photo${n === 1 ? "" : "s"}` : ""
    return at === photosFolder() ? count : [at.slice(1), count].filter(Boolean).join(" · ")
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
    // The index's acts come from Settings as well as the gallery; everything else is the gallery's own.
    // Memories: the shells' "N years ago" (ios/Drive/Memories.swift, android Memories.kt). `memories-off`, or
    // `memories-<hour>`: on, notified at that hour. On plans now; off takes the plan, the widget and the notifications back.
    if (act.startsWith("memories-")) {
      const hour = Number(act.slice(9))
      memories = { ...memories, on: act !== "memories-off", hour: hour || memories.hour }
      drive.nativeCall("memoriesSet", memories).then((r) => { memories = r; repaintSettings() }).catch(() => {})
      painted.app = ""; render()
      return true
    }
    if (act === "seek-on") { seekOn(); painted.app = ""; render(); return true }
    if (act === "seek-index-now") { indexNow(); return true }
    if (act === "seek-pause") { seek.pause(true); painted.app = ""; render(); return true }
    if (act === "seek-resume") { seek.pause(false); kickSeek(); painted.app = ""; render(); return true }
    // The user's own act relists t/ first: another device may have minted since this page opened.
    if (act === "thumbs-mint") { cached = null; repaintSettings(); listThumbs(true).then(() => backfillThumbs(true)); return true }
    if (act === "thumbs-warm") { listThumbs(true).then(() => { const pass = warmThumbs(photos().items); repaintSettings(); return pass }).then(() => backfillThumbs()).finally(() => { cached = null; repaintSettings() }); return true }
    if (act === "seek-warm") { seek.warmText().then(() => seek.installed()).then((i) => { installedNow(i) }); return true } // the text tower onto the disk and into RAM; the row follows seek.onchange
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
    if (act === "up") { dispatch({ type: "go", app: "files", path: folder() }); return true } // Back: the folder behind the gallery; its own Back is the root
    if (act === "photo-search-clear") {
      const q = document.querySelector(".pq")
      if (q) { q.value = ""; q.focus() }
      state.pq = ""
      schedulePhotoSeek()
      paintSeekPane()
      return true
    }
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
      // Between two indexed moments of a long film the picture on screen can still be embedded — on a
      // building session (a phone never runs the tower), only while the panel is open, at most every 5 seconds.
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
          if (lookOff || !grab || !index.builds()) return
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
  let fetching = false // the model on its way down: when that ends, the disk is asked again
  seek.onchange = () => {
    const busy = /downloading|compiling|warming/.test(seek.state)
    if (fetching && !busy) installedNow(null)
    fetching = busy
    if (state.app === "settings") { painted.app = ""; render() } // the Photos rows follow the index and the download
    if (!state.palette && state.pq != null) paintSeekPane()
    paintWorkBadge()
  }
  app.kick = kickSeek
  app.landed = (rec) => { if (rec.tk) kickSeek() } // a thumb just went up with its original: the index may take it
  app.warm = () => { if (seek.enabled() && !seek.lean()) seek.warmText?.() } // the text tower; a lean device (phone, shell) keeps its RAM until the search bar opens
  // Settings › Photos: the library in numbers, one per row. The store's thumbs from the Set the grid already keeps
  // (listThumbs, fed by every mint and fetch here) — never a fresh listing of t/ for a row: 18k lines, 1.5 MB, on the
  // link the work below saturates. The device's thumbs from one walk of the sealed store, sized from the same keys.
  // Counted once per paint of Settings, again after a pass or on the user's own act; the mint's own row follows `mint`.
  const countCached = async () => {
    if (counting) return
    counting = true
    try {
      const [cache, have] = await Promise.all([thumbCache(), listThumbs()])
      const keys = cache ? await cache.keys() : []
      const held = new Set(keys.map((k) => k.slice(3)))
      const seen = new Set() // an album's copy names the same object: one thumb, counted once
      let store = 0, here = 0
      const toMake = [], failed = []
      for (const p of photos().items) {
        if (seen.has(p.o)) continue
        seen.add(p.o)
        if (have.has(p.o)) { store++; if (held.has(p.o)) here++ }
        else if (p._noThumb) failed.push(`${p.name} (${p._noThumb})`)
        else toMake.push(p)
      }
      cached = { here, store, bytes: cache ? await cache.size(keys) : 0, toMake: toMake.length, makeBytes: toMake.reduce((n, p) => n + (p.size || 0), 0), failed, fetched: catchup.fetch.n }
    } catch { cached = { here: 0, store: 0, bytes: 0, toMake: 0, makeBytes: 0, failed: [], fetched: catchup.fetch.n } }
    finally { counting = false }
    repaintSettings()
  }
  let installed = null
  installedNow = (i) => { installed = i; repaintSettings() }
  // Settings › Photos: the library, then each layer this device builds over it — blurs, thumbnails, the index, the
  // model — as what is left to do and what it holds here. One act per row, the next step of that layer.
  app.settings = () => {
    const items = photos().items
    if (!items.length) return null
    let stills = 0, clips = 0, live = 0, ph = 0
    for (const p of items) { if (p.video) clips++; else stills++; if (p.live) live++; if (p.ph) ph++ }
    const library = { name: "Library", meta: `${stills} photos${live ? ` · ${live} Live` : ""} · ${clips} videos` }
    const blurs = { name: "Blurs", meta: ph < items.length ? `${items.length - ph} left` : "All made" }
    // The thumbnails: on the store, on this device (the fast gallery — counted at the last count, plus what landed since),
    // still to make here from the originals — and how many this device tried and could not.
    const here = cached ? Math.min(cached.store, cached.here + catchup.fetch.n - cached.fetched) : 0
    const failed = cached?.failed.length ? ` · ${cached.failed.length} failed` : ""
    const held = cached ? `${here} here, ${pretty(cached.bytes)}` : ""
    const thumbs = !cached ? { name: "Thumbnails", meta: "Counting…" }
      : backfillBusy && mint.total ? { name: "Thumbnails", meta: `Making ${mint.done} of ${mint.total}${catchup.make.failed ? ` · ${catchup.make.failed} failed` : ""}` }
      : thumbsFetching() ? { name: "Thumbnails", meta: `Fetching ${cached.store - here} · ${held}` }
      : here < cached.store ? { name: "Thumbnails", meta: `${cached.store - here} to fetch${cached.toMake ? `, ${cached.toMake} to make` : ""} · ${held}`, act: "thumbs-warm", label: "Fetch now" }
      : cached.toMake ? { name: "Thumbnails", meta: `${cached.toMake} to make, ${pretty(cached.makeBytes)} to read${failed}`, act: "thumbs-mint", label: "Make now" }
      : { name: "Thumbnails", meta: `All here · ${here}, ${pretty(cached.bytes)}${failed}` }
    const n = seekPending()
    const indexes = !seek.enabled() ? { name: "Indexes", meta: "Off · dates and places still search", act: "seek-on", label: "Enable" }
      : seek.paused() ? { name: "Indexes", meta: `${n} left · paused`, act: "seek-resume", label: "Resume" }
      : drive.nativeKind() === "ios" && n ? { name: "Indexes", meta: `${n} left · on the charger`, act: "seek-index-now", label: "Index now" }
      : n && seek.builds() ? { name: "Indexes", meta: `${n} left · ${/^indexing|^reading text/.test(seek.state) ? "indexing" : "after thumbnails"}`, act: "seek-pause", label: "Pause" }
      : { name: "Indexes", meta: n ? `${n} left · needs an indexing device` : `All indexed · ${stills}` }
    // Cold: on the disk, not in RAM (the first query pays the load). Warm: loaded, a query answers at once. Active: at work.
    const busy = /downloading|compiling|warming/.test(seek.state)
    const parts = installed ? [installed.text && "text", installed.vocab && "vocabulary", installed.vision && "vision"].filter(Boolean).join(", ") : ""
    const model = !seek.enabled() ? null
      : !installed ? { name: "Model", meta: "Looking…" }
      : busy ? { name: "Model", meta: `Active · ${seek.state}` }
      : !(installed.text && installed.vocab) ? { name: "Model", meta: "Not downloaded · ~280 MB", act: "seek-warm", label: "Download" }
      : seek.warm() ? { name: "Model", meta: `Warm · ${parts}` }
      : { name: "Model", meta: `Cold · ${parts}`, act: "seek-warm", label: "Warm up" }
    if (seek.enabled() && !installed) seek.installed().then(installedNow)
    if (!cached) countCached()
    return { title: "Photos", rows: [library, blurs, thumbs, indexes, model, ...memoriesRowsOf()].filter(Boolean) }
  }
  app.flags = () => ({ seek: seek.enabled() }) // publishDisk: the shells' background tasks honour the opt-in
  if (state.pq && deckScene) seekOn() // a deck's ?q= scene (below): the search runs once seek is in; a memory's link is dates only
  setInterval(kickSeek, 300_000) // pick up freshly minted thumbs; no-op while busy or hidden
  return seek
}).catch(() => null)
app.pending = () => thumbActive > 0 || thumbQ.length > 0 // tiles the grid is reading: the warm pass and the index wait
setInterval(() => { if (state.app === "settings" && cached && (backfillBusy || cached.here < cached.store)) repaintSettings() }, 10_000) // the row follows the work
// A deck scene (?code=…&scene=photos&q=…, app.js paintScene) and a memory's link (/photos?q=sep+26): the search opens
// on the query with the drive — at boot, or when the shell routes a memory into the page already open (`drive-open`,
// app.js driveOpen). A memory's `q` leaves the URL, so a reload is the gallery again.
const deckScene = (() => { const p = new URLSearchParams(location.search); return p.has("code") && p.get("scene") === "photos" })()
function openQuery() {
  const params = new URLSearchParams(location.search)
  const q = params.get("q")
  if (q == null || !(deckScene || state.app === "photos" && state.path === "/")) return null
  if (!deckScene) { params.delete("q"); history.replaceState(null, "", location.pathname + (params.size ? `?${params}` : "") + location.hash) }
  return q
}
state.pq = openQuery() ?? state.pq
addEventListener("drive-open", () => { const q = openQuery(); if (q != null) dispatch({ type: "pq", value: q }) })
register("photos", app)
// The iOS shell indexes natively (ios/Drive/Index.swift): the iPhone on the charger; the palette can start it now.
// Progress is polled from the shell; the chunks it writes fold in through the usual sync kicks.
function seekPending() {
  let n = 0
  for (const p of photos().items) if (p.image && !seek.has(p.id)) n++
  return n
}
async function indexNow() {
  if (!(await drive.nativeCall("indexNow").catch(() => null))?.started) return
  const tick = async () => {
    const st = await drive.nativeCall("indexState").catch(() => null)
    if (!st) return
    if (st.running) { dispatch({ type: "busy", text: st.pending ? `indexing · ${st.pending} left` : st.ocrPending ? `reading text · ${st.ocrPending} left` : "indexing" }); setTimeout(tick, 2000) }
    else { dispatch({ type: "busy", text: "" }); if (st.note) alert(st.note); kickSeek() }
  }
  tick()
}

// Bottom pill while this device works on the library — thumbnails to make, then the index: model download,
// indexing x/y, reading text, filmstrips — whatever screen is up: a GPU at 100 % with no word on why is worse than
// a pill. Same look as the app's `.busy`. A click sends it away until the work changes kind: news is worth an
// interruption, a number counting down is not. A bare count ("512 indexed") shows while a search surface is open.
let badgeOff = ""
function working() {
  if (backfillBusy && mint.total) return `making thumbnails ${mint.done}/${mint.total}`
  const s = seek?.state || ""
  if (/downloading|loading|compiling|warming|indexing|reading/.test(s)) return s
  return (state.palette || state.pq != null) && /waiting|pending/.test(s) ? s : ""
}
function paintWorkBadge() {
  const text = working(), kind = text.replace(/[\d/%]+$/, "").trim()
  let b = document.getElementById("workbadge")
  if (!text || kind === badgeOff) { b?.remove(); return }
  if (!b) {
    b = document.createElement("div")
    b.id = "workbadge"
    b.className = "busy"
    b.title = "Dismiss"
    b.addEventListener("click", () => { badgeOff = b.dataset.kind; b.remove() })
    document.body.appendChild(b)
  }
  b.dataset.kind = kind
  if (b.dataset.state !== text) {
    b.dataset.state = text
    const m = text.match(/^(.*) (\d+%)$/) // the number gets a reserved three-digit slot: no shuffle at each ten
    b.innerHTML = m ? `${esc(m[1])} <span class="pct">${m[2]}</span>` : esc(text)
    const pct = m?.[2] ?? text.match(/(\d+)\/(\d+)/)?.slice(1).reduce((a, t) => `${Math.round((a / t) * 100)}%`) ?? "0%"
    b.style.setProperty("--p", pct)
  }
}
// Indexing reads every thumb of the library: it waits until the warm pass has them all on the device, and yields
// while the grid is fetching tiles — the picture on screen before the vector behind it. Asked again once the pass ends.
let kickLater = 0
async function kickSeek() {
  if (!drive.mk) return // sync self-gates: it adopts account-wide opt-in from existing chunks
  if (thumbActive || thumbQ.length) { clearTimeout(kickLater); kickLater = setTimeout(kickSeek, 5000); return }
  // Thumbs still cold (the pass), or still to mint (a photo with no /t/ yet is not cold, it is missing): the index later.
  const have = await listThumbs().catch(() => null)
  const unminted = have ? photos().items.some((p) => !have.has(p.o) && !p._noThumb) : false // one whose decode failed is done with
  if (!thumbsWarm() || await warmThumbs(photos().items) || unminted) { clearTimeout(kickLater); kickLater = setTimeout(kickSeek, 30_000); return }
  const items = photos().months.flatMap((mo) => mo.items) // newest first, one object per tile: a Live Photo's clip rides with its still, and needs no strip of its own
  // Photos first, then the moments of the films: a strip is minted from decoded keyframes, the
  // dearest read of the library, and nothing waits on it.
  // The index reads thumbs through here: while a mint is under way it waits — the missing pictures before the vectors.
  const read = async (id) => { while (backfillBusy && drive.mk) await new Promise((r) => setTimeout(r, 1000)); return thumbOnlyBytes(findPhoto(id)) }
  seek.sync(items.filter((p) => p.image || p.video), read)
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

