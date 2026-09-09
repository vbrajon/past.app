#!/usr/bin/env bun
// One-shot cutover to `o` (an entry names its object): every entry, trash item and journal put
// gets `o = id` — the object's historical random name. Rewrites .index, the x/<day> snapshots
// and the journal records under their own keys, so no reader ever meets an entry without `o`.
// Idempotent: a second run changes nothing.
//   DRIVE_CODE=<recovery code> ORIGIN=https://past.app/<handle> bun design/tools/migrate-o.ts
import { drive } from "../../drive.js"

const ORIGIN = process.env.ORIGIN
const CODE = process.env.DRIVE_CODE
if (!CODE || !ORIGIN) throw new Error("DRIVE_CODE and ORIGIN required")

const bare = globalThis.fetch.bind(globalThis)
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => bare(typeof input === "string" && input.startsWith("/") ? ORIGIN + input : input, init)) as typeof fetch

const gzip = async (b: Uint8Array) => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer())
const gunzip = async (b: Uint8Array) => new Uint8Array(await new Response(new Blob([b]).stream().pipeThrough(new DecompressionStream("gzip"))).arrayBuffer())
const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v))
const dec = (b: Uint8Array) => JSON.parse(new TextDecoder().decode(b))
type Entry = { o?: string }
const name = (map: Record<string, Entry> | undefined) => {
  let n = 0
  for (const [id, e] of Object.entries(map ?? {})) if (!e.o) { e.o = id; n++ }
  return n
}

await drive.recover(CODE)

// 1. the index, as loaded (journal folded in): entries and trash. The version moves (an empty
// meta record): a device whose cached index has the old version and no `o` repaints from the store.
const st = await drive.loadDrive()
const named = name(st.entries) + name(st.trash)
const version = named ? await drive.journal({ op: "meta", m: {} }) : st.version
await drive.compact({ ...st }, version)
console.log(`.index: ${named} entries named, version ${version}`)

// 2. snapshots: time travel starts from them
for (const { path } of await drive.ls("/x")) {
  const snap = dec(await gunzip(await drive.get(path)))
  const n = name(snap.entries) + name(snap.trash)
  if (n) await drive.put(path, await gzip(enc(snap)))
  console.log(`${path}: ${n} named`)
}

// 3. journal puts, rewritten under their own key: replay order untouched
let puts = 0
const keys = (await drive.ls("/j")).map((o) => o.path)
for (let i = 0; i < keys.length; i += 8) {
  await Promise.all(keys.slice(i, i + 8).map(async (path) => {
    const rec = dec(await drive.get(path))
    if (rec.op !== "put" || rec.o) return
    rec.o = rec.id
    await drive.put(path, enc(rec))
    puts++
  }))
}
console.log(`journal: ${keys.length} records, ${puts} puts named`)
