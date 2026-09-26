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

// A phone held upright: the tkhd matrix says "turn me a quarter". The track reports it, and the init segment
// hands out an identity matrix — the player turns the element, no browser turns the track on its own.
test("a portrait track's rotation is read and its init segment matrix reset", () => {
  const src = handmadeMoov()
  const tkhd = boxes(src, 16)[0] // moov(8) › trak(8) › tkhd
  const matrix = concat([u32(0), u32(0x10000), u32(0), u32(-0x10000 >>> 0), u32(0), u32(0), u32(0), u32(0), u32(0x40000000)])
  const turned = concat([src.subarray(0, tkhd.o + 12 + 20 + 16), matrix, src.subarray(tkhd.o + 12 + 20 + 16 + 36)])
  expect(movie(src).rotation).toBe(0)
  expect(videoTrack(turned).rotation).toBe(90)
  const info = movie(turned)
  expect(info.rotation).toBe(90)
  const init = initSegment(info.tracks)
  const moov = boxes(init)[1]
  const trak = boxes(init, moov.o + moov.hdr, moov.o + moov.size).find((x) => x.type === "trak")
  const out = boxes(init, trak.o + 8, trak.o + trak.size)[0]
  expect([...init.subarray(out.o + 12 + 20 + 16, out.o + 12 + 20 + 16 + 36)]).toEqual([...concat([u32(0x10000), u32(0), u32(0), u32(0), u32(0x10000), u32(0), u32(0), u32(0), u32(0x40000000)])])
})

// What a phone writes: a QuickTime sound entry (version 1, esds inside `wave`) and an hvcC.
// Chromium reads neither shape — the remux must hand it an ISO entry and a legal codec string.
function qtAudioTrak() {
  const asc = new Uint8Array([0x12, 0x10]) // AAC-LC, 44.1 kHz, stereo
  const dsi = concat([new Uint8Array([5, asc.length]), asc])
  const dcd = concat([new Uint8Array([4, 13 + dsi.length, 0x40, 0x15, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), dsi])
  const esds = fullBox("esds", concat([new Uint8Array([3, 3 + dcd.length, 0, 0, 0]), dcd]))
  const wave = box("wave", concat([box("frma", enc.encode("mp4a")), esds]))
  const entry = box("mp4a", concat([
    new Uint8Array(6), new Uint8Array([0, 1]), // reserved, data_reference_index
    new Uint8Array([0, 1]), new Uint8Array([0, 0]), u32(0), // version 1, revision, vendor
    new Uint8Array([0, 2]), new Uint8Array([0, 16]), // channels, sample size
    new Uint8Array([0xff, 0xfe]), new Uint8Array([0, 0]), // compression id, packet size
    u32(44100 * 65536), new Uint8Array(16), // sample rate, the version 1 extras
    wave,
  ]))
  const stsd = fullBox("stsd", concat([u32(1), entry]))
  const stts = fullBox("stts", concat([u32(1), u32(2), u32(1024)]))
  const stsc = fullBox("stsc", concat([u32(1), u32(1), u32(2), u32(1)]))
  const stsz = fullBox("stsz", concat([u32(0), u32(2), u32(40), u32(50)]))
  const stco = fullBox("stco", concat([u32(1), u32(2000)]))
  const mdhd = fullBox("mdhd", concat([u32(0), u32(0), u32(44100), u32(2048), new Uint8Array([0x55, 0xc4, 0, 0])]))
  const hdlr = fullBox("hdlr", concat([u32(0), enc.encode("soun"), new Uint8Array(12)]))
  const mdia = box("mdia", concat([mdhd, hdlr, box("minf", box("stbl", concat([stsd, stts, stsc, stsz, stco])))]))
  const tkhd = fullBox("tkhd", concat([u32(0), u32(0), u32(2), u32(0), u32(2048), new Uint8Array(44)]))
  return box("trak", concat([tkhd, mdia]))
}

const kid = (buf, b, type) => boxes(buf, b.o + b.hdr, b.o + b.size).find((x) => x.type === type)

test("a QuickTime sound track remuxes to an ISO mp4a with a direct esds", () => {
  const track = movie(box("moov", qtAudioTrak())).tracks[0]
  expect(track.type).toBe("audio")
  expect(track.codec).toBe("mp4a.40.2")
  const init = initSegment([track])
  let b = boxes(init)[1] // moov
  for (const type of ["trak", "mdia", "minf", "stbl", "stsd"]) b = kid(init, b, type)
  const entry = boxes(init, b.o + 16, b.o + b.size)[0] // after version/flags and entry_count
  expect(entry.type).toBe("mp4a")
  expect((init[entry.o + 16] << 8) | init[entry.o + 17]).toBe(0) // version 0, not QuickTime's 1
  expect(boxes(init, entry.o + 36, entry.o + entry.size).map((x) => x.type)).toEqual(["esds"])
})

test("an hvcC yields the codec string VideoDecoder and MSE accept", () => {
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

test("an Apple sample entry's trailing terminator atom is left out of the init segment", () => {
  const hvcC = box("hvcC", new Uint8Array([1, 0x01, 0x60, 0, 0, 0, 0xb0, 0, 0, 0, 0, 0, 120, 0, 0, 0, 0xff, 0xf9, 0]))
  const colr = box("colr", concat([enc.encode("nclc"), new Uint8Array([0, 1, 0, 1, 0, 1])]))
  const entry = box("hvc1", concat([new Uint8Array(78), hvcC, colr, new Uint8Array(4)])) // what a phone writes: 4 zero bytes after the last child
  const stsd = fullBox("stsd", concat([u32(1), entry]))
  const stts = fullBox("stts", concat([u32(1), u32(1), u32(1)]))
  const stsc = fullBox("stsc", concat([u32(1), u32(1), u32(1), u32(1)]))
  const stsz = fullBox("stsz", concat([u32(0), u32(1), u32(10)]))
  const stco = fullBox("stco", concat([u32(1), u32(500)]))
  const hdlr = fullBox("hdlr", concat([u32(0), enc.encode("vide"), new Uint8Array(12)]))
  const mdhd = fullBox("mdhd", concat([u32(0), u32(0), u32(600), u32(600), new Uint8Array([0x55, 0xc4, 0, 0])]))
  const mdia = box("mdia", concat([mdhd, hdlr, box("minf", box("stbl", concat([stsd, stts, stsc, stsz, stco])))]))
  const moov = box("moov", box("trak", concat([fullBox("tkhd", concat([u32(0), u32(0), u32(1), u32(0), u32(600), new Uint8Array(44)])), mdia])))
  const init = initSegment([movie(moov).tracks[0]])
  let b = boxes(init)[1] // moov
  for (const type of ["trak", "mdia", "minf", "stbl", "stsd"]) b = kid(init, b, type)
  const out = boxes(init, b.o + 16, b.o + b.size)[0] // after version/flags and entry_count
  expect(out.type).toBe("hvc1")
  const kids = boxes(init, out.o + out.hdr + 78, out.o + out.size)
  expect(kids.map((x) => x.type)).toEqual(["hvcC", "colr"])
  expect(out.size).toBe(8 + 78 + kids.reduce((n, x) => n + x.size, 0)) // nothing left for Chromium's parser to choke on
})

// A phone writes negative composition offsets in a version-0 ctts. Read unsigned, sample 2 lands
// at 7159 seconds and a seek finds no keyframe past the first one — the whole file replays.
test("a negative composition offset in a version-0 ctts still names the keyframe a seek lands on", () => {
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
  expect(sampleAt(track, 0.1)).toBe(2)
})
