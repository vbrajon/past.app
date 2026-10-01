// Media: thumbnails (blur placeholders, EXIF/HEIC previews, video keyframes, filmstrips), the viewer (lightbox,
// streaming player, Live Photo), and the fast preview of a picture or a film in Files. An app of the page: registers
// into app.js's registry and takes core's state from its exports. Delete this file's <script> in index.html and Files
// still previews a picture from its original and plays a film from its whole bytes; photos.js needs this module.
import { drive } from "../../drive.js"
import { IMAGE, VIDEO, adopt, applyRec, catchup, clock, contributions, diag, esc, icon, objOf, owned, register, state, wide } from "../../app.js"
import { concat, movie, pickThumbs, videoTrack } from "./mp4.js"
import { exifThumb, fileMeta, heifThumb } from "./embed.js"
import { placeAt } from "./places.js"

// --- § thumbs: the sealed cache, the blur, the mint, the warm pass ---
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
function stageMeta(id, patch) {
  const e = state.entries[id]
  if (e) for (const [k, v] of Object.entries(patch)) e[k] ??= v
  const p = found(id)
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
// What the file says about itself (fileMeta: how it was made, the camera, the place), for the fields its entry lacks:
// a sidecar's place, an earlier pass's word stay. The mint stages it from the head it reads anyway; photos.js reads the
// heads of the rest.
export function stageHead(id, name, head) {
  const e = state.entries[id]
  if (!e) return
  const fresh = Object.fromEntries(Object.entries(fileMeta(name, head)).filter(([k]) => e[k] === undefined))
  if (Object.keys(fresh).length) stageMeta(id, fresh)
}
// Where it was taken, in words (places.js: the town, the country's code), for an entry with a position and none yet —
// from a sidecar, the head, a phone. Any device: the list is read once, when a position first needs naming.
export async function stagePlace(id) {
  const e = state.entries[id]
  if (!e?.ll || e.cc !== undefined) return
  const place = await placeAt(e.ll)
  stageMeta(id, e.city === undefined && place.city ? place : { cc: place.cc }) // "": the open sea, looked at
}
// The thumbnail the camera already wrote, when the file carries one big enough to stand in for a
// 384 px tile: a Range GET of the head (plus the item's extent for HEIC) instead of the whole
// original — 16 KB against 4 MB on a phone photo. Below 256 px it would show, so we pay the
// original instead. HEIC also comes through here because no browser but Safari decodes one.
// The file key rides the entry until compaction moves it to /.keys; without it plainRange reads
// the 64-byte head once more — still small reads, never the original.
const EMBED_MIN = 256
async function embedded(p, name, head) {
  const jpeg = /\.jpe?g$/i.test(name)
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
    parts.push(off + len <= head.length ? head.subarray(off, off + len) : await drive.plainRange(`/o/${p.o}`, off, off + len, { size: p.size, k: p.k }))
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
  const head = /\.(jpe?g|hei[cf])$/i.test(name) && p.size != null ? await drive.plainRange(`/o/${o}`, 0, Math.min(p.size, 64 << 10), { size: p.size, k: p.k }).catch(() => null) : null // meta/EXIF live at the front
  const bmp = (head && await embedded(p, name, head).catch(() => null)) || await createImageBitmap(new Blob([await drive.get(`/o/${o}`)]))
  stageMeta(id, { ph: phOf(bmp) })
  if (head || /\.png$/i.test(name)) stageHead(id, name, head)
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
    contributions("mint") // the backlog of thumbs that do not exist yet, gallery open or not
    contributions("kick")
    contributions("warm")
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
  // The grid's own reads come first: while tiles wait (an app's `pending`), the pass holds its slot.
  const idle = async () => { while (contributions("pending").some(Boolean)) await new Promise((r) => setTimeout(r, 200)) }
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
// The blur placeholder from thumb bytes already in hand: one 8 px decode, journalled in batch.
async function stagePh(p, bytes) {
  if (!p?.id || p.ph) return
  try {
    const bmp = await createImageBitmap(new Blob([bytes], { type: "image/jpeg" }))
    stageMeta(p.id, { ph: phOf(bmp) })
    bmp.close()
  } catch {}
}
async function thumbBytes(p) {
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
  const rec = found(p.id)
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

// --- § viewer: the lightbox, the player, the strip, a Live Photo's motion ---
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
    const t = await scaleBlob(bmp, 384, 0.7) // the platform's player shows the track turned: its frame is the picture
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
// --- § the player: the platform's own <video>, fed by the service worker ---
// The page names a film to the worker as `stream/<token>`; the element asks for byte ranges as it would of any film on
// the web, the worker asks this page for each (sw.js `stream`), and the page reads and opens them (drive.plainRange: the
// cap, the parts, a pinned copy offline). Every codec the platform plays plays — HEVC, HDR, a phone's MOV — a seek
// reads where it lands, and no more than the ranges in flight is ever in the page.
const streams = new Map() // token → { path, size, k, type, error }
navigator.serviceWorker?.addEventListener("message", (ev) => {
  if (ev.data?.type !== "stream") return
  const port = ev.ports[0], s = streams.get(ev.data.token)
  if (!s) { port.postMessage(null); return }
  const { from } = ev.data, to = Math.min(s.size, ev.data.to ?? s.size, from + ev.data.max)
  if (from >= s.size) { port.postMessage({ status: 416, size: s.size }); return }
  drive.plainRange(s.path, from, to, { size: s.size, k: s.k })
    .then((bytes) => port.postMessage({ bytes, size: s.size, type: s.type }), (err) => { s.error = err; port.postMessage({ status: err?.status || 502 }) })
})
const videoType = (name) => (/\.mov$/i.test(name) ? "video/quicktime" : /\.m4v$/i.test(name) ? "video/x-m4v" : /\.avi$/i.test(name) ? "video/x-msvideo" : "video/mp4")
// A film for this <video>, until `signal` says its viewer went. Synchronous when the worker controls the page, so the
// tap that opened it is still the gesture WebKit asks of play(). Without a controller — the worker's first install
// (seconds, it snapshots the modules first), a hard reload (the browser bypassed it for that page) — the page asks
// the worker to claim it (sw.js `claim`) and streams once it has; on WebKit that play() may need a tap, the poster
// stands for it. No controller in 8 s, or no worker API: the film comes in whole, decrypted, as a Blob,
// fine under WHOLE_MAX, past it the user is told to try again. The record answers what a failed read said (`error`),
// the element only its code.
const WHOLE_MAX = 48 << 20
function streamTo(v, { path, size, k, name }, signal) {
  const s = { path, size, k, type: videoType(name), error: null }
  const stream = () => {
    const token = drive.randId()
    streams.set(token, s)
    signal?.addEventListener("abort", () => streams.delete(token), { once: true })
    v.src = `stream/${token}`
    v.play().catch(() => {})
  }
  const sw = navigator.serviceWorker
  if (sw?.controller) { stream(); return s }
  const claimed = sw ? Promise.race([sw.ready.then((r) => sw.controller || new Promise((ok) => { sw.addEventListener("controllerchange", ok, { once: true }); r.active?.postMessage({ type: "claim" }) })), new Promise((ok) => setTimeout(ok, 8000))]) : Promise.resolve()
  claimed.then(async () => {
    if (signal?.aborted) return
    if (sw?.controller) { stream(); return }
    if (size > WHOLE_MAX) throw Object.assign(new Error("The player is still installing: open the video again in a moment"), { status: 0 })
    const bytes = await drive.plainRange(path, 0, size, { size, k, signal })
    if (signal?.aborted) return
    const url = URL.createObjectURL(new Blob([bytes], { type: s.type }))
    signal?.addEventListener("abort", () => URL.revokeObjectURL(url), { once: true })
    v.src = url
    v.play().catch(() => {})
  }).catch((err) => { if (!signal?.aborted) { s.error = err; v.dispatchEvent(new Event("error")) } })
  return s
}
// The viewer's film: the picture as soon as it has a frame, the strip after (playback reads first; the drive's stored
// sheet when it has one, else the keyframes decoded now and kept).
function playVideo(overlay, id, e, name, warm, signal) {
  const p = { id, o: e.o, size: e.size, k: e.k, name }
  const live = () => overlay.isConnected && overlay.dataset.id === id && !signal?.aborted
  const bar = overlay.querySelector(".playbar")
  const v = document.createElement("video")
  v.playsInline = true
  v.setAttribute("playsinline", "")
  if (warm?.url) v.poster = warm.url
  let s = null
  v.onerror = () => { if (live()) note(overlay, s?.error ?? v.error) }
  v.onloadeddata = () => {
    if (!live()) return
    v.classList.add("on")
    v.play().catch(() => {})
    bindScrubVideo(overlay, v)
    if (!warm?.url && !p.url) capturePoster(v, p)
    void fillStrip(p, bar, signal, live)
  }
  v.addEventListener("click", (ev) => {
    ev.stopPropagation()
    if (v.paused) v.play().catch(() => {}); else v.pause()
  })
  overlay.querySelector(".media")?.append(v)
  s = streamTo(v, { path: `/o/${e.o}`, size: e.size, k: e.k, name }, signal)
}

// A Live Photo's motion: the clip plays once over its still, silent, and hands the picture back
// when it ends. No playbar, no storyboard — three seconds are not a film.
function playLive(overlay, clip, signal) {
  const v = document.createElement("video")
  v.className = "live" // its own layer: opaque from the start (no frames yet, nothing to hide) and deaf to taps
  v.playsInline = true
  v.setAttribute("playsinline", "")
  v.muted = true
  v.onended = v.onerror = () => v.remove() // no motion here: the still is the photo
  overlay.querySelector(".media")?.append(v)
  try { streamTo(v, { path: `/o/${clip.o}`, size: clip.size, k: clip.k, name: clip.path }, signal) } catch { v.remove() }
}
// A phone follows the picture in fullscreen: a landscape film locks the screen landscape, a portrait one portrait,
// until fullscreen ends.
function bindFullscreen(box, v) {
  box.addEventListener("fullscreenchange", () => {
    if (!document.fullscreenElement) { screen.orientation?.unlock?.(); return }
    screen.orientation?.lock?.(v.videoWidth > v.videoHeight ? "landscape" : "portrait").catch(() => {})
  })
}
// Lightbox for any image/video entry (kind derived from the path; an app's `find` contributes the warm thumb URL and
// the Live clip when it has them). A header (Back, name, date, the star), Google's caption under it and, below, what the apps add through `lightbox` (the
// look-alikes from the seek index, four in view — tapping one opens it in place). A video never mounts an empty
let photoCtl
// The viewer's original: a blob URL of the whole file, revoked when it goes (close, the next photo in place, the
// thumb fallback) — WebKit keeps the bytes and the full decode alive for as long as the URL lives, and a phone's
// WebContent has no room for a swipe's worth of them.
const dropFull = (root) => root.querySelectorAll("img.full").forEach((i) => { if (i.src.startsWith("blob:")) URL.revokeObjectURL(i.src) })
// Leaving the viewer: reads, decodes and the player stop here, not when their turn comes.
function closePhoto() {
  photoCtl?.abort()
  photoCtl = null
  for (const box of document.querySelectorAll(".lightbox.photo")) {
    box.querySelectorAll("video").forEach((v) => { v.pause(); v.removeAttribute("src"); v.load() })
    dropFull(box)
    box.remove()
  }
}
// What Google Photos kept of the picture (a Takeout's sidecar): its caption, who is in it, the name it had there. The
// star is on a picture of the user's own journal; a followed share's or one in Trash has none.
function paintAbout(overlay, id) {
  const e = state.entries[id]
  overlay.querySelector(".about").innerHTML = [
    e.desc && `<div class="desc">${esc(e.desc)}</div>`,
    e.people?.length && `<div class="people">${esc(e.people.join(", "))}</div>`,
    e.title && `<div class="was">originally ${esc(e.title)}</div>`,
  ].filter(Boolean).join("")
  overlay.querySelector(".hdr .acts").innerHTML = owned[id] ? `<button class="ghost star" data-act="fav" aria-label="Favourite" aria-pressed="${!!e.fav}">${e.fav ? "★" : "☆"}</button>` : ""
}
// A star is the picture's, not the name's: every live name of the object (its year, its albums) takes it in one record.
// Unstarred is `false`, not absent: a Takeout imported again fills only what is missing.
async function toggleFav(overlay, id) {
  const { o, fav } = state.entries[id]
  const rec = { op: "meta", m: Object.fromEntries(Object.entries(owned).filter(([, e]) => e.o === o).map(([k]) => [k, { fav: !fav }])) }
  await drive.journal(rec)
  const entries = { ...owned }
  applyRec(entries, rec)
  adopt(entries)
  paintAbout(overlay, id)
}
async function openPhoto(id, overlay) {
  const e = state.entries[id]
  const name = (e?.path || "").split("/").pop() || ""
  const video = VIDEO.test(name)
  if (!e || (!IMAGE.test(name) && !video)) return
  photoCtl?.abort()
  photoCtl = new AbortController()
  const { signal } = photoCtl
  const warm = found(id)
  const when = warm?.t || e.mtime
  const poster = warm?.url ? `<img class="warm" src="${warm.url}" alt="">` : ""
  const playbar = `<div class="playbar"><div class="scrub"></div><div class="t"></div></div>`
  const reuse = overlay?.isConnected
  if (reuse) {
    overlay.querySelectorAll("video").forEach((v) => { v.pause(); v.removeAttribute("src"); v.load(); v.remove() })
    dropFull(overlay)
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
      <div class="about"></div>
      <div class="media">${video ? poster : `${poster}<img class="full" alt="">`}</div>
      ${video ? playbar : ""}`
    overlay.addEventListener("click", (ev) => {
      const t = ev.target.closest("[data-act]")
      if (t?.dataset.act === "close" || ev.target.classList.contains("media")) closePhoto()
      else if (t?.dataset.act === "photo") openPhoto(t.dataset.id, overlay)
      else if (t?.dataset.act === "fav") toggleFav(overlay, overlay.dataset.id)
    })
    document.body.appendChild(overlay)
  }
  overlay.dataset.id = id
  paintAbout(overlay, id)
  contributions("lightbox", overlay, id, video, signal)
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
    if (video) { playVideo(overlay, id, e, name, warm, signal); return }
    const bytes = await drive.get(`/o/${objOf(id)}`)
    if (!overlay.isConnected || overlay.dataset.id !== id) return
    const media = overlay.querySelector("img.full")
    if (!media) return
    media.onload = () => media.classList.add("on")
    media.onerror = async () => {
      media.onerror = null
      URL.revokeObjectURL(media.src)
      if (warm?.url) { media.remove(); return }
      try { media.src = URL.createObjectURL(new Blob([await drive.get(`/t/${objOf(id)}`)], { type: "image/jpeg" })) } catch {}
    }
    media.src = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }))
    if (warm?.live) playLive(overlay, warm.live, signal) // the still is in: its motion can have the bandwidth now
  } catch (err) {
    if (err?.name === "AbortError") return
    note(overlay, err)
  }
}

// --- § registration ---

// The record an app keeps for a photo (the gallery's: thumb URL, warm blur, Live clip) — or nothing.
const found = (id) => contributions("find", id)[0]
const body = (root, id) => { const b = root.querySelector(`.pv[data-id="${CSS.escape(id)}"] .pv-body`); return b?.isConnected ? b : null }
// The preview pane of Files: a picture from its thumb (cache-first, minted from the original when there is none),
// a film through the same streaming player as the viewer, its stored thumb as the poster. Anything else is the core's.
async function preview(root, id, kind) {
  const e = state.entries[id]
  if (kind === "image") {
    const card = root.querySelector(`.pv[data-id="${CSS.escape(id)}"] .th`)
    if (card && e.ph && !card.querySelector(".blur")) card.insertAdjacentHTML("afterbegin", `<img class="blur" src="${phUrl(e)}" alt="">`)
    const bytes = await thumbBytes({ id, o: e.o })
    if (!bytes) return true
    const img = root.querySelector(`.pv[data-id="${CSS.escape(id)}"] img[data-fid]`)
    if (!img?.isConnected) return true
    img.onload = () => img.classList.add("on")
    img.src = URL.createObjectURL(new Blob([bytes], { type: "image/jpeg" }))
    return true
  }
  if (kind !== "video") return false
  const b = body(root, id)
  if (!b) return true
  const name = (e.path || "").split("/").pop() || ""
  // The stored thumb stands in as the poster until the first frame. Settled once the film answers: its metadata, or
  // what the read that failed said.
  b.innerHTML = `<div class="pv-video"><video class="pv-player" controls autoplay playsinline preload="metadata"></video></div>`
  const box = b.firstElementChild, v = box.firstElementChild
  const gone = new AbortController()
  new MutationObserver((_, mo) => { if (!v.isConnected) { mo.disconnect(); gone.abort(); v.pause(); v.removeAttribute("src"); v.load() } }).observe(root, { childList: true, subtree: true })
  thumbOnlyBytes({ id, o: e.o }).then((t) => { if (t && v.isConnected && v.paused) v.poster = URL.createObjectURL(new Blob([t], { type: "image/jpeg" })) }).catch(() => {})
  bindFullscreen(box, v)
  const s = streamTo(v, { path: `/o/${e.o}`, size: e.size, k: e.k, name }, gone.signal)
  await new Promise((ok, ko) => {
    v.addEventListener("loadedmetadata", ok, { once: true })
    v.addEventListener("error", () => ko(s.error ?? new Error(why(v.error))), { once: true })
  })
  return true
}

register("media", {
  opening() { listThumbs().catch(() => {}) }, // one /ls of t/ gates every thumb read: asked beside the index, not after the first tile
  opened: warmAtRest, // every path into a drive ends here: a restored session warms like a fresh unlock
  dismiss() { if (!document.querySelector(".lightbox.photo")) return false; closePhoto(); return true },
  preview,
  // What rides a put record beside the bytes: the 8 px blur and the thumb's key, the thumb on the store before the
  // original — and a still's own word on how it was made, its camera, its place (fileMeta), even one this browser
  // cannot decode. `read()` is the file's head (2 MiB of a streamed one): enough for a still and a clip's first keyframe.
  async sidecar(id, path, read) {
    if (!IMAGE.test(path) && !VIDEO.test(path)) return null
    let file = {}
    try {
      const head = await read()
      if (/\.(jpe?g|hei[cf]|png)$/i.test(path)) file = fileMeta(path.slice(path.lastIndexOf("/") + 1), head)
      if (file.ll) Object.assign(file, await placeAt(file.ll).catch(() => ({}))) // offline: the pass names it later
      const got = await localThumb(head, path)
      if (!got) return file
      const tk = await drive.put(`/t/${id}`, got.bytes)
      rememberThumb(id)
      return { ...file, ph: got.ph, tk }
    } catch { return file } // undecodable here (HEIC…): thumb stays lazy
  },
  act(act, el) {
    if (act !== "photo") return false
    openPhoto(el.dataset.id)
    return true
  },
})
