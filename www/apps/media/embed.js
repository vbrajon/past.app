// The thumbnail a camera already wrote inside the file. A phone JPEG carries one in its EXIF
// (IFD1, ~160 px, in the first kilobytes); a HEIC carries one as a `thmb` item of its own, HEVC
// coded like everything else in the container. Reading it costs a Range GET of the head plus,
// for HEIC, the item's extent — 16 to 90 KB instead of the 4 MB original. Same doctrine as
// mp4.js: the file's own tables say where the bytes are, so we never pull what we do not need.
//
// Neither is guaranteed: an exported, edited or screenshot file has none, and half the HEICs in
// the wild store their image as a tile grid with no thumbnail item. Callers fall back.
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
  const q = iloc.o + iloc.hdr + 4, ver = head[iloc.o + iloc.hdr]
  const os = head[q] >> 4, ls = head[q] & 15, bs = head[q + 1] >> 4
  let i = q + 2
  let count
  if (ver < 2) { count = u16(head, i); i += 2 } else { count = u32(head, i); i += 4 }
  const rd = (n, o) => (n === 4 ? u32(head, o) : n === 8 ? u32(head, o) * 4294967296 + u32(head, o + 4) : n === 2 ? u16(head, o) : 0)
  let ranges = null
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
    if (id === item) ranges = list
  }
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
