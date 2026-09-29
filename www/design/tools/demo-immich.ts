// Fill the demo drive from the public Immich demo (demo.immich.app, ~33k assets, 20 GB): originals + 250px
// thumbs → /Photos/<year>/…, journaled like an upload, with the metadata Immich extracted (camera, lens,
// exposure, place, time zone, duration) on the record — what the Photos filters run on.
//   bun design/tools/demo.ts &                               the local demo authorizer on design/tools/data/demo
//   ORIGIN=… bun design/tools/demo-immich.ts [photos=300] [videos=0]
//   bun design/tools/demo-push.ts                            then mirror design/tools/data/demo onto the hosted demo
// Or ORIGIN = a `past serve` on the hosted demo's Storage Box: the bytes stream straight there, no local copy.
// Resume-safe: assets already in the drive (by path) are skipped. The pick spreads over year × camera × country
// so the filters have something to bite on, rather than taking the newest (all Pixel, all one trip).
import { CODE } from "./demo"
import { drive } from "../../drive.js"
import { placeAt } from "../../apps/media/places.js"

const ORIGIN = process.env.ORIGIN ?? "http://127.0.0.1:8091"
const IMMICH = "https://demo.immich.app"
const PHOTOS = Number(process.argv[2] ?? 300)
const VIDEOS = Number(process.argv[3] ?? 0)
const PARALLEL = 3

type Exif = { make?: string; model?: string; lensModel?: string; fNumber?: number; focalLength?: number; iso?: number; exposureTime?: string; latitude?: number; longitude?: number; city?: string; state?: string; country?: string; dateTimeOriginal?: string; timeZone?: string; description?: string; exifImageWidth?: number; exifImageHeight?: number; fileSizeInByte?: number }
type Asset = { id: string; type: "IMAGE" | "VIDEO"; originalFileName: string; fileCreatedAt: string; duration?: string | number; width?: number; height?: number; exifInfo?: Exif }

const real = globalThis.fetch.bind(globalThis)
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => real(typeof input === "string" && input.startsWith("/") ? ORIGIN + input : input, init)) as typeof fetch

const login = await (await real(`${IMMICH}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "demo@immich.app", password: "demo" }) })).json() as { accessToken: string }
const auth = { authorization: `Bearer ${login.accessToken}` }
const immich = async (path: string, init: RequestInit = {}) => {
  for (let attempt = 0; ; attempt++) {
    const r = await real(`${IMMICH}/api${path}`, { ...init, headers: { ...auth, ...(init.headers ?? {}) } }).catch((e) => ({ ok: false, status: 0, statusText: String(e) } as Response))
    if (r.ok) return r
    if (attempt >= 4 || (r.status >= 400 && r.status < 500 && r.status !== 429)) throw new Error(`immich ${path}: ${r.status}`)
    await Bun.sleep(1000 * 2 ** attempt)
  }
}

await drive.recover(CODE)
const state = await drive.loadDrive()
const have = new Set(Object.values(state.entries as Record<string, { path: string }>).map((e) => e.path))
console.log(`demo drive: ${have.size} entries; importing up to ${PHOTOS} photos and ${VIDEOS} videos`)

const takenAt = (a: Asset) => Date.parse(a.exifInfo?.dateTimeOriginal ?? a.fileCreatedAt)
const pathOf = (a: Asset) => {
  const d = new Date(takenAt(a))
  const stamp = d.toISOString().slice(0, 19).replace("T", "-").replaceAll(":", "")
  const ext = a.originalFileName.match(/\.\w+$/)?.[0].toLowerCase() ?? (a.type === "VIDEO" ? ".mp4" : ".jpg")
  return `/Photos/${d.getUTCFullYear()}/${stamp}-${a.id.slice(0, 6)}${ext}`
}
// "Canon Canon EOS Rebel T7" → "Canon EOS Rebel T7", "NIKON CORPORATION NIKON D700" → "NIKON D700"
const camOf = (e: Exif) => { const make = e.make?.trim(), model = e.model?.trim(); return !make ? model : !model ? make : model.toLowerCase().startsWith(make.split(" ")[0]!.toLowerCase()) ? model : `${make} ${model}` }
const seconds = (d: Asset["duration"]) => typeof d === "number" ? d : d ? d.split(":").reduce((s, x) => s * 60 + Number(x), 0) : undefined
// The record's hot fields: what the index carries and the filters read. Absent = unknown, never null. The place is
// Immich's town and region, the country a code as the page names every position (apps/media/places.js): the gallery
// shows its own short name ("China"), not Immich's ("People's Republic of China").
async function metaOf(a: Asset) {
  const e = a.exifInfo ?? {}
  const m: Record<string, unknown> = { t: takenAt(a), by: "immich" }
  const put = (k: string, v: unknown) => { if (v != null && v !== "" && !(typeof v === "number" && !Number.isFinite(v))) m[k] = v }
  put("cam", camOf(e)); put("lens", e.lensModel); put("f", e.fNumber); put("fl", e.focalLength); put("iso", e.iso); put("exp", e.exposureTime)
  if (e.latitude != null && e.longitude != null) m.ll = [+e.latitude.toFixed(5), +e.longitude.toFixed(5)]
  put("city", e.city); put("state", e.state); put("tz", e.timeZone); put("desc", e.description?.trim())
  if (m.ll) put("cc", (await placeAt(m.ll as [number, number])).cc)
  put("w", e.exifImageWidth ?? a.width); put("h", e.exifImageHeight ?? a.height)
  if (a.type === "VIDEO") { const s = seconds(a.duration); if (s) m.dur = Math.round(s) }
  return m
}

// Every asset's metadata (a page of 1000 each), then a pick spread over year × camera × country.
async function all(type: Asset["type"]) {
  const out: Asset[] = []
  for (let page = 1; ; ) {
    const res = await (await immich("/search/metadata", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type, size: 1000, page, order: "desc", withExif: true }) })).json() as { assets: { items: Asset[]; nextPage: string | null } }
    out.push(...res.assets.items)
    if (!res.assets.nextPage) return out
    page = Number(res.assets.nextPage)
  }
}
function spread(list: Asset[], n: number) {
  const ok = list.filter((a) => !have.has(pathOf(a)) && (a.type === "VIDEO" ? /\.(mp4|mov|m4v)$/i : /\.(jpe?g|png|webp|heic)$/i).test(a.originalFileName))
  const buckets = new Map<string, Asset[]>()
  for (const a of ok) { const k = `${new Date(takenAt(a)).getUTCFullYear()}|${camOf(a.exifInfo ?? {}) ?? "?"}|${a.exifInfo?.country ?? "?"}`; (buckets.get(k) ?? buckets.set(k, []).get(k)!).push(a) }
  const rows = [...buckets.values()]
  const picked: Asset[] = []
  for (let i = 0; picked.length < n && rows.some((r) => r.length); i++) for (const r of rows) { if (picked.length >= n) break; const a = r[i]; if (a) picked.push(a) }
  console.log(`${list[0]?.type}: ${list.length} on Immich, ${ok.length} new, ${buckets.size} year×camera×country buckets → picking ${picked.length}`)
  return picked
}
const picked = [...spread(await all("VIDEO"), VIDEOS), ...spread(await all("IMAGE"), PHOTOS)]

let done = 0, bytes = 0, failed = 0
const one = async (a: Asset) => {
  const path = pathOf(a)
  try {
    const [orig, prev] = await Promise.all([
      immich(`/assets/${a.id}/original`).then((r) => r.arrayBuffer()),
      immich(`/assets/${a.id}/thumbnail?size=thumbnail`).then((r) => r.arrayBuffer(), () => null), // the demo has no poster for most videos: the page mints one from the file
    ])
    const id = drive.randId()
    const k = await drive.put(`/o/${id}`, new Uint8Array(orig))
    const tk = prev ? await drive.put(`/t/${id}`, new Uint8Array(prev)) : undefined
    await drive.journal({ op: "put", id, o: id, path, size: orig.byteLength, mtime: takenAt(a), h: drive.hash(new Uint8Array(orig)), k, ...(tk ? { tk } : {}), ...(await metaOf(a)) })
    done++; bytes += orig.byteLength
    if (done % 25 === 0) console.log(`${done}/${picked.length} · ${(bytes / 1e6).toFixed(0)} MB · ${path}`)
  } catch (e) { failed++; console.log(`skip ${path}: ${(e as Error).message}`) }
}
let i = 0
await Promise.all(Array.from({ length: PARALLEL }, async () => { while (i < picked.length) await one(picked[i++]!) }))
const after = await drive.loadDrive()
await drive.compact(after, after.version)
console.log(`imported ${done} (${(bytes / 1e6).toFixed(0)} MB), ${failed} failed, ${Object.keys(after.entries).length} entries, compacted at ${after.version}`)
