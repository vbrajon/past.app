// Fill the demo drive with photos from the public Immich demo (demo.immich.app, ~33k photos, 20 GB).
//   bun tools/demo.ts &                      the local demo authorizer on tools/data/demo
//   bun tools/demo-immich.ts [count=300]     originals + 250px thumbs → /Photos/<year>/…, journaled like an upload
//   bun tools/demo-push.ts                   then mirror tools/data/demo onto the hosted demo (its sub-account on the box)
// Resume-safe: assets already in the drive (by path) are skipped. Pages of the Immich search are date-ordered,
// so `count` takes the newest first.
import { CODE } from "./demo"
import { drive } from "../www/drive.js"

const ORIGIN = process.env.ORIGIN ?? "http://127.0.0.1:8091"
const IMMICH = "https://demo.immich.app"
const COUNT = Number(process.argv[2] ?? 300)
const PARALLEL = 4

type Asset = { id: string; originalFileName: string; fileCreatedAt: string; exifInfo?: { fileSizeInByte?: number } }

const real = globalThis.fetch.bind(globalThis)
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => real(typeof input === "string" && input.startsWith("/") ? ORIGIN + input : input, init)) as typeof fetch

const login = await (await real(`${IMMICH}/api/auth/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ email: "demo@immich.app", password: "demo" }) })).json() as { accessToken: string }
const auth = { authorization: `Bearer ${login.accessToken}` }
const immich = async (path: string, init: RequestInit = {}) => {
  const r = await real(`${IMMICH}/api${path}`, { ...init, headers: { ...auth, ...(init.headers ?? {}) } })
  if (!r.ok) throw new Error(`immich ${path}: ${r.status}`)
  return r
}

await drive.recover(CODE)
const state = await drive.loadDrive()
const entries = state.entries as Record<string, { path: string }>
// The deck seed painted /Photos with placeholder entries (ids p<n>, no object behind them): real photos replace them.
const fake = Object.keys(entries).filter((id) => !/^[0-9a-f]{32}$/.test(id) && entries[id]!.path.startsWith("/Photos/"))
if (fake.length) { await drive.journal({ op: "rm", ids: fake }); for (const id of fake) delete entries[id] }
const have = new Set(Object.values(entries).map((e) => e.path))
console.log(`demo drive: ${have.size} entries (${fake.length} placeholders dropped); importing up to ${COUNT} photos`)

const pathOf = (a: Asset) => {
  const d = new Date(a.fileCreatedAt)
  const stamp = d.toISOString().slice(0, 19).replace("T", "-").replaceAll(":", "")
  const ext = a.originalFileName.match(/\.\w+$/)?.[0].toLowerCase() ?? ".jpg"
  return `/Photos/${d.getUTCFullYear()}/${stamp}-${a.id.slice(0, 6)}${ext}`
}

let done = 0, page = 1
const queue: Asset[] = []
while (done + queue.length < COUNT) {
  const res = await (await immich("/search/metadata", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "IMAGE", size: 250, page, order: "desc" }) })).json() as { assets: { items: Asset[]; nextPage: string | null } }
  for (const a of res.assets.items) if (!have.has(pathOf(a)) && /\.(jpe?g|png|webp)$/i.test(a.originalFileName)) queue.push(a)
  if (!res.assets.nextPage) break
  page = Number(res.assets.nextPage)
}
const picked = queue.slice(0, COUNT)

const one = async (a: Asset) => {
  const path = pathOf(a)
  const [orig, prev] = await Promise.all([
    immich(`/assets/${a.id}/original`).then((r) => r.arrayBuffer()),
    immich(`/assets/${a.id}/thumbnail?size=thumbnail`).then((r) => r.arrayBuffer()),
  ])
  const id = drive.randId()
  const k = await drive.put(`/o/${id}`, new Uint8Array(orig))
  const tk = await drive.put(`/t/${id}`, new Uint8Array(prev))
  await drive.journal({ op: "put", id, o: id, path, size: orig.byteLength, mtime: Date.parse(a.fileCreatedAt), k, tk })
  done++
  if (done % 25 === 0) console.log(`${done}/${picked.length} · ${path}`)
}
let i = 0
await Promise.all(Array.from({ length: PARALLEL }, async () => { while (i < picked.length) await one(picked[i++]!) }))
console.log(`imported ${done}; now: bun tools/demo-push.ts`)
