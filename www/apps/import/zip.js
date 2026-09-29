// Google Takeout importer — engine only, UI in app.js (§ import).
// Zips are read locally (Blob random access), never uploaded raw: central
// directory (+zip64) → per-entry inflate (DecompressionStream) → DRV1 seal
// (chunks accumulated as Blob parts, never one big buffer) → PUT + journal.
// Resume is the drive itself: an entry whose path+size already exists is skipped,
// so re-selecting the same zips after a crash continues where it stopped.
// Records land in the journal like any other device's writes: the app replays
// them (refreshDrive) and compacts on its next boot.

// ---- zip: central directory over a Blob — random access, zero decompression ----
const u16 = (b, o) => b[o] | (b[o + 1] << 8)
const u32 = (b, o) => (b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) + b[o + 3] * 0x1000000
const u64 = (b, o) => u32(b, o + 4) * 0x100000000 + u32(b, o)
const dosMs = (d, t) => new Date(1980 + (d >> 9), ((d >> 5) & 15) - 1, d & 31, t >> 11, (t >> 5) & 63, (t & 31) * 2).getTime()

export async function zipList(blob) {
  const tail0 = Math.max(0, blob.size - (22 + 65535 + 20)) // EOCD + max comment + zip64 locator
  const tail = new Uint8Array(await blob.slice(tail0).arrayBuffer())
  let p = -1
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail[i] === 0x50 && tail[i + 1] === 0x4b && tail[i + 2] === 0x05 && tail[i + 3] === 0x06) { p = i; break }
  }
  if (p < 0) throw new Error("not a zip")
  let count = u16(tail, p + 10), cdSize = u32(tail, p + 12), cdOff = u32(tail, p + 16)
  if (count === 0xffff || cdSize === 0xffffffff || cdOff === 0xffffffff) {
    if (p < 20 || u32(tail, p - 20) !== 0x07064b50) throw new Error("zip64 locator missing")
    const at = u64(tail, p - 20 + 8)
    const e64 = new Uint8Array(await blob.slice(at, at + 56).arrayBuffer())
    if (u32(e64, 0) !== 0x06064b50) throw new Error("zip64 EOCD missing")
    count = u64(e64, 32); cdSize = u64(e64, 40); cdOff = u64(e64, 48)
  }
  const cd = new Uint8Array(await blob.slice(cdOff, cdOff + cdSize).arrayBuffer())
  const td = new TextDecoder()
  const entries = []
  for (let o = 0; entries.length < count && o + 46 <= cd.length && u32(cd, o) === 0x02014b50;) {
    const method = u16(cd, o + 10), time = u16(cd, o + 12), date = u16(cd, o + 14)
    let comp = u32(cd, o + 20), size = u32(cd, o + 24), lho = u32(cd, o + 42)
    const nameLen = u16(cd, o + 28), extraLen = u16(cd, o + 30), commentLen = u16(cd, o + 32)
    const name = td.decode(cd.subarray(o + 46, o + 46 + nameLen))
    for (let x = o + 46 + nameLen, end = x + extraLen; x + 4 <= end; x += 4 + u16(cd, x + 2)) {
      if (u16(cd, x) !== 1) continue // zip64 extra: u64 replaces each 0xffffffff field, in order
      let f = x + 4
      if (size === 0xffffffff) { size = u64(cd, f); f += 8 }
      if (comp === 0xffffffff) { comp = u64(cd, f); f += 8 }
      if (lho === 0xffffffff) lho = u64(cd, f)
    }
    entries.push({ name, method, size, comp, lho, mtime: dosMs(date, time) })
    o += 46 + nameLen + extraLen + commentLen
  }
  return entries
}

export async function zipStream(blob, e) {
  const h = new Uint8Array(await blob.slice(e.lho, e.lho + 30).arrayBuffer())
  if (u32(h, 0) !== 0x04034b50) throw new Error("bad local header")
  const at = e.lho + 30 + u16(h, 26) + u16(h, 28) // local name/extra lengths differ from central
  const raw = blob.slice(at, at + e.comp).stream()
  if (e.method === 0) return raw
  if (e.method === 8) return raw.pipeThrough(new DecompressionStream("deflate-raw"))
  throw new Error(`unsupported method ${e.method}`)
}
// A small entry (a sidecar) in one read: the local header, its name and extra, and the bytes, taken together on the
// central directory's word — with a kilobyte of slack, the local extra being free to differ. Over a signed link a
// read is a round trip whatever its size: this halves what an export's sidecars cost. A header the slack did not
// cover falls back to the two reads.
const SLACK = 1024
export async function zipText(blob, e) {
  const span = 30 + new TextEncoder().encode(e.name).length + SLACK + e.comp
  const buf = new Uint8Array(await blob.slice(e.lho, e.lho + span).arrayBuffer())
  if (u32(buf, 0) !== 0x04034b50) throw new Error("bad local header")
  const at = 30 + u16(buf, 26) + u16(buf, 28)
  if (at + e.comp > buf.length) return new Response(await zipStream(blob, e)).text()
  const raw = buf.subarray(at, at + e.comp)
  if (e.method === 0) return new TextDecoder().decode(raw)
  if (e.method === 8) return new Response(new Blob([raw]).stream().pipeThrough(new DecompressionStream("deflate-raw"))).text()
  throw new Error(`unsupported method ${e.method}`)
}

// ---- takeout layout → drive paths ----
// Google Photos is one tree per year, `Photos from YYYY`; album folders repeat those files and hold
// the few that only live in an album (shared albums). Everything lands in /photos/<year>/<name>: a
// repeat = same name and size as a year-folder file, in the plan or on the drive → skipped; an
// album-only file takes the year of its sidecar's taken time, else the zip date. Two different photos
// with one name in one year → `name (2).jpg`, never a supersede. Sidecars (`x.jpg.json`,
// `x.jpg.supplemental-metadata.json` and Google's truncations, `x.jpg(1).json` for `x(1).jpg`)
// give `t`/`ll` like tools/meta-push.ts and are not stored. Drive keeps its tree under /gdrive,
// anything else under /takeout.
const MEDIA = /\.(jpe?g|png|gif|webp|heic|heif|tiff?|bmp|dng|cr2|nef|mov|mp4|m4v|avi|3gp|mkv|webm)$/i
export function destPath(name) {
  if (name.endsWith("/")) return null
  const p = name.replace(/^Takeout\//, "")
  // A name is a place inside the drive: empty, `.` and `..` segments (and Windows separators) would climb out of it.
  if (/[\\\0]/.test(p) || p.split("/").some((s) => s === "" || s === "." || s === "..")) return null
  if (p.startsWith("Google Photos/")) return null // planned by importTakeout
  if (p.startsWith("Drive/")) return `/gdrive/${p.slice(6)}`
  return `/takeout/${p}`
}
// The media name a sidecar describes; a truncated name comes back as a prefix, `metadata.json` as null.
export function sidecarOf(name) {
  let base = name.slice(0, -5)
  const n = base.match(/\(\d+\)$/)?.[0] ?? ""
  base = base.slice(0, base.length - n.length)
  if (!MEDIA.test(base)) base = base.replace(/\.[^./]*$/, "")
  if (!base.includes(".")) return null
  return n ? base.replace(/(\.[^.]+)$/, `${n}$1`) : base
}
// A media file Google gave no sidecar borrows its original's, in its own directory: an edited copy (`x-edited.jpg`,
// `x-edited(1).jpg` for `x(1).jpg`, the suffix in the export's language) the unedited name's, else the motion half of a
// Live Photo (`x.MP4`, `x.MOV`) its still's (`x.HEIC`, `x.jpg`…). Who took it, who is in it, where it came from are
// the original's; its `title` is not — that is the original's name.
const EDITED = /-(?:edited|edytowane|bearbeitet|bewerkt|編集済み|modificato|modifié|ha editado|editat)(\(\d+\))?(\.[^./]+)$/i
const STILLS = ["heic", "heif", "jpg", "jpeg"].flatMap((x) => [`.${x}`, `.${x.toUpperCase()}`])
function originalsOf(name) {
  const plain = name.replace(EDITED, "$1$2")
  return [...(plain === name ? [] : [plain]), ...(/\.(mp4|mov)$/i.test(plain) ? STILLS.map((x) => plain.replace(/\.[^.]+$/, x)) : [])]
}
// What a sidecar says about its photo, kept on the record: when and where it was taken (the gallery's order and
// place), the caption, the star, who is in it, where it came from — a partner's sharing, a phone, the web — and the
// name Google gave it when the file's differs. Only what is there: a record stays small.
const ORIGIN = { fromPartnerSharing: "partner", mobileUpload: "phone", webUpload: "web", picasa: "picasa", driveSync: "drive", composition: "creation" }
function metaOf(j, name) {
  const out = {}
  const t = Number(j.photoTakenTime?.timestamp) * 1000
  if (t > Date.UTC(1980, 0) && t < Date.now() + 86400e3) out.t = t
  const g = [j.geoData, j.geoDataExif].find((g) => g && (g.latitude || g.longitude))
  if (g) out.ll = [+g.latitude.toFixed(5), +g.longitude.toFixed(5)]
  const desc = typeof j.description === "string" ? j.description.trim() : ""
  if (desc) out.desc = desc
  if (j.favorited === true) out.fav = true
  const from = Object.keys(j.googlePhotosOrigin ?? {}).map((k) => ORIGIN[k]).find(Boolean)
  if (from) out.from = from
  const people = (Array.isArray(j.people) ? j.people : []).map((p) => p?.name).filter((n) => typeof n === "string" && n)
  if (people.length) out.people = people
  if (typeof j.title === "string" && j.title && j.title !== name) out.title = j.title
  return out
}
async function sidecarMeta({ blob, e, borrowed }, name) {
  try { const m = metaOf(JSON.parse(await zipText(blob, e)), name); if (borrowed) delete m.title; return m } catch { return {} }
}

// ---- DRV1 seal from a stream, then PUT. In a browser the sealed 64 KiB chunks become Blob parts (big Blobs spill
// to disk), so a multi-GB video never lives in memory; a runtime whose Blobs stay in RAM (the CLI under Bun) hands
// `drv.putStream` instead, sealing to a file. The same pass yields `h`, the plaintext sha-256 ----
async function putStream(drv, path, stream) {
  if (drv.putStream) return drv.putStream(path, stream)
  const parts = []
  const { size, key, h } = await drv.sealStream(stream, (bytes) => { parts.push(bytes) })
  const r = await drv.xfer("PUT", path, new Blob(parts))
  if (!r.ok) throw new Error(`PUT ${path}: ${r.status}`)
  return { size, k: key, h }
}
async function hashStream(drv, stream) {
  const hash = drv.sha256()
  for await (const value of stream) hash.update(value)
  return hash.digest()
}

// ---- plan: central directories only, no bytes read but sidecars — the preview is free ----
// `items` still to bring in, uploads first then links: { blob, e, path, key?, meta?, restore?, twins?, link?, src? }.
//   present  a path+size live on the drive — skipped
//   restore  a path+size waiting in Trash — one journal record, zero bytes, like Restore in the app
//   twins    a size shared with live entries carrying `h` — the run hashes the zip entry once and uploads
//            nothing when the bytes match (renamed, other year); the twin stands in as source
//   link     an album file: `/Albums/<album>/<name>` naming the year folder's object, zero bytes.
//            An album-only file first becomes a year entry, then its link
// The rest of the plan is what importTakeout needs to run a subset of them.
const NOT_ALBUMS = new Set(["Trash", "Bin", "Failed Videos"])
// name:size → the photo's year entry: how an album — or a sidecar — names its file. A year entry that landed as
// `name (2).jpg` (two different photos of one name in one year) still answers to the plain name, and a twin to the
// name the export gave its copy (`aka`).
function photoIndex(list) {
  const photos = new Map()
  for (const e of list) {
    for (const p of [e.path, ...(e.aka ?? [])]) {
      if (!p.startsWith("/photos/")) continue
      const name = p.split("/").pop()
      if (!photos.has(`${name}:${e.size}`)) photos.set(`${name}:${e.size}`, e)
      const plain = name.replace(/ \(\d+\)(\.[^.]+)$/, "$1")
      if (plain !== name && !photos.has(`${plain}:${e.size}`)) photos.set(`${plain}:${e.size}`, e)
    }
  }
  return photos
}
export async function planTakeout(drv, blobs) {
  const { entries, trash } = await drv.loadDrive()
  const byPath = new Map(Object.entries(entries).map(([id, e]) => [e.path, { id, ...e }]))
  const trashed = new Map(Object.entries(trash).map(([id, e]) => [`${e.path}:${e.size}`, { id, e }]))
  const bySize = new Map() // size → live entries carrying h: the only candidates a hash can confirm
  for (const e of byPath.values()) if (e.h) (bySize.get(e.size) ?? bySize.set(e.size, []).get(e.size)).push(e)
  const claimed = new Map(Object.values(entries).map((e) => [e.path, e.size])) // path → size, drive then plan
  // Paths the export names for bytes the drive holds under another name (`aka`, journaled when a twin is confirmed):
  // present, so a resume does not read and hash them again from Google on every run.
  const aka = new Map()
  for (const e of byPath.values()) for (const p of e.aka ?? []) aka.set(p, e)
  const photos = photoIndex(byPath.values()) // the drive's, then the plan's below
  const plan = [], albums = [], links = [], sidecars = new Map(), truncated = [], bundles = []
  for (const blob of blobs) {
    const listed = await zipList(blob), jsons = []
    for (const e of listed) {
      if (e.name.endsWith("/")) continue
      const p = e.name.replace(/^Takeout\//, "")
      if (!p.startsWith("Google Photos/")) { const path = destPath(e.name); if (path) plan.push({ blob, e, path }); continue }
      const dir = p.slice(0, p.lastIndexOf("/") + 1), name = p.slice(dir.length)
      if (/\.json$/i.test(name)) {
        jsons.push(e)
        const base = sidecarOf(name)
        if (base) { sidecars.set(dir + base, { blob, e }); if (base.length >= 46) truncated.push([dir + base, { blob, e }]) }
        continue
      }
      const year = dir.match(/^Google Photos\/Photos from (\d{4})\//)?.[1]
      const item = { blob, e, name, key: dir + name, src: `${name}:${e.size}` }
      if (year) { item.path = `/photos/${year}/${name}`; plan.push(item); if (!photos.has(item.src)) photos.set(item.src, item) }
      else if (!NOT_ALBUMS.has(dir.split("/")[1])) albums.push(item)
    }
    bundles.push({ blob, listed, jsons, path: `/takeout/sidecars/${blob.name?.split("/").pop() ?? `takeout-${blob.size}.zip`}.jsonl` })
  }
  const own = (key) => sidecars.get(key) ?? truncated.find(([k]) => key.startsWith(k))?.[1]
  const sidecar = ({ key }) => {
    if (own(key)) return own(key)
    const dir = key.slice(0, key.lastIndexOf("/") + 1), lent = originalsOf(key.slice(dir.length)).map((n) => own(dir + n)).find(Boolean)
    return lent && { ...lent, borrowed: true }
  }
  for (const a of albums) {
    if (!photos.has(a.src)) { // album-only: this copy is the year entry
      const s = sidecar(a)
      a.meta = s ? await sidecarMeta(s, a.name) : {}
      a.path = `/photos/${new Date(a.meta.t || a.e.mtime).getFullYear()}/${a.name}`
      plan.push(a)
      photos.set(a.src, a)
    }
    links.push({ blob: a.blob, e: a.e, name: a.name, path: `/Albums/${a.key.split("/")[1]}/${a.name}`, src: a.src, link: true })
  }
  for (const it of plan) {
    const base = it.path
    if (base.startsWith("/photos/")) for (let i = 2; claimed.has(it.path) && claimed.get(it.path) !== it.e.size; i++) it.path = base.replace(/(\.[^./]+)?$/, ` (${i})$1`)
    claimed.set(it.path, it.e.size)
  }
  const fresh = ({ e, path }) => byPath.get(path)?.size !== e.size && aka.get(path)?.size !== e.size
  const uploads = plan.filter(fresh)
  for (const it of uploads) {
    const t = trashed.get(`${it.path}:${it.e.size}`)
    if (t) it.restore = t
    else if (bySize.has(it.e.size)) it.twins = bySize.get(it.e.size)
  }
  const items = [...uploads, ...links.filter(fresh)]
  return { items, present: plan.length + links.length - items.length, sidecar, byPath, photos, bundles: bundles.filter((b) => !byPath.has(b.path)) }
}

// ---- bundles: everything Google said about a zip, kept verbatim so the Takeout is never needed again ----
// `/takeout/sidecars/<zip>.jsonl`: line 1 = the zip's listing `{ zip, size, files: [[name, size, mtime]…] }` — every
// file's origin folder (album, WhatsApp Images, Photos from YYYY) and size; then one line per JSON in Google
// Photos, `{ name, json }` — sidecars with their people, description, device, views, and each album's
// metadata.json. A later pass (a tool, a meta record) can mine them; the records stay lean.
// Read many at a time: a sidecar is a few hundred bytes, so over a signed link the cost is the round trip and
// nothing else — one read each (zipText). Serially, an export's 14 000 per part take a quarter of an hour; forty-eight
// in flight make that a minute or two. A host that says 429 or 503 halves the lanes and the read is asked again.
// Order is kept — the bundle reads like the zip.
const SIDECARS = 48
export async function putBundles(drv, plan, onBundle = () => {}) {
  let n = 0
  for (const b of plan.bundles) {
    const lines = [JSON.stringify({ zip: b.blob.name, size: b.blob.size, files: b.listed.filter((e) => !e.name.endsWith("/")).map((e) => [e.name, e.size, e.mtime]) })]
    const read = async (e) => {
      const text = await zipText(b.blob, e)
      try { return JSON.stringify({ name: e.name, json: JSON.parse(text) }) } catch { return JSON.stringify({ name: e.name, json: { raw: text } }) }
    }
    const rows = new Array(b.jsons.length)
    let next = 0, got = 0, lanes = SIDECARS // forty-eight finish out of order: the index claimed would make the count go backwards
    await Promise.all(Array.from({ length: Math.min(SIDECARS, b.jsons.length) }, async (_, lane) => {
      while (next < b.jsons.length && lane < lanes) {
        const i = next++
        for (let tries = 0; ; tries++) {
          try { rows[i] = await read(b.jsons[i]); break }
          catch (err) {
            if (tries >= 3 || !(err?.status === 429 || err?.status === 503)) throw err
            lanes = Math.max(4, lanes >> 1) // the host asked for air: fewer in flight from here, this one again in a moment
            await new Promise((r) => setTimeout(r, 2000 * (tries + 1)))
          }
        }
        onBundle({ done: n, total: plan.bundles.length, name: b.path, read: ++got, sidecars: b.jsons.length })
      }
    }))
    lines.push(...rows)
    const plain = new TextEncoder().encode(lines.join("\n"))
    const id = drv.randId()
    const { size, k, h } = await putStream(drv, `/o/${id}`, new Blob([plain]).stream())
    await drv.journal({ op: "put", id, o: id, path: b.path, size, h, mtime: b.blob.lastModified ?? Date.now(), k, by: drv.deviceId() })
    n++
    onBundle({ done: n, total: plan.bundles.length, name: b.path, read: b.jsons.length, sidecars: b.jsons.length, written: true })
  }
  return n
}

// ---- bundles, read back: what an earlier import kept raw, written onto the photos ----
// A drive imported before the records carried captions, stars, people and origin holds all of it in
// `/takeout/sidecars/<part>.jsonl`. Each sidecar names its media by file name and size — in its own part or another
// one: Google splits an export's folder across its zips, and a sidecar's photo is as often in the next part as in its
// own. The listing is every part's, then; the plan's own index names the photo that landed, and every entry of that
// photo (its year, its albums) gets the fields it lacks — and so does every file of that directory, in any part, that
// has no sidecar and borrows this one (originalsOf), but the title. An explicit `fav: false` — the user unstarred it in
// the app — is not a lack, and is left. A second run writes nothing.
const MINE_AT = 3 // bump when a new field is kept, or a pass missed some: bundles already mined are read again, and only they
export async function mineBundles(drv, entries, onProgress = () => {}) {
  const all = Object.values(entries).filter((e) => e.path.startsWith("/takeout/sidecars/") && e.path.endsWith(".jsonl"))
  const bundles = all.filter((e) => e.mined !== MINE_AT)
  if (!bundles.length) return { bundles: 0, photos: 0, fields: 0 }
  for (const [id, e] of Object.entries(entries)) e.id ??= id
  const photos = photoIndex(Object.values(entries))
  const byO = new Map()
  for (const e of Object.values(entries)) if (e.o) (byO.get(e.o) ?? byO.set(e.o, []).get(e.o)).push(e)
  let photosN = 0, fieldsN = 0, m = {}
  const flush = async () => { const rec = m; m = {}; if (Object.keys(rec).length) await drv.journal({ op: "meta", m: rec }) }
  const files = new Map() // zip dir → [[name, size]], every part's
  const described = new Set(), cut = [] // dir + base of every part's sidecars; those Google truncated, a prefix of their media's
  const texts = new Map() // the bundles to mine, read once
  for (const b of all) {
    const text = new TextDecoder().decode(await drv.get(`/o/${b.o}`))
    if (bundles.includes(b)) texts.set(b, text)
    for (const [n, size] of JSON.parse(text.split("\n", 1)[0]).files ?? []) {
      const dir = n.slice(0, n.lastIndexOf("/") + 1), name = n.slice(dir.length)
      if (!/\.json$/i.test(name)) { (files.get(dir) ?? files.set(dir, []).get(dir)).push([name, size]); continue }
      const base = sidecarOf(name)
      if (base) { described.add(dir + base); if (base.length >= 46) cut.push(dir + base) }
    }
  }
  // dir + base of a sidecar → the files of its directory that have none and borrow it
  const covering = (p) => (described.has(p) ? p : cut.find((k) => p.startsWith(k)))
  const lent = new Map()
  for (const [dir, ls] of files) for (const [n, size] of ls) {
    const originals = originalsOf(n)
    const k = originals.length && !covering(dir + n) && originals.map((o) => covering(dir + o)).find(Boolean)
    if (k) (lent.get(k) ?? lent.set(k, []).get(k)).push([n, size])
  }
  for (const [i, b] of bundles.entries()) {
    const [, ...rows] = texts.get(b).split("\n")
    for (const line of rows) {
      if (!line) continue
      const { name, json } = JSON.parse(line)
      if (!json || json.raw) continue
      const dir = name.slice(0, name.lastIndexOf("/") + 1), base = sidecarOf(name.slice(dir.length))
      if (!base) continue
      // Two exports list the same folder: the copy whose name and size a photo on the drive has.
      const media = files.get(dir)?.find(([n, size]) => (n === base || (base.length >= 46 && n.startsWith(base))) && photos.has(`${n}:${size}`))
      const patch = metaOf(json, media?.[0])
      delete patch.t; delete patch.ll // when and where were written at import: a second sidecar must not move them
      const lends = { ...patch }
      delete lends.title
      const targets = (lent.get(dir + base) ?? []).map(([n, size]) => [photos.get(`${n}:${size}`), lends]).filter(([p]) => p)
      if (media) targets.unshift([photos.get(`${media[0]}:${media[1]}`), patch])
      for (const [photo, fields] of targets) {
        let added = false
        for (const e of byO.get(photo.o) ?? []) {
          const fresh = Object.fromEntries(Object.entries(fields).filter(([k]) => e[k] === undefined))
          if (!Object.keys(fresh).length) continue
          Object.assign(e, fresh)
          m[e.id] = { ...m[e.id], ...fresh }
          added = true
          fieldsN += Object.keys(fresh).length
        }
        if (added) photosN++
      }
      if (Object.keys(m).length >= 256) await flush()
    }
    m[b.id] = { mined: MINE_AT }
    b.mined = MINE_AT
    onProgress({ done: i + 1, total: bundles.length, photos: photosN, fields: fieldsN })
  }
  await flush()
  return { bundles: bundles.length, photos: photosN, fields: fieldsN }
}

// ---- import: the bundles beside the uploads, each album entry as its photo lands ----
// The bundles are what the zip can never be asked for twice: an import of 300 GB is hours long and may be stopped
// (a killed run, an expired session), and everything Google said about the export must be on the drive when it is.
// They are latency-bound, the uploads bandwidth-bound: run together they cost nothing over the media alone, and the
// bundles are on the drive within minutes, well before the media is through. The web path does the same.
// `thumb(id, name, stream)` — a runtime that can make a thumbnail (the CLI: sips, ffmpeg) gets the plaintext a second
// time, teed, and answers { ph, tk } once t/<id> is on the store; the record carries both, as a web import's does.
export async function importTakeout(drv, plan, { items = plan.items, parallel = 4, onProgress = () => {}, onBundle = () => {}, thumb = null } = {}) {
  const { sidecar, byPath } = plan
  // name:size → record of the year entry, on the drive or written in this run: what a link copies
  const sources = new Map([...plan.photos].filter(([, v]) => !v.e).map(([ns, e]) => [ns, e]))
  const errors = []
  let done = 0, bytes = 0, restored = 0, same = 0, linked = 0
  const t0 = Date.now()
  const step = (name) => { done++; onProgress({ done, total: items.length, bytes, errors, name }) }
  // A dropped connection (a socket closed under a long upload, the drive's breaker saying "offline", a busy host) is
  // the network's, not the item's: it is tried again, twice, after a pause every lane shares — sixteen lanes failing
  // one item each through the same outage would be sixteen items lost to it. Anything else (a bad entry, a refused
  // path) is an error at once; a gone session is fatal for the run.
  const NETWORK = /socket|offline|network|unable to connect|ECONN|EPIPE|ETIMEDOUT|timed? ?out|fetch failed|429|502|503|504/i
  let calm = Promise.resolve()
  const breathe = (ms) => { calm = calm.then(() => new Promise((r) => setTimeout(r, ms))); return calm }
  const once = async (it) => {
    const { blob, e, path } = it
    if (it.restore) {
      const { at, ...old } = it.restore.e
      const rec = { op: "put", id: it.restore.id, ...old }
      await drv.journal(rec)
      byPath.set(path, rec)
      if (it.src) sources.set(it.src, rec)
      restored++
    } else if (it.twins && await hashStream(drv, await zipStream(blob, e)).then((h) => (it.twin = it.twins.find((t) => t.h === h)))) {
      // The bytes are on the drive under another name: nothing to upload, one name remembered so no run reads them
      // again. Memory first, then the journal: two twins of one original can be in flight together, and a journal
      // record replaces `aka` whole — the last one written wins, so it must already hold every name.
      const aka = [...(it.twin.aka ?? []), path]
      it.twin.aka = aka
      await drv.journal({ op: "meta", m: { [it.twin.id]: { aka } } })
      if (it.src) sources.set(it.src, it.twin)
      same++
    } else {
      const s = it.meta ? null : it.key && sidecar(it)
      const meta = it.meta ?? (s ? await sidecarMeta(s, it.name) : {})
      const id = drv.randId()
      let src = await zipStream(blob, e), th = null
      if (thumb && MEDIA.test(path)) { const [a, b] = src.tee(); src = a; th = thumb(id, path, b).catch(() => null) }
      const { size, k, h } = await putStream(drv, `/o/${id}`, src)
      const old = byPath.get(path)
      if (old) await drv.journal({ op: "rm", id: old.id })
      const rec = { op: "put", id, o: id, path, size, h, mtime: meta.t ?? e.mtime, k, by: drv.deviceId(), ...meta, ...(await th) }
      await drv.journal(rec)
      byPath.set(path, rec)
      if (it.src) sources.set(it.src, rec)
      bytes += size
    }
  }
  const run = async (it) => {
    for (let tries = 0; ; tries++) {
      try { await calm; await once(it); break }
      catch (err) {
        if (err.fatal) throw err // the source is gone (an expired session): 20 000 items failing one by one is not a result
        if (tries < 2 && NETWORK.test(err.message ?? "")) { await breathe(5000 * (tries + 1)); continue }
        errors.push(`${it.e.name}: ${err.message}`)
        break
      }
    }
    step(it.e.name)
  }
  // An album entry is journaled the moment its photo is on the drive, not after the last upload: a run that puts an
  // album's photos first has the album whole early. An entry whose photo is on the drive already is written at once;
  // one whose photo did not land is an error at the end.
  const waiting = new Map()
  for (const it of items) if (it.link) (waiting.get(it.src) ?? waiting.set(it.src, []).get(it.src)).push(it)
  const link = async (src) => {
    const ls = waiting.get(src), rec = sources.get(src)
    if (!ls || !rec) return
    waiting.delete(src)
    for (const it of ls) { await drv.journal(drv.linkRec(rec, it.path)); linked++; step(it.path) }
  }
  let bundled = 0
  const bundles = putBundles(drv, plan, onBundle).then((n) => { bundled = n }, (err) => { errors.push(`sidecars: ${err.message}`) })
  for (const src of [...waiting.keys()]) await link(src)
  const uploads = items.filter((it) => !it.link)
  let next = 0
  await Promise.all([bundles, ...Array.from({ length: Math.min(parallel, uploads.length) }, async () => {
    while (next < uploads.length) { const it = uploads[next++]; await run(it); await link(it.src) }
  })])
  for (const ls of waiting.values()) for (const it of ls) { errors.push(`${it.path}: its photo was not imported`); step(it.path) }
  return { imported: done - errors.length - restored - same - linked, restored, same, linked, bundled, errors, bytes, seconds: (Date.now() - t0) / 1000 }
}

// ---- shells: the plan crosses to the native executor (ios/Drive/Import.swift, android ImportJob.kt) as flat
// items — zip id, entry name and offsets, destination, the sidecar to read, twin hashes, the entry a new version
// supersedes. The executor only inflates, seals, PUTs and journals; every rule stayed here. A borrowed sidecar
// (originalsOf) crosses as is: the shells read `t` and `ll` from it, never a title. Restores are
// journaled now (zero bytes); album links wait in `links` until their photo is on the drive: `resolveLinks`.
const entryRef = ({ name, lho, comp, method, size }) => ({ name, lho, comp, method, size })
export async function nativePlan(drv, plan, items) {
  const uploads = [], links = []
  for (const it of items) {
    if (it.restore) { const { at, ...old } = it.restore.e; await drv.journal({ op: "put", id: it.restore.id, ...old }); continue }
    if (it.link) {
      const p = plan.photos.get(it.src)
      links.push({ path: it.path, from: p.path, size: p.e?.size ?? p.size, ...(p.twins ? { twins: p.twins.map((t) => t.h) } : {}) })
      continue
    }
    const s = it.meta ? null : it.key && plan.sidecar(it)
    const old = plan.byPath.get(it.path)
    uploads.push({
      zip: it.blob.id, ...entryRef(it.e), path: it.path, mtime: it.e.mtime,
      ...(it.meta ? { meta: it.meta } : {}),
      ...(s ? { sidecar: { zip: s.blob.id, ...entryRef(s.e) } } : {}),
      ...(it.twins ? { twins: it.twins.map((t) => t.h) } : {}),
      ...(old ? { old: old.id } : {}),
    })
  }
  return { uploads, links }
}
// A link's source is the year entry at `from` with that size, else a live twin (same bytes under another name).
export function resolveLinks(entries, links) {
  const byPath = new Map(), byH = new Map()
  for (const e of Object.values(entries)) { byPath.set(e.path, e); if (e.h) byH.set(e.h, e) }
  const found = [], left = []
  for (const l of links) {
    const at = byPath.get(l.from)
    const src = (at?.size === l.size && at) || l.twins?.map((h) => byH.get(h)).find(Boolean)
    if (src) found.push({ src, path: l.path })
    else left.push(l)
  }
  return { found, left }
}
