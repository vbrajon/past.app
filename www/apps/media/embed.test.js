import { expect, test } from "bun:test"
import { fileMeta } from "./embed.js"

const enc = new TextEncoder()
function concat(parts) {
  const out = new Uint8Array(parts.reduce((s, p) => s + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}
const be32 = (n) => new Uint8Array([(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255])
function box(type, ...parts) {
  const payload = concat(parts)
  return concat([be32(8 + payload.length), enc.encode(type), payload])
}

// A TIFF as a camera writes it: IFD0 with Make, Model and the GPS pointer, then the GPS IFD — the refs inline, the
// degrees, minutes and seconds as three rationals each. `gps`: [ref, [d, m, s×100]] for latitude then longitude.
function tiff(le, make, model, [[latRef, lat], [lonRef, lon]]) {
  const strings = enc.encode(`${make}\0${model}\0`)
  const ifd0 = 8, data = ifd0 + 2 + 3 * 12 + 4, gps = data + strings.length, rats = gps + 2 + 4 * 12 + 4
  const b = new Uint8Array(rats + 48), v = new DataView(b.buffer)
  b.set(enc.encode(le ? "II" : "MM"))
  v.setUint16(2, 42, le); v.setUint32(4, ifd0, le)
  const entry = (at, tag, type, count, value) => { v.setUint16(at, tag, le); v.setUint16(at + 2, type, le); v.setUint32(at + 4, count, le); v.setUint32(at + 8, value, le) }
  v.setUint16(ifd0, 3, le)
  entry(ifd0 + 2, 0x010f, 2, make.length + 1, data)
  entry(ifd0 + 14, 0x0110, 2, model.length + 1, data + make.length + 1)
  entry(ifd0 + 26, 0x8825, 4, 1, gps)
  b.set(strings, data)
  v.setUint16(gps, 4, le)
  for (const [i, [ref, dms]] of [[latRef, lat], [lonRef, lon]].entries()) {
    const at = gps + 2 + i * 24
    entry(at, 1 + i * 2, 2, 2, 0)
    b[at + 8] = ref.charCodeAt(0) // two ASCII bytes fit the value field
    entry(at + 12, 2 + i * 2, 5, 3, rats + i * 24)
    dms.forEach((n, k) => { v.setUint32(rats + i * 24 + k * 8, n, le); v.setUint32(rats + i * 24 + k * 8 + 4, k === 2 ? 100 : 1, le) })
  }
  return b
}
const jpeg = (t) => concat([new Uint8Array([0xff, 0xd8, 0xff, 0xe1]), new Uint8Array([(t.length + 8) >> 8, (t.length + 8) & 255]), enc.encode("Exif\0\0"), t, new Uint8Array([0xff, 0xda, 0, 2])])
// A HEIC's `Exif` item: iinf names item 1 so, iloc places it in mdat; its payload opens on the offset to the TIFF header.
function heic(t) {
  const payload = concat([be32(6), enc.encode("Exif\0\0"), t])
  const ftyp = box("ftyp", enc.encode("heic"), be32(0), enc.encode("mif1heic"))
  const infe = box("infe", new Uint8Array([2, 0, 0, 0, 0, 1, 0, 0]), enc.encode("Exif\0"))
  const iinf = box("iinf", new Uint8Array([0, 0, 0, 0, 0, 1]), infe)
  const iloc = (at) => box("iloc", new Uint8Array([0, 0, 0, 0, 0x44, 0x00, 0, 1, 0, 1, 0, 0, 0, 1]), be32(at), be32(payload.length))
  const meta = (at) => box("meta", new Uint8Array(4), iinf, iloc(at))
  const at = ftyp.length + meta(0).length + 8 // the payload opens mdat
  return concat([ftyp, meta(at), box("mdat", payload)])
}

// The contract the gallery's Source line and the place stand on: a camera's make and model once, a place signed by its
// refs (south and west negative), from a JPEG's APP1 or a HEIC's Exif item, in either byte order. A file that carries
// neither was received; a PNG or a file named so is a screenshot, whatever its bytes.
test("fileMeta: camera and place from a JPEG and a HEIC, received without EXIF, screenshots by kind", () => {
  const sydney = [["S", [33, 51, 426]], ["W", [151, 12, 2635]]], paris = [["N", [48, 51, 1076]], ["E", [2, 26, 2918]]]
  expect(fileMeta("IMG_0001.JPG", jpeg(tiff(false, "Apple", "iPhone 11", sydney)))).toEqual({ shot: "camera", cam: "Apple iPhone 11", ll: [-33.85118, -151.20732] })
  expect(fileMeta("DSC_0001.JPG", jpeg(tiff(true, "NIKON CORPORATION", "NIKON D700", paris)))).toEqual({ shot: "camera", cam: "NIKON D700", ll: [48.85299, 2.44144] })
  expect(fileMeta("IMG_0002.HEIC", heic(tiff(true, "Apple", "iPhone 13 mini", paris)))).toEqual({ shot: "camera", cam: "Apple iPhone 13 mini", ll: [48.85299, 2.44144] })
  expect(fileMeta("IMG-20190824-WA0001.jpg", new Uint8Array([0xff, 0xd8, 0xff, 0xdb, 0, 4, 0, 0, 0xff, 0xda]))).toEqual({ shot: "received" })
  expect(fileMeta("IMG_0447.PNG", null)).toEqual({ shot: "screenshot" })
  expect(fileMeta("Screenshot_2019-07-29-19-18-04.jpg", jpeg(tiff(false, "Apple", "iPhone 11", sydney)))).toEqual({ shot: "screenshot" })
})
