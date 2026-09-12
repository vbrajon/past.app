import { expect, test } from "bun:test"
import { boxes, extractMoov, initSegment, mediaSegment, movie, pickThumbs, sampleAt, videoTrack } from "./mp4.js"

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

test("extractMoov finds a moov buried after garbage", () => {
  const moov = box("moov", enc.encode("abcd"))
  const buf = concat([new Uint8Array([1, 2, 3, 4, 5]), moov])
  expect([...extractMoov(buf)]).toEqual([...moov])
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
  const tkhd = fullBox("tkhd", concat([u32(0), u32(0), u32(1), u32(0), u32(30), new Uint8Array(44)]))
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
  expect(sampleAt(t, 1.5)).toBe(0)
  expect(sampleAt(t, 2.5)).toBe(2)
})

test("init and media segments are fragmented MP4", () => {
  const t = movie(handmadeMoov()).tracks[0]
  const init = initSegment([t])
  expect(boxes(init).map((b) => b.type)).toEqual(["ftyp", "moov"])
  const moov = boxes(init)[1]
  const kids = boxes(init, moov.o + moov.hdr, moov.o + moov.size).map((b) => b.type)
  expect(kids).toContain("mvex")
  expect(kids).toContain("trak")
  const payload = new Uint8Array(60)
  const seg = mediaSegment(t, t.samples, payload, 1)
  expect(boxes(seg).map((b) => b.type)).toEqual(["moof", "mdat"])
  expect(seg.length).toBeGreaterThan(8 + 60)
})
