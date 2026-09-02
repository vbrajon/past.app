// Google Takeout importer — engine only, UI in importer.html.
// Zips are read locally (Blob random access), never uploaded raw: central
// directory (+zip64) → per-entry inflate (DecompressionStream) → DRV1 seal
// (chunks accumulated as Blob parts, never one big buffer) → PUT + journal.
// Resume is the drive itself: an entry whose path+size already exists is skipped,
// so re-selecting the same zips after a crash continues where it stopped.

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

// ---- takeout layout → drive paths (same roots as the initial ingest) ----
// Photo .json sidecars are skipped; Drive can hold real .json files, kept there.
export function destPath(name) {
  if (name.endsWith("/")) return null
  const p = name.replace(/^Takeout\//, "")
  if (p.startsWith("Google Photos/")) return /\.json$/i.test(p) ? null : `/photos/${p.slice(14)}`
  if (p.startsWith("Drive/")) return `/gdrive/${p.slice(6)}`
  return `/takeout/${p}`
}

// ---- DRV1 seal from a stream: sealed 64 KiB chunks become Blob parts, so a
// multi-GB video never lives in memory (browsers spill big Blobs to disk) ----
async function sealStream(drv, stream) {
  const ctx = await drv.beginSeal()
  const parts = [ctx.header]
  const reader = stream.getReader()
  let buf = new Uint8Array(drv.CHUNK), fill = 0, size = 0
  for (;;) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.length
    for (let o = 0; o < value.length;) {
      if (fill === drv.CHUNK) { // full and more data exists → non-final
        parts.push(await drv.sealChunk(ctx, buf, false))
        buf = new Uint8Array(drv.CHUNK)
        fill = 0
      }
      const n = Math.min(drv.CHUNK - fill, value.length - o)
      buf.set(value.subarray(o, o + n), fill)
      fill += n
      o += n
    }
  }
  parts.push(await drv.sealChunk(ctx, buf.subarray(0, fill), true))
  return { sealed: new Blob(parts), size }
}

// ---- import: plan from central directories, skip present paths, pool uploads ----
export async function importTakeout(drv, blobs, { parallel = 4, onProgress = () => {} } = {}) {
  const st = await drv.loadDrive()
  const { entries, version } = st
  const byPath = new Map(Object.entries(entries).map(([id, e]) => [e.path, { id, size: e.size }]))
  const plan = []
  for (const blob of blobs) {
    for (const e of await zipList(blob)) {
      const path = destPath(e.name)
      if (path) plan.push({ blob, e, path })
    }
  }
  const todo = plan.filter(({ e, path }) => byPath.get(path)?.size !== e.size)
  const skipped = plan.length - todo.length
  const own = new Map() // journal key → record: compaction re-reads nothing we wrote
  const errors = []
  let done = 0, bytes = 0
  const t0 = Date.now()
  const run = async ({ blob, e, path }) => {
    try {
      const { sealed, size } = await sealStream(drv, await zipStream(blob, e))
      const id = drv.randId()
      const r = await drv.xfer("PUT", `/o/${id}`, sealed)
      if (!r.ok) throw new Error(`PUT: ${r.status}`)
      const old = byPath.get(path)
      if (old) own.set(await drv.journal({ op: "rm", id: old.id }), { op: "rm", id: old.id })
      const rec = { op: "put", id, path, size, mtime: e.mtime }
      own.set(await drv.journal(rec), rec)
      byPath.set(path, { id, size })
      bytes += size
    } catch (err) {
      errors.push(`${e.name}: ${err.message}`)
    }
    done++
    onProgress({ done, total: todo.length, skipped, bytes, errors, name: e.name })
  }
  let next = 0
  await Promise.all(Array.from({ length: Math.min(parallel, todo.length) }, async () => {
    while (next < todo.length) await run(todo[next++])
  }))
  // Compact so the next app boot replays nothing: store LIST names the delta,
  // own records are the bytes we just journaled — store truth, near-zero refetch.
  if (own.size >= 50) {
    const keys = (await drv.ls("/j", version ? `/j/${version}` : "")).map((o) => o.path.slice(3)).filter((k) => k > version).sort()
    let v = version
    for (const k of keys) {
      drv.apply(st, own.get(k) ?? JSON.parse(new TextDecoder().decode(await drv.get(`/j/${k}`))), Number(k.split("-")[0]) || 0)
      v = k
    }
    await drv.compact(st, v).catch(() => {})
  }
  return { imported: done - errors.length, skipped, errors, bytes, seconds: (Date.now() - t0) / 1000 }
}
