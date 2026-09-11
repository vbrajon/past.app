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
  if (hvcC) {
    const p = hvcC.o + hvcC.hdr
    const x = buf[p + 1]
    const space = x >> 6, tier = (x >> 5) & 1, idc = x & 0x1f, level = buf[p + 12]
    const prefix = entry.type === "hev1" ? "hev1" : "hvc1"
    return { codec: `${prefix}.${space}.${idc}.${tier ? "H" : "L"}${level}.B0`, description: buf.slice(p, hvcC.o + hvcC.size) }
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
    return { samples, sync: sync || samples.map((s) => s.i), codec: codecOf(src, stsd) }
  }
}

export function pickThumbs(track, n) {
  if (!track?.samples.length) return []
  const sync = track.sync.length ? track.sync : track.samples.map((s) => s.i)
  const idx = n <= 1 ? [sync[0]] : Array.from({ length: n }, (_, i) => sync[Math.round(i * (sync.length - 1) / (n - 1))])
  return [...new Set(idx)].map((i) => track.samples[i]).filter(Boolean)
}
