// ISO-BMFF / QuickTime: enough to find a video track's sample table and pick
// keyframes. Offsets in the table are file-absolute plaintext, so a Range GET
// of one sample is a poster without the rest of the file.
// Big-endian as the box tables are; `le` for the EXIF that embed.js reads in either order.
export const u16 = (b, o, le) => (le ? b[o] | (b[o + 1] << 8) : (b[o] << 8) | b[o + 1])
export const u32 = (b, o, le) => (le ? ((b[o] | (b[o + 1] << 8) | (b[o + 2] << 16)) >>> 0) + b[o + 3] * 0x1000000 : (((b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]) >>> 0))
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

function extractMoov(buf) {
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

// ISO 14496-15 Annex E, from an hvcC payload: profile space, profile idc, compatibility flags
// (bit-reversed hex), tier + level, then the constraint bytes without their trailing zeros.
// "hvc1.1.6.L120.B0", never "hvc1.0.1.…": a malformed string is rejected by VideoDecoder. HEIC still images carry
// the same box, hence the export.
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
      samples,
    })
  }
  if (!tracks.length) return null
  const duration = Math.max(...tracks.map((t) => t.duration / t.timescale))
  return { duration, tracks, rotation: tracks.find((t) => t.type === "video")?.rotation ?? 0 }
}

export function concat(parts) {
  const list = parts.flatMap((p) => (p instanceof Uint8Array ? [p] : [Uint8Array.from(p)]))
  const n = list.reduce((s, p) => s + p.length, 0)
  const out = new Uint8Array(n)
  let o = 0
  for (const p of list) { out.set(p, o); o += p.length }
  return out
}
