// ISO-BMFF / QuickTime: enough to find a video track's sample table and pick
// keyframes. Offsets in the table are file-absolute plaintext, so a Range GET
// of one sample is a poster without the rest of the file.
const u32 = (b, o) => ((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0
const u16 = (b, o) => (b[o] << 8) | b[o + 1]
const fourcc = (b, o) => String.fromCharCode(b[o], b[o + 1], b[o + 2], b[o + 3])
const CONTAINERS = new Set(["moov", "trak", "mdia", "minf", "stbl", "edts", "udta", "dinf", "mvex"])

export function boxes(buf, start = 0, end = buf.length) {
  const out = []
  let i = start
  while (i + 8 <= end) {
    let size = u32(buf, i), hdr = 8
    const type = fourcc(buf, i + 4)
    if (size === 1) {
      if (i + 16 > end) break
      const hi = u32(buf, i + 8), lo = u32(buf, i + 12)
      size = hi * 0x100000000 + lo
      hdr = 16
    } else if (size === 0) size = end - i
    if (size < hdr) break
    if (i + size > end) { out.push({ type, o: i, size: end - i, hdr }); break }
    out.push({ type, o: i, size, hdr })
    i += size
  }
  return out
}

function find(buf, type, start = 0, end = buf.length) {
  for (const b of boxes(buf, start, end)) {
    if (b.type === type) return b
    if (CONTAINERS.has(b.type)) {
      const inner = find(buf, type, b.o + b.hdr, b.o + b.size)
      if (inner) return inner
    }
  }
}

export function extractMoov(buf) {
  for (let i = 4; i + 4 <= buf.length; i++) {
    if (buf[i] !== 0x6d || buf[i + 1] !== 0x6f || buf[i + 2] !== 0x6f || buf[i + 3] !== 0x76) continue
    const o = i - 4
    if (o < 0) continue
    const size = u32(buf, o)
    if (size >= 8 && o + size <= buf.length) return buf.subarray(o, o + size)
  }
}

function payload(buf, b) { return [b.o + b.hdr, b.o + b.size] }

function stsz(buf, stbl) {
  const b = find(buf, "stsz", ...payload(buf, stbl))
  if (!b) return []
  const p = b.o + b.hdr
  const def = u32(buf, p + 4), n = u32(buf, p + 8)
  if (def) return Array(n).fill(def)
  const out = []
  for (let i = 0; i < n; i++) out.push(u32(buf, p + 12 + i * 4))
  return out
}

function chunkOff(buf, stbl) {
  const co64 = find(buf, "co64", ...payload(buf, stbl))
  const b = co64 || find(buf, "stco", ...payload(buf, stbl))
  if (!b) return []
  const p = b.o + b.hdr, n = u32(buf, p + 4), out = []
  if (co64) for (let i = 0; i < n; i++) out.push(u32(buf, p + 8 + i * 8) * 0x100000000 + u32(buf, p + 12 + i * 8))
  else for (let i = 0; i < n; i++) out.push(u32(buf, p + 8 + i * 4))
  return out
}

function stsc(buf, stbl) {
  const b = find(buf, "stsc", ...payload(buf, stbl))
  if (!b) return []
  const p = b.o + b.hdr, n = u32(buf, p + 4), out = []
  for (let i = 0; i < n; i++) {
    const o = p + 8 + i * 12
    out.push({ first: u32(buf, o), per: u32(buf, o + 4) })
  }
  return out
}

function stss(buf, stbl) {
  const b = find(buf, "stss", ...payload(buf, stbl))
  if (!b) return null
  const p = b.o + b.hdr, n = u32(buf, p + 4), out = []
  for (let i = 0; i < n; i++) out.push(u32(buf, p + 8 + i * 4) - 1)
  return out
}

function samplesOf(buf, stbl) {
  const sizes = stsz(buf, stbl), offs = chunkOff(buf, stbl), sc = stsc(buf, stbl)
  const samples = []
  let si = 0
  for (let i = 0; i < sc.length; i++) {
    const last = i + 1 < sc.length ? sc[i + 1].first : offs.length + 1
    for (let chunk = sc[i].first; chunk < last; chunk++) {
      let o = offs[chunk - 1]
      if (o == null) return samples
      for (let s = 0; s < sc[i].per && si < sizes.length; s++, si++) {
        samples.push({ i: si, off: o, size: sizes[si] })
        o += sizes[si]
      }
    }
  }
  return samples
}

function hex2(n) { return n.toString(16).padStart(2, "0") }

// A phone writes QuickTime sound entries: version 1, with the esds tucked inside a `wave` atom.
// Chromium's MP4 parser only reads the ISO shape, so the remux rebuilds the entry from these.
function soundOf(buf, stsd) {
  const [a, z] = payload(buf, stsd)
  const entry = boxes(buf, a + 8, z)[0]
  if (!entry || (entry.type !== "mp4a" && entry.type !== "enca")) return null
  const ver = u16(buf, entry.o + 16)
  const at = entry.o + 36 + (ver === 1 ? 16 : ver === 2 ? 36 : 0)
  let esds = null
  for (const k of boxes(buf, at, entry.o + entry.size)) {
    if (k.type === "esds") esds = k
    else if (k.type === "wave") esds = boxes(buf, k.o + k.hdr, k.o + k.size).find((x) => x.type === "esds") ?? esds
  }
  return { channels: u16(buf, entry.o + 24), bits: u16(buf, entry.o + 26), rate: u16(buf, entry.o + 32), esds: esds && buf.slice(esds.o, esds.o + esds.size) }
}

// AudioSpecificConfig, first byte: the AAC object type the codec string names.
function aacObjectType(esds) {
  if (!esds) return 2
  const bytes = esds.subarray(12)
  for (let i = 0; i + 2 < bytes.length; i++) {
    if (bytes[i] !== 5) continue // DecoderSpecificInfo
    let j = i + 1, n = 0
    for (;;) { n = (n << 7) | (bytes[j] & 0x7f); if (!(bytes[j++] & 0x80) || j >= bytes.length) break }
    if (j < bytes.length) return bytes[j] >> 3
  }
  return 2
}

// ISO 14496-15 Annex E, from an hvcC payload: profile space, profile idc, compatibility flags
// (bit-reversed hex), tier + level, then the constraint bytes without their trailing zeros.
// "hvc1.1.6.L120.B0", never "hvc1.0.1.…": a malformed string is rejected by VideoDecoder and MSE
// alike. HEIC still images carry the same box, hence the export.
export function hevcCodec(c, prefix = "hvc1") {
  const x = c[1]
  const space = ["", "A", "B", "C"][x >> 6]
  const tier = (x >> 5) & 1 ? "H" : "L"
  let compat = 0
  for (let i = 0; i < 32; i++) compat = ((compat << 1) | ((u32(c, 2) >>> i) & 1)) >>> 0
  const cons = []
  for (let i = 11; i >= 6; i--) if (cons.length || c[i]) cons.unshift(hex2(c[i]).toUpperCase())
  return [`${prefix}.${space}${x & 0x1f}`, compat.toString(16), `${tier}${c[12]}`, ...cons].join(".")
}

function codecOf(buf, stsd) {
  if (!stsd) return null
  const [a, z] = payload(buf, stsd)
  const entry = boxes(buf, a + 8, z)[0]
  if (!entry) return null
  const kids = boxes(buf, entry.o + 86, entry.o + entry.size)
  const avcC = kids.find((k) => k.type === "avcC") || find(buf, "avcC", entry.o, entry.o + entry.size)
  const hvcC = kids.find((k) => k.type === "hvcC") || find(buf, "hvcC", entry.o, entry.o + entry.size)
  if (avcC) {
    const p = avcC.o + avcC.hdr
    return { codec: `avc1.${hex2(buf[p + 1])}${hex2(buf[p + 2])}${hex2(buf[p + 3])}`, description: buf.slice(p, avcC.o + avcC.size) }
  }
  if (hvcC) return { codec: hevcCodec(buf.subarray(hvcC.o + hvcC.hdr, hvcC.o + hvcC.size), entry.type === "hev1" ? "hev1" : "hvc1"), description: buf.slice(hvcC.o + hvcC.hdr, hvcC.o + hvcC.size) }
  if (entry.type === "mp4a" || entry.type === "enca") {
    const sound = soundOf(buf, stsd)
    return { codec: `mp4a.40.${aacObjectType(sound?.esds)}`, sound }
  }
  return { codec: entry.type }
}
export function videoTrack(buf) {
  let src = buf
  let moov = fourcc(buf, 4) === "moov" ? boxes(buf)[0] : find(buf, "moov")
  if (!moov) {
    const slice = extractMoov(buf)
    if (!slice) return null
    src = slice
    moov = boxes(slice)[0]
  }
  if (!moov) return null
  for (const trak of boxes(src, moov.o + moov.hdr, moov.o + moov.size).filter((b) => b.type === "trak")) {
    const mdia = find(src, "mdia", trak.o, trak.o + trak.size)
    if (!mdia) continue
    const hdlr = find(src, "hdlr", mdia.o, mdia.o + mdia.size)
    if (!hdlr || fourcc(src, hdlr.o + hdlr.hdr + 8) !== "vide") continue
    const stbl = find(src, "stbl", mdia.o, mdia.o + mdia.size)
    if (!stbl) continue
    const samples = samplesOf(src, stbl)
    const sync = stss(src, stbl)
    const stsd = find(src, "stsd", stbl.o, stbl.o + stbl.size)
    return { samples, sync: sync || samples.map((s) => s.i), codec: codecOf(src, stsd), rotation: tkhd(src, trak).rotation }
  }
}

export function pickThumbs(track, n) {
  if (!track?.samples.length) return []
  const sync = track.sync.length ? track.sync : track.samples.map((s) => s.i)
  const idx = n <= 1 ? [sync[0]] : Array.from({ length: n }, (_, i) => sync[Math.round(i * (sync.length - 1) / (n - 1))])
  return [...new Set(idx)].map((i) => track.samples[i]).filter(Boolean)
}

function full(buf, b) { return b.o + b.hdr + 4 } // after version+flags

function stts(buf, stbl, n) {
  const b = find(buf, "stts", ...payload(buf, stbl))
  const out = Array(n).fill(1)
  if (!b) return out
  const p = full(buf, b), count = u32(buf, p)
  let i = 0
  for (let e = 0; e < count && i < n; e++) {
    const c = u32(buf, p + 4 + e * 8), d = u32(buf, p + 8 + e * 8)
    for (let k = 0; k < c && i < n; k++) out[i++] = d
  }
  return out
}

// Composition offsets. Version 0 calls them unsigned, and a phone writes negative ones in it
// anyway: read signed always — no real offset comes near 2^31 ticks, so this can only fix a
// reading. Unsigned turns a −40 into 4.29e9, which sends every seek back to the first sample.
function ctts(buf, stbl, n) {
  const b = find(buf, "ctts", ...payload(buf, stbl))
  const out = Array(n).fill(0)
  if (!b) return out
  const p = full(buf, b), count = u32(buf, p)
  let i = 0
  for (let e = 0; e < count && i < n; e++) {
    const c = u32(buf, p + 4 + e * 8)
    const d = i32(buf, p + 8 + e * 8)
    for (let k = 0; k < c && i < n; k++) out[i++] = d
  }
  return out
}

const i32 = (b, o) => (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]

function mdhd(buf, mdia) {
  const b = find(buf, "mdhd", ...payload(buf, mdia))
  if (!b) return { timescale: 1, duration: 0 }
  const ver = buf[b.o + b.hdr], p = full(buf, b)
  if (ver === 1) return { timescale: u32(buf, p + 16), duration: u32(buf, p + 20) * 0x100000000 + u32(buf, p + 24) }
  return { timescale: u32(buf, p + 8), duration: u32(buf, p + 12) }
}

// tkhd: the track id and the display matrix as the quarter turn it means (0, 90, 180, 270) — a phone held
// upright records a landscape sensor and says "turn me". Row-vector form, [x' y'] = [x y]·[[a b] [c d]], the
// same shape as CSS matrix(a, b, c, d): atan2(b, a) is the angle rotate() applies.
function tkhd(buf, trak) {
  const b = find(buf, "tkhd", ...payload(buf, trak))
  if (!b) return { id: 1, rotation: 0 }
  const ver = buf[b.o + b.hdr], p = full(buf, b)
  const m = p + (ver === 1 ? 32 : 20) + 16
  const deg = m + 8 <= b.o + b.size ? Math.round((Math.atan2(u32(buf, m + 4) | 0, u32(buf, m) | 0) * 180) / Math.PI) : 0
  return { id: u32(buf, p + (ver === 1 ? 16 : 8)), rotation: [90, 180, -90].includes(deg) ? (deg + 360) % 360 : 0 }
}

function timedSamples(buf, stbl) {
  const samples = samplesOf(buf, stbl)
  const durs = stts(buf, stbl, samples.length)
  const offs = ctts(buf, stbl, samples.length)
  const sync = stss(buf, stbl)
  const keys = sync ? new Set(sync) : null
  let dts = 0
  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]
    s.dur = durs[i]
    s.dts = dts
    s.cts = dts + offs[i]
    s.sync = keys ? keys.has(i) : true
    dts += durs[i]
  }
  return samples
}

// Every audio and video track with a sample table. Offsets stay file-absolute.
export function movie(buf) {
  let src = buf
  let moov = fourcc(buf, 4) === "moov" ? boxes(buf)[0] : find(buf, "moov")
  if (!moov) {
    const slice = extractMoov(buf)
    if (!slice) return null
    src = slice
    moov = boxes(slice)[0]
  }
  if (!moov) return null
  const tracks = []
  for (const trak of boxes(src, moov.o + moov.hdr, moov.o + moov.size).filter((b) => b.type === "trak")) {
    const mdia = find(src, "mdia", trak.o, trak.o + trak.size)
    if (!mdia) continue
    const hdlr = find(src, "hdlr", mdia.o, mdia.o + mdia.size)
    const kind = hdlr ? fourcc(src, hdlr.o + hdlr.hdr + 8) : ""
    const type = kind === "vide" ? "video" : kind === "soun" ? "audio" : null
    if (!type) continue
    const stbl = find(src, "stbl", mdia.o, mdia.o + mdia.size)
    if (!stbl) continue
    const samples = timedSamples(src, stbl)
    if (!samples.length) continue
    const stsd = find(src, "stsd", stbl.o, stbl.o + stbl.size)
    const codec = codecOf(src, stsd)
    const media = mdhd(src, mdia)
    tracks.push({
      ...tkhd(src, trak),
      type,
      timescale: media.timescale,
      duration: media.duration || (samples.at(-1).dts + samples.at(-1).dur),
      codec: codec?.codec,
      description: codec?.description,
      sound: codec?.sound,
      samples,
      stsd,
      trak,
      mdia,
      src,
    })
  }
  if (!tracks.length) return null
  const duration = Math.max(...tracks.map((t) => t.duration / t.timescale))
  return { duration, tracks, src, rotation: tracks.find((t) => t.type === "video")?.rotation ?? 0 }
}

const enc = new TextEncoder()
function u32b(n) { return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255] }
function u16b(n) { return [(n >>> 8) & 255, n & 255] }
export function concat(parts) {
  const list = parts.flatMap((p) => (p instanceof Uint8Array ? [p] : [Uint8Array.from(p)]))
  const n = list.reduce((s, p) => s + p.length, 0)
  const out = new Uint8Array(n)
  let o = 0
  for (const p of list) { out.set(p, o); o += p.length }
  return out
}
function box(type, data) {
  const payload = data instanceof Uint8Array ? data : concat(data)
  const out = new Uint8Array(8 + payload.length)
  out.set(u32b(out.length), 0)
  out.set(enc.encode(type), 4)
  out.set(payload, 8)
  return out
}
function fullBox(type, flags, data) {
  return box(type, concat([new Uint8Array([0, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), data]))
}
function fullBoxVer(type, ver, flags, data) {
  return box(type, concat([new Uint8Array([ver, (flags >> 16) & 255, (flags >> 8) & 255, flags & 255]), data]))
}

function emptyTable(type, extra = []) {
  return fullBox(type, 0, concat([u32b(0), extra]))
}


function slice(buf, b) { return b ? buf.subarray(b.o, b.o + b.size) : null }

// An ISO `mp4a` entry from the source values: version 0, esds as a direct child, whatever
// shape the file used.
function soundStsd(sound) {
  const entry = box("mp4a", concat([
    new Uint8Array(6), u16b(1), // reserved, data_reference_index
    new Uint8Array(8), // version, revision, vendor
    u16b(sound.channels || 2), u16b(sound.bits || 16),
    u16b(0), u16b(0), // pre_defined, reserved
    u32b((sound.rate || 44100) * 65536),
    sound.esds,
  ]))
  return fullBox("stsd", 0, concat([u32b(1), entry]))
}

// A phone's visual sample entry ends with QuickTime's 4-byte terminator atom, and Chromium's
// parser reads a sample entry's children to its last byte: that remainder fails the whole
// append. The entry is re-emitted from the boxes that do parse (hvcC/avcC, colr, clap…).
function videoStsd(track) {
  const src = track.src
  const [a, z] = payload(src, track.stsd)
  const entry = boxes(src, a + 8, z)[0]
  if (!entry) return null
  const head = src.subarray(entry.o + entry.hdr, entry.o + entry.hdr + 78) // VisualSampleEntry: reserved, dimensions, resolution, compressorname, depth
  const kids = boxes(src, entry.o + entry.hdr + 78, entry.o + entry.size).map((k) => src.subarray(k.o, k.o + k.size))
  return fullBox("stsd", 0, concat([u32b(1), box(entry.type, concat([head, ...kids]))]))
}

function minfOf(track) {
  const stsd = (track.type === "audio" ? track.sound?.esds && soundStsd(track.sound) : videoStsd(track)) || slice(track.src, track.stsd) || emptyTable("stsd")
  const stbl = box("stbl", concat([stsd, emptyTable("stts"), emptyTable("stsc"), fullBox("stsz", 0, concat([u32b(0), u32b(0)])), emptyTable("stco")]))
  const kind = track.type === "video" ? box("vmhd", concat([new Uint8Array([0, 0, 0, 1]), new Uint8Array(8)])) : box("smhd", concat([new Uint8Array(4), new Uint8Array(4)]))
  const dref = fullBox("dref", 0, concat([u32b(1), box("url ", new Uint8Array([0, 0, 0, 1]))]))
  return box("minf", concat([kind, box("dinf", dref), stbl]))
}

function mdiaOf(track) {
  const src = track.src, mdia = track.mdia
  const mdhdBox = slice(src, find(src, "mdhd", mdia.o, mdia.o + mdia.size)) || fullBox("mdhd", 0, concat([u32b(0), u32b(0), u32b(track.timescale), u32b(0), u16b(0x55c4), u16b(0)]))
  const hdlr = slice(src, find(src, "hdlr", mdia.o, mdia.o + mdia.size)) || fullBox("hdlr", 0, concat([u32b(0), enc.encode(track.type === "video" ? "vide" : "soun"), new Uint8Array(12)]))
  return box("mdia", concat([mdhdBox, hdlr, minfOf(track)]))
}

// The identity matrix of an mvhd or tkhd: three 16.16 rows, the last 2.30.
const IDENTITY = concat([u32b(0x10000), u32b(0), u32b(0), u32b(0), u32b(0x10000), u32b(0), u32b(0), u32b(0), u32b(0x40000000)])

// The source tkhd with its matrix reset: Chrome turns a track by its matrix, WebKit's MediaSource does not,
// so no browser gets to — the player turns the element by the track's `rotation` (video.js, app.css).
function tkhdOf(track) {
  const src = track.src, trak = track.trak
  const b = find(src, "tkhd", trak.o, trak.o + trak.size)
  if (b) {
    const tkhd = src.slice(b.o, b.o + b.size)
    const at = b.hdr + 4 + (tkhd[b.hdr] === 1 ? 32 : 20) + 16
    if (at + IDENTITY.length <= tkhd.length) tkhd.set(IDENTITY, at)
    return tkhd
  }
  return fullBox("tkhd", 3, concat([u32b(0), u32b(0), u32b(track.id), u32b(0), u32b(0), new Uint8Array(8), u16b(0), u16b(0), u16b(track.type === "audio" ? 0x0100 : 0), u16b(0), IDENTITY, u32b(0), u32b(0)]))
}

export function initSegment(tracks) {
  const next = Math.max(...tracks.map((t) => t.id)) + 1
  const mvhd = fullBox("mvhd", 0, concat([u32b(0), u32b(0), u32b(1000), u32b(0), u32b(0x10000), u16b(0x0100), u16b(0), new Uint8Array(8), IDENTITY, new Uint8Array(24), u32b(next)]))
  const traks = tracks.map((t) => box("trak", concat([tkhdOf(t), mdiaOf(t)])))
  const trex = tracks.map((t) => fullBox("trex", 0, concat([u32b(t.id), u32b(1), u32b(0), u32b(0), u32b(0)])))
  const moov = box("moov", concat([mvhd, ...traks, box("mvex", concat(trex))]))
  const ftyp = box("ftyp", concat([enc.encode("isom"), u32b(0), enc.encode("isom"), enc.encode("iso5"), enc.encode("iso6"), enc.encode("mp41")]))
  return concat([ftyp, moov])
}

export function mediaSegment(track, samples, payload, seq) {
  const flags = 0x000001 | 0x000100 | 0x000200 | 0x000400 | 0x000800 // offset, duration, size, flags, cto
  const trunBody = [u32b(samples.length), u32b(0)] // data_offset patched after moof size is known
  for (const s of samples) {
    trunBody.push(u32b(s.dur), u32b(s.size), u32b(s.sync ? 0x02000000 : 0x01010000), u32b(s.cts - s.dts))
  }
  const tfhd = fullBox("tfhd", 0x020000, u32b(track.id))
  const dts = samples[0].dts
  const tfdt = fullBoxVer("tfdt", 1, 0, concat([u32b(Math.floor(dts / 0x100000000)), u32b(dts >>> 0)]))
  const trun = fullBoxVer("trun", 1, flags, concat(trunBody))
  const traf = box("traf", concat([tfhd, tfdt, trun]))
  const mfhd = fullBox("mfhd", 0, u32b(seq))
  const moof = box("moof", concat([mfhd, traf]))
  const dataOffset = moof.length + 8
  moof[moof.length - trun.length + 16] = (dataOffset >>> 24) & 255
  moof[moof.length - trun.length + 17] = (dataOffset >>> 16) & 255
  moof[moof.length - trun.length + 18] = (dataOffset >>> 8) & 255
  moof[moof.length - trun.length + 19] = dataOffset & 255
  return concat([moof, box("mdat", payload)])
}

// Where playback can start for a time: the last sync sample shown at or before it (any sample,
// for audio). Composition order dips back and forth around B-frames, so the scan never stops
// at the first sample that overshoots.
export function sampleAt(track, time) {
  const ticks = time * track.timescale
  let at = 0
  for (const s of track.samples) {
    if (s.cts > ticks) continue
    if (track.type !== "video" || s.sync) at = s.i
  }
  return at
}
