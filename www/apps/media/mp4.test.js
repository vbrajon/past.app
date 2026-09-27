import { expect, test } from "bun:test"
import { boxes, movie, pickThumbs, videoTrack } from "./mp4.js"

const enc = new TextEncoder()
function u32(n) { return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255] }
function box(type, data) {
  const payload = data instanceof Uint8Array ? data : concat(data)
  const out = new Uint8Array(8 + payload.length)
  out.set(u32(out.length), 0)
  out.set(enc.encode(type), 4)
  out.set(payload, 8)
  return out
}
function concat(parts) {
  const list = parts.flatMap((p) => (p instanceof Uint8Array ? [p] : [p]))
  const n = list.reduce((s, p) => s + p.length, 0)
  const out = new Uint8Array(n)
  let o = 0
  for (const p of list) { out.set(p, o); o += p.length }
  return out
}

function fullBox(type, rest) { return box(type, concat([new Uint8Array(4), rest])) } // version+flags = 0

test("boxes walk size and type", () => {
  const a = box("ftyp", enc.encode("isom"))
  const b = box("moov", enc.encode("x"))
  const all = concat([a, b])
  const got = boxes(all)
  expect(got.map((x) => x.type)).toEqual(["ftyp", "moov"])
  expect(got[0].size).toBe(a.length)
})

test("a moov buried after garbage is found", () => {
  expect(movie(concat([new Uint8Array([1, 2, 3, 4, 5]), handmadeMoov()])).tracks.length).toBe(1)
})

test("videoTrack reads sample offsets and sync from a handmade stbl", () => {
  // 3 samples: sizes 10,20,30 at chunk offset 1000, all in one chunk. sync 1 and 3.
  const stsd = fullBox("stsd", concat([u32(0), box("avc1", new Uint8Array(78))])) // count 0 — codec optional
  const stts = fullBox("stts", concat([u32(1), u32(3), u32(1)]))
  const stsc = fullBox("stsc", concat([u32(1), u32(1), u32(3), u32(1)]))
  const stsz = fullBox("stsz", concat([u32(0), u32(3), u32(10), u32(20), u32(30)]))
  const stco = fullBox("stco", concat([u32(1), u32(1000)]))
  const stss = fullBox("stss", concat([u32(2), u32(1), u32(3)]))
  const stbl = box("stbl", concat([stsd, stts, stsc, stsz, stco, stss]))
  const minf = box("minf", stbl)
  const hdlr = fullBox("hdlr", concat([u32(0), enc.encode("vide"), new Uint8Array(12)]))
  const mdia = box("mdia", concat([hdlr, minf]))
  const trak = box("trak", mdia)
  const moov = box("moov", trak)
  const track = videoTrack(moov)
  expect(track.samples).toEqual([
    { i: 0, off: 1000, size: 10 },
    { i: 1, off: 1010, size: 20 },
    { i: 2, off: 1030, size: 30 },
  ])
  expect(track.sync).toEqual([0, 2])
  expect(pickThumbs(track, 1)).toEqual([{ i: 0, off: 1000, size: 10 }])
  expect(pickThumbs(track, 2)).toEqual([
    { i: 0, off: 1000, size: 10 },
    { i: 2, off: 1030, size: 30 },
  ])
})

function handmadeMoov() {
  const stsd = fullBox("stsd", concat([u32(0), box("avc1", new Uint8Array(78))]))
  const stts = fullBox("stts", concat([u32(1), u32(3), u32(10)]))
  const stsc = fullBox("stsc", concat([u32(1), u32(1), u32(3), u32(1)]))
  const stsz = fullBox("stsz", concat([u32(0), u32(3), u32(10), u32(20), u32(30)]))
  const stco = fullBox("stco", concat([u32(1), u32(1000)]))
  const stss = fullBox("stss", concat([u32(2), u32(1), u32(3)]))
  const stbl = box("stbl", concat([stsd, stts, stsc, stsz, stco, stss]))
  const mdhd = fullBox("mdhd", concat([u32(0), u32(0), u32(10), u32(30), new Uint8Array([0x55, 0xc4, 0, 0])]))
  const hdlr = fullBox("hdlr", concat([u32(0), enc.encode("vide"), new Uint8Array(12)]))
  const mdia = box("mdia", concat([mdhd, hdlr, box("minf", stbl)]))
  const tkhd = fullBox("tkhd", concat([u32(0), u32(0), u32(1), u32(0), u32(30), new Uint8Array(60)])) // reserved, matrix, width, height
  return box("moov", box("trak", concat([tkhd, mdia])))
}

test("movie timestamps and sync from stts/stss", () => {
  const info = movie(handmadeMoov())
  expect(info.tracks.length).toBe(1)
  const t = info.tracks[0]
  expect(t.type).toBe("video")
  expect(t.timescale).toBe(10)
  expect(t.samples.map((s) => ({ i: s.i, dts: s.dts, dur: s.dur, sync: s.sync }))).toEqual([
    { i: 0, dts: 0, dur: 10, sync: true },
    { i: 1, dts: 10, dur: 10, sync: false },
    { i: 2, dts: 20, dur: 10, sync: true },
  ])
})

// A phone held upright: the tkhd matrix says "turn me a quarter", and the track reports it — the keyframes the strip
// and the thumb decode come out as the sensor saw them, and are turned by it.
test("a portrait track's rotation is read", () => {
  const src = handmadeMoov()
  const tkhd = boxes(src, 16)[0] // moov(8) › trak(8) › tkhd
  const matrix = concat([u32(0), u32(0x10000), u32(0), u32(-0x10000 >>> 0), u32(0), u32(0), u32(0), u32(0), u32(0x40000000)])
  const turned = concat([src.subarray(0, tkhd.o + 12 + 20 + 16), matrix, src.subarray(tkhd.o + 12 + 20 + 16 + 36)])
  expect(movie(src).rotation).toBe(0)
  expect(videoTrack(turned).rotation).toBe(90)
  const info = movie(turned)
  expect(info.rotation).toBe(90)
})

test("an hvcC yields the codec string VideoDecoder accepts", () => {
  const hvcC = box("hvcC", new Uint8Array([1, 0x01, 0x60, 0, 0, 0, 0xb0, 0, 0, 0, 0, 0, 120, 0, 0, 0, 0xff, 0xf9, 0]))
  const stsd = fullBox("stsd", concat([u32(1), box("hvc1", concat([new Uint8Array(78), hvcC]))]))
  const stts = fullBox("stts", concat([u32(1), u32(1), u32(1)]))
  const stsc = fullBox("stsc", concat([u32(1), u32(1), u32(1), u32(1)]))
  const stsz = fullBox("stsz", concat([u32(0), u32(1), u32(10)]))
  const stco = fullBox("stco", concat([u32(1), u32(500)]))
  const hdlr = fullBox("hdlr", concat([u32(0), enc.encode("vide"), new Uint8Array(12)]))
  const mdhd = fullBox("mdhd", concat([u32(0), u32(0), u32(600), u32(600), new Uint8Array([0x55, 0xc4, 0, 0])]))
  const mdia = box("mdia", concat([mdhd, hdlr, box("minf", box("stbl", concat([stsd, stts, stsc, stsz, stco])))]))
  const moov = box("moov", box("trak", concat([fullBox("tkhd", concat([u32(0), u32(0), u32(1), u32(0), u32(600), new Uint8Array(44)])), mdia])))
  expect(movie(moov).tracks[0].codec).toBe("hvc1.1.6.L120.B0")
})

// A phone writes negative composition offsets in a version-0 ctts. Read unsigned, sample 2 would land at 7159 seconds.
test("a negative composition offset in a version-0 ctts reads signed", () => {
  const stsd = fullBox("stsd", concat([u32(1), box("avc1", new Uint8Array(78))]))
  const stts = fullBox("stts", concat([u32(1), u32(3), u32(20)]))
  const ctts = fullBox("ctts", concat([u32(3), u32(1), u32(0), u32(1), u32(-40), u32(1), u32(0)]))
  const stsc = fullBox("stsc", concat([u32(1), u32(1), u32(3), u32(1)]))
  const stsz = fullBox("stsz", concat([u32(0), u32(3), u32(10), u32(20), u32(30)]))
  const stco = fullBox("stco", concat([u32(1), u32(1000)]))
  const stss = fullBox("stss", concat([u32(2), u32(1), u32(3)])) // samples 1 and 3: 0 and 2 here
  const stbl = box("stbl", concat([stsd, stts, ctts, stsc, stsz, stco, stss]))
  const mdhd = fullBox("mdhd", concat([u32(0), u32(0), u32(600), u32(60), new Uint8Array([0x55, 0xc4, 0, 0])]))
  const hdlr = fullBox("hdlr", concat([u32(0), enc.encode("vide"), new Uint8Array(12)]))
  const mdia = box("mdia", concat([mdhd, hdlr, box("minf", stbl)]))
  const moov = box("moov", box("trak", concat([fullBox("tkhd", concat([u32(0), u32(0), u32(1), u32(0), u32(60), new Uint8Array(44)])), mdia])))
  const track = movie(moov).tracks[0]
  expect(track.samples.map((s) => s.cts)).toEqual([0, -20, 40])
})
