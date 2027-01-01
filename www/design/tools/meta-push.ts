#!/usr/bin/env bun
// Extract photo/video metadata from LOCAL originals (EXIF, QuickTime mvhd) and
// journal it into the drive as batched `op:"meta"` records — same doctrine as `ph`:
// hot fields ride the index (t=taken ms, ll=[lat,lon], cam, w, h), nothing new at boot.
// Local disk is the fast path (no download); entries without a local twin fall back
// to a Range GET of the first 256 KiB (EXIF lives at the front of the JPEG).
//   DRIVE_CODE=<recovery code> [ORIGIN=https://drive.past.app] [PHOTOS=~/DriveData/photos]
//   [GDRIVE=design/tools/data/staging/gdrive] [DRY=1] bun design/tools/meta-push.ts
import { readdir } from "node:fs/promises"
import { join } from "node:path"
// Static import is safe: drive.js reads fetch at call time, and the fetch patch
// below runs before any drive method is invoked.
import { drive } from "../../drive.js"
const ORIGIN = process.env.ORIGIN ?? "https://drive.past.app"
const PHOTOS = process.env.PHOTOS ?? join(process.env.HOME ?? ".", "DriveData/photos")
const GDRIVE = process.env.GDRIVE ?? "design/tools/data/staging/gdrive"
const DRY = !!process.env.DRY
const CODE = process.env.DRIVE_CODE
if (!CODE) throw new Error("DRIVE_CODE required")

const bare = globalThis.fetch.bind(globalThis)
globalThis.fetch = ((input: any, init?: any) => {
  if (typeof input === "string" && input.startsWith("/")) input = ORIGIN + input
  return bare(input, init)
}) as typeof fetch

const IMAGE = /\.jpe?g$/i
const VIDEO = /\.(mov|mp4|m4v)$/i
const HEAD = 262144

// ---- EXIF (JPEG APP1) ----

type Exif = { t?: number; ll?: [number, number]; cam?: string; w?: number; h?: number }

function parseTiff(t: Uint8Array): Exif {
  const le = t[0] === 0x49
  const dv = new DataView(t.buffer, t.byteOffset, t.byteLength)
  const u16 = (p: number) => dv.getUint16(p, le)
  const u32 = (p: number) => dv.getUint32(p, le)
  const rat = (p: number) => u32(p) / (u32(p + 4) || 1)
  const str = (p: number, n: number) => new TextDecoder().decode(t.subarray(p, p + n)).replace(/\0[^]*$/, "").trim()
  const readIFD = (at: number, fn: (tag: number, cnt: number, p: number) => void) => {
    if (!at || at + 2 > t.length) return
    const n = u16(at)
    for (let i = 0; i < n; i++) {
      const e = at + 2 + i * 12
      if (e + 12 > t.length) return
      const tag = u16(e), type = u16(e + 2), cnt = u32(e + 4)
      const sz = ([0, 1, 1, 2, 4, 8, 1, 1, 2, 4, 8, 4, 8][type] || 1) * cnt
      const p = sz <= 4 ? e + 8 : u32(e + 8)
      if (p + sz <= t.length) fn(tag, cnt, p)
    }
  }
  let make = "", model = "", taken = "", orient = 0, exifP = 0, gpsP = 0
  let lat: number | undefined, lon: number | undefined, latR = "", lonR = ""
  const out: Exif = {}
  readIFD(u32(4), (tag, cnt, p) => {
    if (tag === 0x010f) make = str(p, cnt)
    if (tag === 0x0110) model = str(p, cnt)
    if (tag === 0x0112) orient = u16(p)
    if (tag === 0x8769) exifP = u32(p)
    if (tag === 0x8825) gpsP = u32(p)
  })
  readIFD(exifP, (tag, cnt, p) => {
    if (tag === 0x9003) taken = str(p, cnt)
    if (tag === 0xa002) out.w = u32(p) || u16(p)
    if (tag === 0xa003) out.h = u32(p) || u16(p)
  })
  readIFD(gpsP, (tag, cnt, p) => {
    if (tag === 1) latR = str(p, cnt)
    if (tag === 2) lat = rat(p) + rat(p + 8) / 60 + rat(p + 16) / 3600
    if (tag === 3) lonR = str(p, cnt)
    if (tag === 4) lon = rat(p) + rat(p + 8) / 60 + rat(p + 16) / 3600
  })
  const m = taken.match(/^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})/)
  if (m) {
    const ms = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime()
    if (ms > Date.UTC(1980, 0) && ms < Date.now() + 86400e3) out.t = ms
  }
  if (lat && lon && isFinite(lat) && isFinite(lon)) {
    out.ll = [+((latR === "S" ? -lat : lat).toFixed(5)), +((lonR === "W" ? -lon : lon).toFixed(5))]
  }
  if (model) out.cam = model.toLowerCase().includes(make.toLowerCase().split(" ")[0] || "\0") ? model : `${make} ${model}`.trim()
  if (orient >= 5 && out.w && out.h) [out.w, out.h] = [out.h, out.w]
  return out
}

function exifOf(u8: Uint8Array): Exif | null {
  if (u8[0] !== 0xff || u8[1] !== 0xd8) return null
  let o = 2
  while (o + 4 < u8.length) {
    if (u8[o] !== 0xff) return null
    const m = u8[o + 1], len = (u8[o + 2] << 8) | u8[o + 3]
    if (m === 0xe1 && u8[o + 4] === 0x45 && u8[o + 5] === 0x78 && u8[o + 6] === 0x69 && u8[o + 7] === 0x66) {
      try { return parseTiff(u8.subarray(o + 10, o + 2 + len)) } catch { return null }
    }
    if (m === 0xda || m === 0xd9) return null
    o += 2 + len
  }
  return null
}

// ---- QuickTime/MP4 mvhd creation time (seconds since 1904) ----

const QT_EPOCH = 2082844800
function mvhdOf(u8: Uint8Array): number | null {
  for (let i = 0; i + 20 < u8.length; i++) {
    if (u8[i] !== 0x6d || u8[i + 1] !== 0x76 || u8[i + 2] !== 0x68 || u8[i + 3] !== 0x64) continue
    const dv = new DataView(u8.buffer, u8.byteOffset + i)
    const v = dv.getUint8(4)
    const sec = v === 1 ? Number(dv.getBigUint64(8)) : dv.getUint32(8)
    const ms = (sec - QT_EPOCH) * 1000
    if (ms > Date.UTC(1995, 0) && ms < Date.now() + 86400e3) return ms
  }
  return null
}

// ---- walk local sources ----

async function walk(root: string, prefix: string, files: Map<string, string>) {
  let names: any[] = []
  try { names = await readdir(root, { withFileTypes: true, recursive: true }) } catch { return }
  for (const d of names) {
    if (!d.isFile()) continue
    const abs = join(d.parentPath ?? d.path, d.name)
    files.set(prefix + abs.slice(root.length), abs)
  }
}

const local = new Map<string, string>()
await walk(PHOTOS, "/photos", local)
await walk(GDRIVE, "/gdrive", local)
console.log(`local: ${local.size} files (${PHOTOS}, ${GDRIVE})`)

// ---- connect + plan ----

await drive.recover(CODE)
const st = await drive.loadDrive()
const { entries, version } = st
type Job = { id: string; o: string; path: string; abs?: string; video: boolean }
const jobs: Job[] = []
let already = 0
for (const [id, e] of Object.entries(entries) as [string, any][]) {
  const path = e.path || ""
  const video = VIDEO.test(path)
  if (!IMAGE.test(path) && !video) continue
  if (e.t) { already++; continue }
  jobs.push({ id, o: e.o, path, abs: local.get(path), video })
}
const missing = jobs.filter((j) => !j.abs)
console.log(`entries: ${jobs.length} to extract (${already} already have t) — ${jobs.length - missing.length} local, ${missing.length} via Range GET`)

// ---- extract ----

const patches: Record<string, Exif> = {}
let noMeta = 0, errs = 0, ranged = 0
async function headOf(j: Job): Promise<Uint8Array | null> {
  if (j.abs) {
    const f = Bun.file(j.abs)
    if (!j.video) return new Uint8Array(await f.slice(0, HEAD).arrayBuffer())
    const head = new Uint8Array(await f.slice(0, HEAD).arrayBuffer())
    if (mvhdOf(head) != null) return head
    return new Uint8Array(await f.slice(Math.max(0, f.size - HEAD)).arrayBuffer()) // moov at tail
  }
  if (j.video) return null // remote videos: not worth ranged moov hunting
  const url = await drive.sign("GET", `/o/${j.o}`)
  const r = await bare(url, { headers: { range: `bytes=0-${HEAD - 1}` } })
  if (!r.ok) throw new Error(`GET ${r.status}`)
  ranged++
  return new Uint8Array(await r.arrayBuffer())
}

const queue = [...jobs]
await Promise.all(Array.from({ length: 8 }, async () => {
  while (queue.length) {
    const j = queue.pop()!
    try {
      const head = await headOf(j)
      if (!head) { noMeta++; continue }
      if (j.video) {
        const t = mvhdOf(head)
        if (t != null) patches[j.id] = { t }
        else noMeta++
        continue
      }
      // Encrypted remote head: DRV1 sealed — decrypt is drive.get; ranged bytes are
      // ciphertext ONLY for fs/webdav /o/ proxies. S3 presign serves sealed DRV1 too:
      // ranged head must be unsealed before EXIF parse.
      const plain = j.abs ? head : await unsealHead(head)
      const x = plain && exifOf(plain)
      if (x && Object.keys(x).length) patches[j.id] = x
      else noMeta++
    } catch { errs++ }
  }
}))

// DRV1 head: "DRV1" | wrapNonce(12) | wrap(fileKey)(48) | 64KiB AES-GCM chunks.
// Decrypt only the complete chunks present in the ranged head.
async function unsealHead(buf: Uint8Array): Promise<Uint8Array | null> {
  if (new TextDecoder().decode(buf.slice(0, 4)) !== "DRV1") return null
  const mk = await crypto.subtle.importKey("raw", drive.mk, "AES-GCM", false, ["decrypt"])
  const fkRaw = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(4, 16) }, mk, buf.slice(16, 64)))
  const fk = await crypto.subtle.importKey("raw", fkRaw, "AES-GCM", false, ["decrypt"])
  const parts: Uint8Array[] = []
  let o = 64, i = 0
  while (o + 65536 + 16 <= buf.length) {
    const iv = new Uint8Array(12)
    new DataView(iv.buffer).setBigUint64(0, BigInt(i), true)
    parts.push(new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv }, fk, buf.slice(o, o + 65536 + 16))))
    o += 65536 + 16
    i++
  }
  if (!parts.length) return null
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let w = 0
  for (const p of parts) { out.set(p, w); w += p.length }
  return out
}

const n = Object.keys(patches).length
const tally = (f: keyof Exif) => Object.values(patches).filter((p) => p[f] != null).length
console.log(`extracted ${n}: t=${tally("t")} ll=${tally("ll")} cam=${tally("cam")} wh=${tally("w")} | none=${noMeta} errs=${errs} ranged=${ranged}`)

// ---- push: batched meta records, then compact ----

if (DRY) { console.log("DRY: no journal writes"); process.exit(0) }
const ids = Object.keys(patches)
let v = version
for (let i = 0; i < ids.length; i += 64) {
  const m: Record<string, Exif> = {}
  for (const id of ids.slice(i, i + 64)) m[id] = patches[id]
  v = await drive.journal({ op: "meta", m })
  for (const [id, patch] of Object.entries(m)) Object.assign(entries[id], patch)
  if (i % 1024 === 0) console.log(`journal ${i}/${ids.length}`)
}
await drive.compact(st, v)
console.log(`pushed ${ids.length} patches in ${Math.ceil(ids.length / 64)} records, compacted at ${v}`)
