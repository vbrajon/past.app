// Photos: gallery, rail, virtual grid, photo search (meta + seek). An app of the page: registers into app.js's
// registry, takes core's state and services from its exports and its thumbs from media.js (needed: the gallery is
// thumbs). Delete this file's <script> in index.html and the page boots without a Photos app.
import { drive } from "../../drive.js"
import { IMAGE, VIDEO, catchup, diag, dispatch, esc, framed, mediaBusy, owned, painted, picked, register, render, searchBar, showcase, state, tint, wide } from "../../app.js"
import { flushMeta, genThumb, genVideoThumb, listThumbs, loadThumb, phUrl, stageHead, stagePlace, thumbCache, thumbKnown, thumbOnlyBytes, thumbsWarm, videoCells, warmThumbs } from "../media/media.js"
import { countryName } from "../media/places.js"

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
    // The country as the gallery names it: ours for a code (media/places.js), else the name an import wrote (the demo's).
    const p = { id, o: e.o, path, size: e.size, k: e.k, mtime: e.mtime, t: e.t, cam: e.cam, lens: e.lens, city: e.city, state: e.state, country: e.cc ? countryName(e.cc) : e.country, dur: e.dur, ph: e.ph, desc: e.desc, fav: e.fav, from: e.from, people: e.people, title: e.title, shot: e.shot, name, image, video }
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
  const value = monthsOf(lib.items.filter((p) => p.path.startsWith(prefix)))
  value.lib = lib
  value.folder = at
  value.ids = new Set() // a seek hit on a Live Photo's clip counts for its still, as findPhoto resolves it
  for (const mo of value.months) for (const p of mo.items) { value.ids.add(p.id); if (p.live) value.ids.add(p.live.id) }
  value.keys = value.months.flatMap((mo) => mo.items.map(keyOf)) // what All takes, once per build: the header asks on every paint
  galleryCache = value
  return value
}
// Months as a grid shows them: the gallery's, a search's hits.
function monthsOf(items) {
  const value = photoMonths(items)
  value.monthByLabel = new Map(value.months.map((mo) => [mo.label, mo]))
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

// Only the rows in and around the window hold tiles — in a grid's months (the gallery's, a search's). Every
// section is sized from its count first, so the scroll height is right before a tile exists. A phone's
// WebContent cannot carry a thousand tiles (each blur placeholder is a composited layer, ~1 MB apiece), and a
// month can hold that many. A section keeps its rows until the window nears their edge, then takes the rows a
// screen past it: one rebuild per screen scrolled, not one per row. A grid another covers (`g.covered`: the gallery
// under the search) holds none: two windows of layers beside the search engine loading is more than a phone carries.
function fillWindow(g) {
  const scroller = g.el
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
    if (section.dataset.n == null) { y += section.offsetHeight; continue } // the search's chips, above its months
    const n = Number(section.dataset.n) || 0
    const rows = Math.ceil(n / cols)
    const h = mosaicHeight(n, tile, cols)
    if (section.style.height !== h + "px") section.style.height = h + "px"
    const top = y
    y += h
    const span = ([a, b]) => [Math.max(0, Math.floor((a - top) / pitch)), Math.min(rows, Math.ceil((b - top) / pitch))]
    const [n0, n1] = g.covered?.() ? [0, 0] : span(need)
    const [r0, r1] = section.dataset.on ? section.dataset.on.split("-").map(Number) : [0, 0]
    if (n1 <= n0 ? r1 <= r0 : r0 <= n0 && n1 <= r1) continue
    const [t0, t1] = n1 <= n0 ? [0, 0] : span(take)
    const items = t1 > t0 ? g.ph.monthByLabel.get(section.dataset.label)?.items : []
    if (!items) continue
    section.firstElementChild.innerHTML = items.slice(t0 * cols, t1 * cols).map(tileHTML).join("")
    section.firstElementChild.style.marginTop = t1 > t0 ? t0 * pitch + "px" : ""
    section.dataset.on = t1 > t0 ? `${t0}-${t1}` : ""
  }
}

// A grid of months beside its rail: the gallery's (#scroller) and the search's (#seekpane). `g`: { el, the scrolling
// view; rail; chip, the month pill; ph, the months it shows; last, where el was at the last scroll event — or where
// the code just put it (railTo, a restore): a scroll the code made is no scroll of the user's; covered, the gallery's
// only: the search is over it }.
const monthsHTML = (ph) => ph.months.map((mo) => `<div data-label="${esc(mo.label)}" data-n="${mo.items.length}"><div class="mosaic p"></div></div>`).join("")
// A year's band, its badge where the band holds one — the first and the last always.
const railHTML = (ph, height) => ph.years.map((yr, i) => {
  const label = ((ph.yearCounts[yr] || 0) / (ph.total || 1)) * (height - CHIP) > 15 || i === 0 || i === ph.years.length - 1
  return `<div class="rail-y${i === 0 ? " on" : ""}" style="flex:${ph.yearCounts[yr] || 1}">${label ? `<span>${yr}</span>` : ""}</div>`
}).join("")

// A moving grid shows its rail — the year badges, the month chip — for a second past the last scroll;
// a scroll the code made (rail seek, restored position) is not the user's: no flash.
function bindRail(g) {
  const { el, rail } = g
  let shown = 0
  el.addEventListener("scroll", () => {
    if (el.scrollTop !== g.last) {
      rail.classList.add("scrolling")
      clearTimeout(shown)
      shown = setTimeout(() => rail.classList.remove("scrolling"), 1000)
    }
    onGridScroll(g)
  }, { passive: true })
  // A press on a lit rail (a scroll's second, a slide, a mouse over it) seeks at once and slides. On a dark rail (a finger,
  // a mouse lights it before it presses) a tap goes through to what lies beneath, a photo most often; a slide of 6 px seeks.
  // What the press does is fixed at pointerdown: the scroll's second ending mid-gesture changes nothing.
  // .live: the rail slid or pressed lit. .hover: a mouse on it — no :hover, WebKit keeps that lit after a touch.
  let press = null
  rail.addEventListener("pointerdown", (e) => {
    rail.setPointerCapture?.(e.pointerId)
    press = { y: e.clientY, moved: false, nav: rail.matches(".hover, .scrolling, .live") }
    if (press.nav) { rail.classList.add("live"); railSeek(g, e) }
  })
  rail.addEventListener("pointermove", (e) => {
    hoverRail(g, e)
    if (!press || !e.buttons || (!press.nav && !press.moved && Math.abs(e.clientY - press.y) < 6)) return
    press.moved = true
    rail.classList.add("live")
    railSeek(g, e)
  })
  rail.addEventListener("pointercancel", () => { press = null })
  rail.addEventListener("click", (e) => {
    const row = e.target.closest?.(".rail-y")
    if (row && !(e.clientY > 0)) return seekYear(g, [...rail.children].indexOf(row), 0.5) // a click with no point: assistive tech
    if (press?.nav || press?.moved) return
    document.elementsFromPoint(e.clientX, e.clientY).find((n) => !rail.contains(n))?.dispatchEvent(new MouseEvent("click", e)) // ⌘/Ctrl ride along: a pick
  })
  rail.addEventListener("pointerenter", (e) => { if (e.pointerType === "mouse") rail.classList.add("hover"); hoverRail(g, e) })
  // Let go: the chip back on the position; at the grid's top the header, as always. A finger's badges linger 700 ms.
  const rest = () => {
    rail.classList.remove("live")
    delete g.chip.dataset.hover
    if (el.scrollTop < 8) document.querySelector(".root")?.classList.remove("away")
    onGridScroll(g)
  }
  rail.addEventListener("pointerup", (e) => { if (e.pointerType === "mouse") rest() })
  rail.addEventListener("pointerleave", (e) => { rail.classList.remove("hover"); if (e.pointerType === "mouse") rest(); else setTimeout(rest, 700) })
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
  if (!previous) document.querySelector(".root")?.classList.remove("away")
  const height = main.querySelector(".photos > .rail")?.clientHeight || innerHeight
  main.innerHTML = `<div class="photos">
    <div class="view" id="scroller">${monthsHTML(ph)}</div>
    <div class="rail">${railHTML(ph, height)}</div>
    <div class="chip-date" style="top:${CHIP}px">${ph.months[0] ? esc(ph.months[0].label) : ""}</div>
  </div>`
  const g = { el: main.querySelector("#scroller"), rail: main.querySelector(".photos > .rail"), chip: main.querySelector(".photos > .chip-date"), ph, last: 0, covered: () => !!document.getElementById("seekpane") }
  bindRail(g)
  // Size every month before restoring: empty virtual sections cannot hold scrollTop.
  if (previous) {
    const cols = photoCols()
    const tile = (g.el.clientWidth - 2 * (cols - 1)) / cols
    let y = parseFloat(getComputedStyle(g.el).paddingTop)
    for (const section of g.el.children) {
      const month = ph.monthByLabel.get(section.dataset.label)
      const height = mosaicHeight(month.items.length, tile, cols)
      section.style.height = height + "px"
      const index = anchor ? month.items.indexOf(anchor.photo) : -1
      if (index !== -1) scrollTop = y + Math.floor(index / cols) * (tile + 2) - anchor.offset
      y += height
    }
    g.el.scrollTop = scrollTop
  }
  g.last = g.el.scrollTop
  onGridScroll(g)
  performance.mark("photos:grid")
  backfillThumbs() // the warm pass runs at unlock (app.js); this only mints what t/ still lacks
}

function railPoint(g, y) {
  const { years } = g.ph
  const rows = g.rail.children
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

function railY(g, year, m, within) {
  const i = g.ph.years.indexOf(year)
  if (i < 0) return CHIP
  const r = g.rail.children[i]?.getBoundingClientRect()
  if (!r) return CHIP
  return r.top + ((12 - m + within) / 12) * r.height
}

function seekYear(g, i, frac) {
  const year = g.ph.years[i]
  if (!year) return
  const sections = [...g.el.querySelectorAll(`[data-label$=" ${year}"]`)]
  if (!sections.length) return
  const start = sections[0].offsetTop
  const end = sections.at(-1).offsetTop + sections.at(-1).offsetHeight
  railTo(g, start + frac * (end - start) - 80)
}

function railSeek(g, event) {
  event.preventDefault?.()
  const { years, by } = g.ph
  const rows = g.rail.children
  if (!rows.length) return
  if (event.clientY < rows[0].getBoundingClientRect().top) return
  const { year, m, within } = railPoint(g, event.clientY)
  const months = Object.keys(by[year] || {}).map(Number)
  const exact = months.includes(m)
  const target = exact ? m : Math.max(...months.filter((x) => x < m), -1)
  let section
  if (target > 0) section = g.el.querySelector(`[data-label="${MONTHS_SHORT[target - 1]} ${year}"]`)
  else {
    const next = years[years.indexOf(year) + 1]
    section = next ? g.el.querySelector(`[data-label$=" ${next}"]`) : null
  }
  if (!section) return
  railTo(g, section.offsetTop + (exact ? within * section.offsetHeight : 0) - 80)
}

// The rail moves the grid and takes the chrome with it — a seek is a scroll down, whichever way it goes. g.last
// follows at once, so the scroll events this raises — one or many, now or a frame late — find nothing moved.
function railTo(g, top) {
  g.el.scrollTop = Math.max(0, top)
  g.last = g.el.scrollTop
  if (state.pq == null) document.querySelector(".root")?.classList.add("away")
  const { rail } = g
  rail.classList.add("scrolling"); clearTimeout(rail._shown); rail._shown = setTimeout(() => rail.classList.remove("scrolling"), 1000) // the jump lights the rail like a scroll would
}

function hoverRail(g, event) {
  const { year, m } = railPoint(g, event.clientY)
  if (!year) return
  const top = g.rail.getBoundingClientRect().top
  const y = Math.max(CHIP, Math.min(event.clientY - top, g.rail.clientHeight))
  g.chip.dataset.hover = "1"
  g.chip.textContent = `${MONTHS_SHORT[m - 1]} ${year}`
  g.chip.style.top = y + "px"
}

function onGridScroll(g) {
  const { el } = g
  fillWindow(g)
  const root = document.querySelector(".root")
  const y = el.scrollTop
  if (state.pq != null || (y < 8 && y !== g.last) || y < g.last - 4) root?.classList.remove("away")
  else if (y > g.last + 4) root?.classList.add("away")
  g.last = y
  const marker = el.scrollTop + 80
  let label = ""
  let progress = 0
  for (const section of el.querySelectorAll("[data-label]")) {
    if (section.offsetTop <= marker) {
      label = section.dataset.label
      progress = Math.min(1, (marker - section.offsetTop) / Math.max(1, section.offsetHeight))
    }
  }
  if (label) {
    const [short, year] = label.split(" ")
    const m = MONTHS_SHORT.indexOf(short) + 1
    if (m) {
      const pill = Math.max(CHIP, railY(g, year, m, progress) - g.rail.getBoundingClientRect().top)
      if (!g.chip.dataset.hover) {
        g.chip.textContent = label
        g.chip.style.top = pill + "px"
      }
      const { years } = g.ph
      for (let i = 0; i < g.rail.children.length; i++) g.rail.children[i].classList.toggle("on", years[i] === year)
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
const PHONE = !!drive.nativeKind() || /iPhone|iPad|Android/.test(navigator.userAgent)
const MINT_PAR = PHONE ? 1 : 2 // a phone decodes one original at a time; a desktop two
async function backfillThumbs(now = false) {
  // Not beside a long run (an import, a take): a take journals its records before their objects arrive, and a thumb
  // still in the giver's home reads as one to make from an original that is not here yet either.
  if (mediaBusy || backfillBusy || thumbActive || thumbQ.length || !drive.mk || document.hidden || document.querySelector(".lightbox")) return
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
    // What each still says about itself — made by a camera, a screenshot, received; the camera; the place — from its
    // first 64 KiB (a PNG needs none): a desktop's backlog, eight heads at a time. A phone reads it only for what it
    // mints (genThumb); the public demo, whose writes the worker refuses, never. A head the store refuses waits for the next page.
    if (!PHONE && !showcase) {
      const heads = photos().items.filter((p) => !p.video && !p._noHead && state.entries[p.id] && state.entries[p.id].shot === undefined && /\.(jpe?g|hei[cf]|png)$/i.test(p.name))
      let h = 0
      await Promise.all(Array.from({ length: Math.min(8, heads.length) }, async () => {
        while (h < heads.length && !stop) {
          const p = heads[h++]
          await hold()
          if (!drive.mk) return
          try { stageHead(p.id, p.name, /\.png$/i.test(p.name) ? null : await drive.plainRange(`/o/${p.o}`, 0, Math.min(p.size, 64 << 10), { size: p.size, k: p.k })) }
          catch (e) { if (e?.status === 429 || e?.status === 500 || e?.status === 503) stop = true; else p._noHead = true }
        }
      }))
    }
    // Where each photo with a position was taken, in words (media/places.js): any device — a phone names its own
    // backups — but the public demo. The list is read once, when a position first needs naming; offline, the next pass.
    if (!showcase) {
      for (const p of photos().items) {
        if (stop || !state.entries[p.id]?.ll || state.entries[p.id].cc !== undefined) continue
        try { await stagePlace(p.id) } catch { break }
      }
    }
    if (minted && !document.querySelector(".lightbox")) kickSeek()
    await warmThumbs(photos().items)
    await flushMeta()
  } catch {} finally { backfillBusy = false; catchup.make.end = performance.now(); paintWorkBadge() }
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
let installedNow = () => {} // Settings › Photo search: set once seek is in
// The Photos section of Settings follows the work while it is on screen: the index, the model, the memories. The
// screen repaints whole (settings.js keeps its scroll).
const repaintSettings = () => { if (state.app === "settings" && state.path === "/drive") { painted.app = ""; render() } }
// Memories, the shells' "N years ago": off, or on with the hour of the day's notification — one row of choices. A
// shell only (the row needs the bridge); off while background is off, because the plan needs the key. Asked on each
// paint, the row follows.
let memories = null
const MEMORY_HOURS = [9, 12, 18, 21]
function memoriesRowsOf() {
  if (!drive.hasFiles()) return []
  drive.nativeCall("memoriesGet").then((r) => { if (JSON.stringify(r) !== JSON.stringify(memories)) { memories = r; repaintSettings() } }).catch(() => {})
  if (!memories) return [{ name: "Memories", meta: "Looking…" }]
  if (!memories.background) return [{ name: "Memories", meta: "Off · needs Backup › In the background" }]
  return [{
    name: "Memories", meta: memories.on ? `A photo from this day, on the home screen · notified at ${memories.hour}:00` : "Off",
    choices: [{ label: "Off", act: "memories-off", on: !memories.on }, ...MEMORY_HOURS.map((h) => ({ label: `${h}:00`, act: `memories-${h}`, on: memories.on && memories.hour === h }))],
  }]
}
// Metadata predicates: "2013", "june 2013", "2013-06", "sep 26" (that day in every year), "sep 26 2021" (a memory),
// "redmi", "video", "italy", "monterosso al mare", "IMG_2193", "favourites", "partner", "anna", a word of a caption —
// pure local filter on index fields (t, cam, lens, place, by, name, kind, and a Takeout's fav, from, people, desc,
// title), instant, works without the model.
// Words no photo's metadata holds are the model's: `{ ids, text }` — the photos the metadata words keep (every photo
// when there are none), and the words left over ("sunset" in "sunset 2024"), "" when there are none.
// What a picture's metadata says, as whole words: a token filters on one it equals, in a row for a token that holds
// several ("people's" in "People's Republic of China"). Never on one it starts: "east" is not EASTMAN KODAK, "cat"
// is not "vacation.jpg", "swit" is not Switzerland — those are the model's, until the word is whole.
const wordsOf = (s) => String(s).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean)
const wordHit = (text, tok) => { const ws = wordsOf(text), ts = wordsOf(tok); return ts.length > 0 && ws.some((_, i) => ts.every((t, j) => ws[i + j] === t)) }
const KIND = { photo: "image", photos: "image", image: "image", images: "image", video: "video", videos: "video", clip: "video", clips: "video" }
const placeOf = (p) => [p.city, p.state, p.country].filter(Boolean).join(" ")
// How a picture was made, as the file says (media/embed.js fileMeta), as the Source chips name it. A camera's name
// without the word (an import's, a head not read yet) says camera on its own.
const SHOT = { camera: "Camera", screenshot: "Screenshot", received: "Received" }
const shotOf = (p) => p.shot || (p.cam ? "camera" : undefined)
function metaHits(query) {
  const ph = gallery()
  let year = null, month = null, day = null, kind = null, monthAt = -1, mine = false, shot = ""
  const toks = []
  const nums = [] // [at, 1…31]: a day beside a named month ("sep 26"), else a word like any other ("iphone 12")
  for (const [at, tok] of query.toLowerCase().split(/\s+/).filter(Boolean).entries()) {
    const ym = tok.match(/^((?:19|20)\d{2})(?:-(\d{1,2}))?$/)
    if (ym) { year = ym[1]; if (ym[2] >= 1 && ym[2] <= 12) month = Number(ym[2]); continue }
    const mi = tok.length >= 3 ? MONTHS.findIndex((m) => m.toLowerCase().startsWith(tok)) : -1
    if (mi >= 0) { month = mi + 1; monthAt = at; continue }
    if (KIND[tok]) { kind = KIND[tok]; continue }
    if (tok === "mine") { mine = true; continue } // not a partner's: the Mine chip, never a file or a caption word
    if (tok === "camera" || tok === "received" || /^screenshots?$/.test(tok)) { shot = tok.replace(/s$/, ""); continue } // a Source chip, the same
    if (/^([1-9]|[12]\d|3[01])$/.test(tok)) { nums.push([at, tok]); continue }
    toks.push(tok)
  }
  const d = nums.find(([at]) => monthAt >= 0 && Math.abs(at - monthAt) === 1)
  if (d) day = Number(d[1])
  toks.push(...nums.filter((n) => n !== d).map(([, tok]) => tok))
  // A camera, a lens, a place, a file, a name from Google, a person: a whole word of theirs. Not the device that put
  // the picture here (`by`: who uploaded it, not what took it — `cam` names that), and of what Google says about its
  // origin (a Takeout's `from`) only a partner's sharing: a phone, the web, Picasa name how it reached Google.
  const matches = (p, tok) => [p.cam, p.lens, placeOf(p), p.name, p.title, ...(p.people || [])].some((t) => t && wordHit(t, tok))
    || (p.fav === true && /^favou?rites?$/.test(tok)) || (p.from === "partner" && tok === "partner")
  // A leftover token names a camera, a place, a file, a person or an origin here, else it's the model's ("cat"). A
  // caption is not asked: its words are common ones ("forest" in a Takeout's paragraph), and a filter on them would
  // leave the model's forests out — captions reach the search as literal evidence instead (seek.search `texts`).
  const text = toks.filter((tok) => !ph.months.some((mo) => mo.items.some((p) => matches(p, tok))))
  const words = toks.filter((tok) => !text.includes(tok))
  // A day asked for ("sep 26", "sep 26 2021": a memory's link) is the photo's own date, as the shells date it (t, else
  // mtime) — not its month in the gallery, which falls back on the folder's year and the file's name.
  const at = (p) => new Date(p.t || p.mtime || 0)
  const ids = []
  for (const mo of ph.months) {
    if (day == null && year != null && mo.year !== year) continue
    if (day == null && month != null && mo.m !== month) continue
    for (const p of mo.items) {
      if (kind === "video" ? !p.video : kind === "image" ? p.video : false) continue
      if (mine && p.from === "partner") continue
      if (shot && shotOf(p) !== shot) continue
      if (day != null && (at(p).getDate() !== day || at(p).getMonth() + 1 !== month || (year != null && String(at(p).getFullYear()) !== year))) continue
      if (!words.every((tok) => matches(p, tok))) continue
      ids.push(p.id)
    }
  }
  return { ids, text: text.join(" ") }
}
// What the gallery's pictures say in words (a Takeout's captions), for the search to weigh beside what it reads off them.
function* captionsOf(ph) {
  for (const mo of ph.months) for (const p of mo.items) if (p.desc) yield [p.id, p.desc]
}
// What the gallery holds, as chips, a family per line: Type, Date, Place, People, Tags, Source. A tap toggles its word
// in the field, one per step of a family: another chip of the step takes its place. Nothing moves on a tap: the lines
// and their chips are the library's — the first LINES families with a value that is a filter (not every photo), their
// TOP values — whatever the field says; a query only turns the counts, and dims a chip the other families' words leave
// without a photo. Place and Date are funnels: a country chosen offers its cities, a year its months, right after it
// on the same line (a typed city or month alone, at the line's start), and so is Source: how a picture was made, Camera
// chosen offering the cameras. A count keeps the width of the library's, so no chip nudges the next. Nothing is fetched.
// A step's `key` names a photo's values; `order`, the values' order when not the counts;
// `sub`, the funnel's next step; `typed`, the chip a word metaHits takes for it stands for ("video", "clip" light
// Videos; "march", Mar).
const byCount = (lib) => Object.keys(lib).sort((a, b) => lib[b] - lib[a])
const monthOf = (tok) => (tok.length >= 3 ? MONTHS_SHORT[MONTHS.findIndex((m) => m.toLowerCase().startsWith(tok))] : undefined)
const FACETS = [
  { title: "Type", key: (p) => (p.video ? "Videos" : "Photos"), typed: (tok) => ({ image: "Photos", video: "Videos" })[KIND[tok]] },
  { title: "Date", key: (p, mo) => mo.year, order: (ph) => ph.years, sub: { key: (p, mo) => MONTHS_SHORT[mo.m - 1], order: () => MONTHS_SHORT, typed: monthOf } },
  { title: "Place", key: (p) => p.country, sub: { key: (p) => p.city } },
  { title: "People", key: (p) => p.people },
  { title: "Tags", key: (p) => [p.fav === true && "Favourites", p.from === "partner" ? "Partner" : "Mine"], typed: (tok) => (/^favou?rites?$/.test(tok) ? "Favourites" : tok === "partner" ? "Partner" : tok === "mine" ? "Mine" : undefined) },
  { title: "Source", key: (p) => SHOT[shotOf(p)], typed: (tok) => (tok === "camera" || tok === "received" || /^screenshots?$/.test(tok) ? SHOT[tok.replace(/s$/, "")] : undefined), sub: { key: (p) => p.cam } },
]
const LINES = 5
const TOP = 12
// A chip's word in the field: whole, any case, a phrase for a name of several words.
const wordIn = (v) => new RegExp(`(^|[^\\p{L}\\p{N}])${v.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=$|[^\\p{L}\\p{N}])`, "iu")
function facetsHTML(q) {
  const ph = gallery()
  const tidy = (s) => s.replace(/\s+/g, " ").trim()
  const drop = (s, w) => (w ? tidy(s.replace(wordIn(w), "$1")) : s)
  const count = (key, keep) => {
    const c = {}
    for (const mo of ph.months) for (const p of mo.items) if (!keep || keep.has(p.id)) for (const v of new Set([key(p, mo)].flat())) if (v) c[v] = (c[v] || 0) + 1
    return c
  }
  const toks = q.split(/\s+/)
  // [the field's word a step's chip stands for, the chip], or [] when the field names none.
  const chosen = (step, lib) => {
    const w = !q ? "" : step.typed ? toks.find((t) => step.typed(t.toLowerCase())) : Object.keys(lib).sort((a, b) => b.length - a.length).find((v) => wordIn(v).test(q))
    return w ? [w, step.typed ? step.typed(w.toLowerCase()) : w] : []
  }
  const chip = (v, n, lib, next, on, sub) => `<button class="chip${on ? " on" : ""}${sub ? " sub" : ""}" data-act="pq-set" data-q="${esc(next)}"${n || on ? "" : " disabled"}>${esc(v)} <span style="min-width:${String(lib || n).length}ch">${n}</span></button>`
  // The photos a query keeps: its metadata words', within the model's answer to the rest once it is in — the same
  // answer the hits come from, so a chip's count is what its tap shows. null: the library.
  const within = (s) => {
    if (!s) return null
    const { text } = metaHits(s)
    return new Set(answerOf(s, text && photoSeek.text === text ? photoSeek.found : null, ph))
  }
  const lines = []
  for (const f of FACETS) {
    if (lines.length === LINES) break
    const lib1 = count(f.key)
    const [w1, on1] = chosen(f, lib1)
    const list = (f.order ? f.order(ph) : byCount(lib1).slice(0, TOP)).filter((v) => lib1[v] < ph.total)
    if (on1 && !list.includes(on1)) list.push(on1) // typed past the library's top: at the end, nothing else moves
    if (!list.length) continue
    const lib2 = f.sub && count(f.sub.key)
    const [w2, on2] = f.sub ? chosen(f.sub, lib2) : []
    const rest = drop(drop(q, w1), w2) // the other families' words
    const c1 = count(f.key, within(rest))
    const chips = list.map((v) => chip(v, c1[v] || 0, lib1[v], v === on1 ? rest : tidy(`${rest} ${v}`), v === on1))
    if (f.sub && (on1 || on2)) {
      const base = w1 ? `${rest} ${w1}` : rest
      const c2 = count(f.sub.key, within(base))
      const subs = (f.sub.order ? f.sub.order(ph) : byCount(c2)).filter((v) => c2[v]) // every one: the line scrolls
      if (on2 && !subs.includes(on2)) subs.push(on2)
      chips.splice(on1 ? list.indexOf(on1) + 1 : 0, 0, ...subs.map((v) => chip(v, c2[v] || 0, lib2[v], v === on2 ? base : tidy(`${base} ${v}`), v === on2, true)))
    }
    lines.push(`<div class="facet"><div class="meta">${f.title}</div><div class="chips">${chips.join("")}</div></div>`)
  }
  return `<div class="facets rows">${lines.join("")}</div>`
}
let adopting = null
let asked = "" // the query the last schedule took: a query set by other means (a ?q= scene) is scheduled when its pane paints
// A query's answer, from the model's (`found`): the gallery's pictures among them — a Live Photo's clip counts as its
// still, once; the ids the metadata and the chips know — kept by the metadata words. Folded again whenever it is
// used: a gallery the sync filled after the answer holds more of it. `found` null: the metadata's answer alone.
function answerOf(q, found, lib = gallery()) {
  const { ids } = metaHits(q)
  if (!found) return ids
  const at = new Set(ids)
  return [...new Set(found.filter((id) => lib.ids.has(id)).map((id) => findPhoto(id).id))].filter((id) => at.has(id))
}
function schedulePhotoSeek() {
  const q = (state.pq || "").trim()
  clearTimeout(pqTimer)
  asked = q
  if (!q) return
  const { text } = metaHits(q)
  const lib = gallery()
  if (!text) { photoSeek = { q, ids: answerOf(q, null, lib), lib }; paintSeekPane(); return }
  // The same words (a chip tapped beside "sunset"): the metadata filters the answer again, at once.
  if (photoSeek.text === text && photoSeek.found) { photoSeek = { q, ids: answerOf(q, photoSeek.found, lib), text, found: photoSeek.found, lib }; paintSeekPane(); return }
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
      const found = await seek.search(text, captionsOf(lib))
      if (!found || state.app !== "photos" || (state.pq || "").trim() !== q) return
      photoSeek = { q, ids: answerOf(q, found, lib), text, found, lib }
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
  // The gallery's window follows the pane: emptied under it, filled again once it is gone (fillWindow, `covered`).
  const refill = () => document.getElementById("scroller")?.dispatchEvent(new Event("scroll"))
  if (!root || !open) { if (pane) { pane.remove(); refill() } return }
  const n = document.querySelector(".hdr .bar .n")
  if (n) n.textContent = q && photoSeek.q === q && !photoSeek.err ? String(photoSeek.ids.length) : "" // the count rides the field, beside ✕
  if (!pane) {
    pane = document.createElement("div")
    pane.id = "seekpane"
    pane.innerHTML = `<div class="view searchpane"></div><div class="railbox"><div class="rail"></div><div class="chip-date" style="top:${CHIP}px"></div></div>`
    root.appendChild(pane)
    refill()
    pane.grid = { el: pane.firstChild, rail: pane.querySelector(".rail"), chip: pane.querySelector(".chip-date"), ph: monthsOf([]), last: 0 }
    bindRail(pane.grid)
  }
  const g = pane.grid
  // Every paint is the chips over a body — the hits by month as the gallery lays them, or a note — and the rail, the
  // pane's full height as the gallery's (the chips scroll away). The lines stay whatever the field holds, each where it
  // was swiped to: a chip tapped stays under the finger. A line whose lit chips are all out of sight (a typed word, a
  // memory's link) slides to the first; one in sight (a city tapped past its country) holds the line where it is.
  const fill = (ph, note = "") => {
    const xs = [...g.el.querySelectorAll(".facet .chips")].map((c) => c.scrollLeft)
    g.ph = ph
    g.el.innerHTML = facetsHTML(q) + (ph.months.length ? monthsHTML(ph) : note)
    g.el.querySelectorAll(".facet .chips").forEach((c, i) => {
      c.scrollLeft = xs[i] || 0
      const box = c.getBoundingClientRect(), on = [...c.querySelectorAll(".chip.on")].map((b) => b.getBoundingClientRect())
      if (on.length && on.every((r) => r.left < box.left || r.right > box.right)) c.scrollLeft += on[0].left - box.left
    })
    g.rail.innerHTML = railHTML(ph, g.el.clientHeight)
    g.chip.textContent = ph.months[0]?.label ?? ""
    onGridScroll(g)
  }
  if (!q) { // the field is open and empty: what there is to filter on, over the whole gallery the first tap narrows
    const ph = gallery()
    const key = `facets:${ph.folder}:${ph.total}`
    if (pane.dataset.key === key) return
    pane.dataset.key = key
    photoSeek = { q: "", ids: ph.months.flatMap((mo) => mo.items.map((p) => p.id)) }
    fill(ph)
    return
  }
  // Hits are the gallery's as it was: a gallery the sync has since filled (a memory's link or the site's frame opens
  // before the drive is in) takes them again — the model's answer folded anew, no second embed. A query that answers
  // at once (metadata, or words already answered) paints itself as it is scheduled: this pass has nothing to add.
  const stale = photoSeek.q === q && photoSeek.lib && photoSeek.lib !== gallery()
  if (stale || (photoSeek.q !== q && asked !== q)) { schedulePhotoSeek(); if (photoSeek.q === q) return }
  const fresh = photoSeek.q === q
  if (!seek?.enabled() && !fresh) {
    const key = `off:${q}:${!!seek}`
    if (pane.dataset.key === key) return
    pane.dataset.key = key
    fill(monthsOf([]), seek
      ? `<div class="seek-note"><button class="go" data-act="seek-on">Enable photo search</button><div>One-time model download; indexing runs on this device. Dates, cameras and places ("june 2013", "redmi", "italy", "video") search instantly without it.</div></div>`
      : `<div class="seek-note">No matches</div>`) // seek layer absent: dates/cameras only
    return
  }
  // The index's progress ("reading text 600/12000", seek.onchange on every item) only reads in a note: with hits on
  // screen it is not a repaint, which would send the scroll back to the top.
  const key = `${q}:${fresh ? photoSeek.ids.length : "…"}:${photoSeek.err || ""}:${fresh && photoSeek.ids.length ? "" : seek?.state ?? ""}`
  if (pane.dataset.key === key) return
  pane.dataset.key = key
  if (!fresh) {
    // Keep the previous hits under the fingers while the next query embeds. A first search on
    // this device is a one-time download: say so here, the badge below only carries progress.
    if (!g.el.querySelector(".mosaic")) {
      const once = /loading|downloading|compiling|warming/.test(seek?.state ?? "") ? "<div>First search on this device: the model downloads once, then every search runs here.</div>" : ""
      fill(monthsOf([]), `<div class="seek-note">${esc(seek?.state || "Searching…")}${once}</div>`)
    }
    return
  }
  if (photoSeek.err) {
    fill(monthsOf([]), `<div class="seek-note">Search failed: ${esc(photoSeek.err)}<div>Retry with a keystroke.</div></div>`)
    return
  }
  // Under "No matches", the index as it stands: its own word on the work (sync's "3618 indexed · 4 pending on desktop"), else its count.
  const empty = seek && !seek.count() ? "Nothing indexed yet — open the app on a desktop to build the index" : "No matches"
  const line = seek ? seek.state || (seek.count() ? `${seek.count()} indexed` : "") : ""
  // The chips, lit by the field: another tap narrows, widens or swaps. Then the hits, newest first by month — the
  // model's best as well: the rail runs on dates.
  fill(monthsOf(photoSeek.ids.map(findPhoto).filter(Boolean)), `<div class="seek-note">${esc(empty)}<div>${esc(line)}</div></div>`)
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
// What the picture is, as chips under its caption (media.js paintAbout wrote the block; the next picture wipes it):
// its year, its town or country, Partner when Google marked it so, Shared when it is a followed link's — then the
// words it looks like, once the vocabulary is in. The search's chips, each with how many of the look-alikes below
// share it — the strip is the set these counts read on, as a facet's count reads on the hits. A tap searches the
// word, the field taking it as a typed one; Shared is no word the search knows, so it is not a button.
const titleize = (w) => w.replace(/\p{L}+/gu, (s) => s[0].toUpperCase() + s.slice(1))
const yearOf = (p) => (p.t || p.mtime ? String(new Date(p.t || p.mtime).getFullYear()) : "")
// `counts`: word → what its tap shows (the search's answer to it), where known: a metadata word's is the gallery's
// count, at once; a model word's needs the text tower, warm on a building session, not loaded for this on a phone.
function paintTags(overlay, id, words, counts) {
  const about = overlay.querySelector(".about")
  if (!about) return
  const p = findPhoto(id)
  const chip = (word, n, prob) => `<button class="chip" type="button" data-q="${esc(word)}"${prob == null ? "" : ` title="${Math.round(prob * 100)}%"`}>${esc(titleize(word))}${n == null ? "" : ` <span>${n}</span>`}</button>`
  const meta = [yearOf(p), p.city || p.country || "", p.from === "partner" && "Partner"].filter(Boolean).map((v) => chip(v, answerOf(v, null).length))
  if (!owned[id]) meta.push(`<span class="chip">Shared</span>`)
  const el = document.createElement("div")
  el.className = "tags chips"
  el.innerHTML = [...meta, ...words.map((t) => chip(t.word, counts.get(t.word), t.p))].join("")
  el.addEventListener("click", (ev) => {
    const q = ev.target.closest("[data-q]")?.dataset.q
    if (!q) return
    overlay.querySelector("[data-act=close]").click()
    if (state.app !== "photos") dispatch({ type: "go", app: "photos", path: "/" })
    dispatch({ type: "pq", value: q })
    const field = document.querySelector(".pq") // the field stays when the search was already open (chrome): the word into it, as pq-set does
    if (field) field.value = q
  })
  about.querySelector(".tags")?.remove()
  about.appendChild(el)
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
    if (act === "seek-warm") { seek.warmText().then(() => seek.installed()).then((i) => { installedNow(i) }); return true } // the text tower onto the disk and into RAM; the row follows seek.onchange
    if (state.app !== "photos") return false
    if (act === "pq-set") { // a facet chip: the field as the tap leaves it, its word added, swapped or taken out
      const q = document.querySelector(".pq")
      if (q) q.value = el.dataset.q // no focus: a keyboard would cover the chips the next tap wants
      state.pq = el.dataset.q
      schedulePhotoSeek()
      paintSeekPane()
      return true
    }
    if (act === "search") { document.querySelector(".root")?.classList.remove("away"); if (seek?.enabled()) seek.warmText?.(); dispatch({ type: "pq", value: "" }); return true }
    if (act === "photo-search-off") { photoSeek = { q: "", ids: [] }; document.querySelector(".root")?.classList.remove("away"); dispatch({ type: "pq", value: null }); if (seek?.lean()) seek.unload(); return true }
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
      // The index comes in here on every device (the flat store, no model): a phone pays one gunzip of its own copy
      // the first time, then keeps it until a search closes — the tower it never loads outside a search.
      if (!index.count()) index.note?.("look-alikes: loading the index")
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
      paintTags(overlay, id, [], new Map()) // the year, the place, now; the words once the vocabulary is in (a download the first time)
      index.tags(id).then(async (words) => {
        if (!words.length || !current()) return
        paintTags(overlay, id, words, new Map())
        // Each word's count is the search's own answer to it — the same path a tap takes — on a session whose text
        // tower is warm (a desktop's is, ahead of any query); a phone loads it for a search, not for this line.
        if (!index.warm()) return
        const counts = new Map()
        for (const { word } of words) {
          const found = await index.search(word, captionsOf(gallery()))
          if (!current()) return
          if (found) counts.set(word, answerOf(word, found).length)
        }
        paintTags(overlay, id, words, counts)
      }, () => {}) // no vocabulary: the line stands as it is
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
  seek.note = (msg) => diag.note(msg) // the engine's phases in the Debug log: a page that dies loading it says so (apps/reporter.js)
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
  app.giving = (put, ids) => seek.give(put, ids) // a give link carries the search rows of what it gives (drive.share `parts`)…
  app.taking = (reader) => seek.take(reader) // …and the taker keeps them: none of those photos is embedded twice
  app.warm = () => { if (seek.enabled() && !seek.lean()) seek.warmText?.() } // the text tower; a lean device (phone, shell) keeps its RAM until the search bar opens
  let installed = null
  installedNow = (i) => { installed = i; repaintSettings() }
  // Every count is against the library (trashed photos and other drives' ids stay in the index): the index is read in
  // first, the same load a search does, the films' moments with it when the library has films — on every session but
  // the iOS shell, which counts natively (Index.swift) while it indexes: its page holding the index beside the thumbs'
  // catch-up is jetsammed and reloaded into this very screen.
  let indexHere = 0 // 0 not asked, 1 loading, 2 in
  let native = null // the iOS shell's `indexState`: null not asked, false asked, {} never ran (Index.state until then), else { indexed, pending, ocrPending, running }
  // Settings › Photos: the library in numbers, the photo search as one state with its next step (opt in, download the
  // model, pause or resume the index), the two other parts of the index once it is in — the films' moments and the text
  // read off the photos, a desktop's passes after the photos' — and the memories.
  app.settings = () => {
    const items = photos().items
    if (!items.length) return null
    let stills = 0, clips = 0, live = 0
    for (const p of items) { if (p.video) clips++; else stills++; if (p.live) live++ }
    const library = { name: "Library", meta: `${stills} photos${live ? ` with ${live} live` : ""} · ${clips} videos` }
    const ios = drive.nativeKind() === "ios"
    if (seek.enabled() && !ios && !seek.lean() && !indexHere) { indexHere = 1; Promise.allSettled([seek.load(), clips && seek.frames()]).then(() => { indexHere = 2; repaintSettings() }) }
    if (seek.enabled() && ios && native == null) { native = false; drive.nativeCall("indexState").then((st) => { native = st ?? {} }, () => { native = {} }).then(repaintSettings) }
    const n = ios ? native?.pending ?? 0 : seek.lean() ? Math.max(0, stills - seek.known()) : seekPending() // a lean device counts from its last load: the index is not in the page
    const count = `${stills - n} indexed${n ? ` · ${n} left` : ""}` // every row reads the same way: done, left, then why it waits
    const search = !seek.enabled() ? { name: "Photo search", meta: "Off · dates, cameras and places still search", act: "seek-on", label: "Enable" }
      : !installed ? { name: "Photo search", meta: "Looking…" }
      : /downloading|compiling|warming/.test(seek.state) ? { name: "Photo search", meta: `Active · ${seek.state}` }
      : !(installed.text && installed.vocab) ? { name: "Photo search", meta: "Model not downloaded · ~280 MB", act: "seek-warm", label: "Download" }
      : (ios ? native === false : !seek.lean() && indexHere < 2) ? { name: "Photo search", meta: "Counting…" }
      : ios && native.pending == null ? { name: "Photo search", meta: "On · counts at the next run on the charger", act: "seek-index-now", label: "Index now" }
      : seek.paused() ? { name: "Photo search", meta: `${count} · paused`, act: "seek-resume", label: "Resume" }
      : ios && n ? { name: "Photo search", meta: `${count} · on the charger`, act: "seek-index-now", label: "Index now" }
      : n && seek.builds() ? { name: "Photo search", meta: `${count} · ${/^indexing|^reading text/.test(seek.state) ? "in progress" : "after thumbnails"}`, act: "seek-pause", label: "Pause" }
      : { name: "Photo search", meta: n ? `${count} · needs an indexing device` : count }
    if (seek.enabled() && !installed) seek.installed().then(installedNow)
    // The text and the films' moments follow the photos in one kick (kickSeek): their row says so only while its pass runs.
    const by = (re) => seek.paused() ? " · paused" : re.test(seek.state) ? " · in progress" : ""
    let films = 0, toRead = 0, withText = 0
    for (const p of items) {
      if (p.video && !seek.hasFrames(p.id)) films++
      if (!seek.has(p.id)) continue
      const t = seek.text(p.id)
      if (t === undefined) toRead++
      else if (t) withText++
    }
    const parts = ios || indexHere < 2 ? [] : [
      { name: "Photo text", meta: `${withText} text${toRead ? ` · ${toRead} left${by(/^reading text/)}` : ""}` },
      ...(clips ? [{ name: "Filmstrips", meta: `${clips - films} indexed${films ? ` · ${films} left${by(/^indexing filmstrips/)}` : ""}` }] : []),
    ]
    return { title: "Photos", rows: [library, search, ...parts, ...memoriesRowsOf()] }
  }
  app.flags = () => ({ seek: seek.enabled() }) // publishDisk: the shells' background tasks honour the opt-in
  if (state.pq && deckScene) seekOn() // a deck's ?q= scene (below): the search runs once seek is in; a memory's link is dates only
  setInterval(kickSeek, 300_000) // pick up freshly minted thumbs; no-op while busy or hidden
  return seek
}).catch(() => null)
app.pending = () => thumbActive > 0 || thumbQ.length > 0 // tiles the grid is reading: the warm pass and the index wait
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
  if (!text || kind === badgeOff || state.busy) { b?.remove(); return } // the app's own pill (an import, a take) holds the spot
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

