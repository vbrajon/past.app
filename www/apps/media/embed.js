// What a camera already wrote inside the file: a thumbnail, its make and model, where it stood. A phone JPEG carries
// them in its EXIF (IFD0, the GPS IFD, IFD1's ~160 px thumbnail, all in the first kilobytes); a HEIC as items of its
// own — an `Exif` item, a `thmb` item HEVC coded like everything else in the container. Reading them costs a Range GET
// of the head plus, for a HEIC thumbnail, the item's extent — 16 to 90 KB instead of the 4 MB original. Same doctrine
// as mp4.js: the file's own tables say where the bytes are, so we never pull what we do not need.
//
// None is guaranteed: an exported, edited, received or screenshot file has none, and half the HEICs in the wild store
// their image as a tile grid with no thumbnail item. Callers fall back.
import { boxes, hevcCodec } from "./mp4.js"

const u16 = (b, o, le) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1])
const u32 = (b, o, le) => (le ? ((b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) >>> 0) + b[o + 3] * 0x1000000 : (((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0))

// EXIF IFD1: the thumbnail's offset and length are two tags of the second IFD, both relative to
// the start of the TIFF header. Orientation lives in IFD0 and applies to the thumbnail too.
export function exifThumb(head) {
  if (head[0] !== 0xff || head[1] !== 0xd8) return null // not a JPEG
  let i = 2
  while (i + 4 <= head.length) {
    if (head[i] !== 0xff) return null
    const marker = head[i + 1], len = u16(head, i + 2)
    if (marker === 0xda || marker === 0xd9) return null // image data: no EXIF before it
    if (marker === 0xe1 && String.fromCharCode(...head.subarray(i + 4, i + 8)) === "Exif") {
      const tiff = i + 10
      const le = head[tiff] === 0x49
      const ifd0 = tiff + u32(head, tiff + 4, le)
      let orientation = 1
      const n0 = u16(head, ifd0, le)
      for (let e = 0; e < n0; e++) {
        const at = ifd0 + 2 + e * 12
        if (u16(head, at, le) === 0x0112) orientation = u16(head, at + 8, le)
      }
      const next = u32(head, ifd0 + 2 + n0 * 12, le)
      if (!next) return null
      const ifd1 = tiff + next
      let off = 0, size = 0
      const n1 = u16(head, ifd1, le)
      for (let e = 0; e < n1; e++) {
        const at = ifd1 + 2 + e * 12
        const tag = u16(head, at, le)
        if (tag === 0x0201) off = u32(head, at + 8, le)
        if (tag === 0x0202) size = u32(head, at + 8, le)
      }
      if (!off || !size || tiff + off + size > head.length) return null
      const bytes = head.subarray(tiff + off, tiff + off + size)
      if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
      return { bytes, orientation }
    }
    i += 2 + len
  }
  return null
}

const kid = (b, box, type) => boxes(b, box.o + box.hdr, box.o + box.size).find((x) => x.type === type)

// HEIF `meta`: iref/thmb names the thumbnail item, iloc says where its bytes are, ipma/ipco gives
// it its own hvcC. Returns the extents to read and the decoder config — the bytes may sit past the
// head, so the caller does the second Range GET.
export function heifThumb(head) {
  const meta = boxes(head, 0, head.length).find((b) => b.type === "meta")
  if (!meta) return null
  const s = meta.o + meta.hdr + 4, e = meta.o + meta.size
  const at = (type) => boxes(head, s, e).find((b) => b.type === type)
  const iref = at("iref"), iloc = at("iloc"), iprp = at("iprp")
  if (!iref || !iloc || !iprp) return null
  let item = null
  for (let i = iref.o + iref.hdr + 4; i + 12 <= iref.o + iref.size;) {
    const size = u32(head, i)
    if (size < 8) break
    if (String.fromCharCode(head[i + 4], head[i + 5], head[i + 6], head[i + 7]) === "thmb" && item === null) item = u16(head, i + 8)
    i += size
  }
  if (item === null) return null
  const ipco = kid(head, iprp, "ipco"), ipma = kid(head, iprp, "ipma")
  if (!ipco || !ipma) return null
  const props = boxes(head, ipco.o + ipco.hdr, ipco.o + ipco.size)
  let hvcC = null, ispe = null
  {
    const p = ipma.o + ipma.hdr, ver = head[p], flags = u32(head, p) & 0xffffff
    let i = p + 4
    const n = u32(head, i)
    i += 4
    for (let k = 0; k < n; k++) {
      const id = ver < 1 ? u16(head, i) : u32(head, i)
      i += ver < 1 ? 2 : 4
      const count = head[i++]
      const idx = []
      for (let j = 0; j < count; j++) {
        if (flags & 1) { idx.push(u16(head, i) & 0x7fff); i += 2 } else { idx.push(head[i] & 0x7f); i++ }
      }
      if (id !== item) continue
      for (const x of idx) {
        const pr = props[x - 1]
        if (pr?.type === "hvcC") hvcC = pr
        if (pr?.type === "ispe") ispe = pr
      }
    }
  }
  if (!hvcC) return null
  const ranges = itemRanges(head, iloc, item)
  if (!ranges?.length) return null
  const c = head.subarray(hvcC.o + hvcC.hdr, hvcC.o + hvcC.size)
  return {
    ranges,
    codec: hevcCodec(c),
    description: c.slice(),
    width: ispe ? u32(head, ispe.o + ispe.hdr + 4) : 0,
    height: ispe ? u32(head, ispe.o + ispe.hdr + 8) : 0,
  }
}

// iloc: an item's extents, [offset in the file, length] — maybe past the head.
function itemRanges(head, iloc, item) {
  const q = iloc.o + iloc.hdr + 4, ver = head[iloc.o + iloc.hdr]
  const os = head[q] >> 4, ls = head[q] & 15, bs = head[q + 1] >> 4
  let i = q + 2
  let count
  if (ver < 2) { count = u16(head, i); i += 2 } else { count = u32(head, i); i += 4 }
  const rd = (n, o) => (n === 4 ? u32(head, o) : n === 8 ? u32(head, o) * 4294967296 + u32(head, o + 4) : n === 2 ? u16(head, o) : 0)
  for (let k = 0; k < count; k++) {
    const id = ver < 2 ? u16(head, i) : u32(head, i)
    i += ver < 2 ? 2 : 4
    if (ver >= 1) i += 2
    i += 2
    const base = rd(bs, i)
    i += bs
    const ec = u16(head, i)
    i += 2
    const list = []
    for (let x = 0; x < ec; x++) { const off = rd(os, i); i += os; const len = rd(ls, i); i += ls; list.push([base + off, len]) }
    if (id === item) return list
  }
  return null
}

// The EXIF's TIFF header: a JPEG's APP1, or a HEIC's `Exif` item (iinf names it, iloc places it; its payload opens on
// the offset to the header). 0 when the head holds none.
function tiffAt(head) {
  if (head[0] === 0xff && head[1] === 0xd8) {
    for (let i = 2; i + 4 <= head.length && head[i] === 0xff; i += 2 + u16(head, i + 2)) {
      if (head[i + 1] === 0xda || head[i + 1] === 0xd9) return 0 // image data: no EXIF before it
      if (head[i + 1] === 0xe1 && String.fromCharCode(...head.subarray(i + 4, i + 8)) === "Exif") return i + 10
    }
    return 0
  }
  const meta = boxes(head, 0, head.length).find((b) => b.type === "meta")
  if (!meta) return 0
  const inside = boxes(head, meta.o + meta.hdr + 4, meta.o + meta.size)
  const iinf = inside.find((b) => b.type === "iinf"), iloc = inside.find((b) => b.type === "iloc")
  if (!iinf || !iloc) return 0
  let item = null
  for (const b of boxes(head, iinf.o + iinf.hdr + (head[iinf.o + iinf.hdr] ? 8 : 6), iinf.o + iinf.size)) {
    const p = b.o + b.hdr, ver = head[p], type = p + (ver < 3 ? 8 : 10) // infe v2: id u16; v3: id u32
    if (b.type === "infe" && ver >= 2 && String.fromCharCode(...head.subarray(type, type + 4)) === "Exif") { item = ver < 3 ? u16(head, p + 4) : u32(head, p + 4); break }
  }
  const at = item === null ? 0 : itemRanges(head, iloc, item)?.[0]?.[0]
  return at && at + 8 <= head.length ? at + 4 + u32(head, at) : 0
}

// IFD0's make and model — the camera, named as the demo's import names it ("Apple iPhone 11", "NIKON D700": the make
// once) — and the GPS IFD's place, from the TIFF header at `tiff` (every offset counts from it).
function tiffTags(head, tiff) {
  const le = head[tiff] === 0x49
  const fits = (o, n) => o + n <= head.length
  const ifd = (at, fn) => {
    if (!at || !fits(at, 2)) return
    for (let e = 0, n = u16(head, at, le); e < n && fits(at + 2 + e * 12, 12); e++) {
      const x = at + 2 + e * 12, cnt = u32(head, x + 4, le)
      const size = ([0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8][u16(head, x + 2, le)] || 1) * cnt
      const p = size <= 4 ? x + 8 : tiff + u32(head, x + 8, le)
      if (fits(p, size)) fn(u16(head, x, le), cnt, p)
    }
  }
  const str = (p, n) => new TextDecoder().decode(head.subarray(p, p + n)).replace(/\0[^]*$/, "").trim()
  const deg = (p) => [0, 8, 16].reduce((s, o, i) => s + u32(head, p + o, le) / (u32(head, p + o + 4, le) || 1) / 60 ** i, 0) // three rationals: ° ′ ″
  let make = "", model = "", gps = 0, lat = 0, lon = 0, south = false, west = false
  ifd(tiff + u32(head, tiff + 4, le), (tag, cnt, p) => {
    if (tag === 0x010f) make = str(p, cnt)
    if (tag === 0x0110) model = str(p, cnt)
    if (tag === 0x8825) gps = tiff + u32(head, p, le)
  })
  ifd(gps, (tag, cnt, p) => {
    if (tag === 1) south = head[p] === 0x53
    if (tag === 2) lat = deg(p)
    if (tag === 3) west = head[p] === 0x57
    if (tag === 4) lon = deg(p)
  })
  const out = {}
  if (make || model) out.cam = !make ? model : !model ? make : model.toLowerCase().startsWith(make.split(" ")[0].toLowerCase()) ? model : `${make} ${model}`
  if ((lat || lon) && Number.isFinite(lat + lon)) out.ll = [+(south ? -lat : lat).toFixed(5), +(west ? -lon : lon).toFixed(5)]
  return out
}

// How the picture was made, from its name and its head: a camera (it wrote its make and model), a screenshot (a PNG,
// or named so), else received — a messaging app strips what the camera wrote. With the camera and the place, when written.
export function fileMeta(name, head) {
  if (/\.png$/i.test(name) || /^screenshot/i.test(name)) return { shot: "screenshot" }
  const tiff = head ? tiffAt(head) : 0
  const tags = tiff && (head[tiff] === 0x49 || head[tiff] === 0x4d) ? tiffTags(head, tiff) : {}
  return { shot: tags.cam ? "camera" : "received", ...tags }
}
