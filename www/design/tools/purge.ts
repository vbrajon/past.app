#!/usr/bin/env bun
// Erase a prefix from a drive for good — entries, tombs, objects, thumbs, old snapshots, spent
// journal — so a re-import starts clean. Bytes die now, not after RETENTION. Lists by default.
//   DRIVE_CODE=<recovery code> ORIGIN=https://past.app/<handle> PREFIX=/photos/ [TRASH=1] [SEEK=1] [PURGE=1] bun design/tools/purge.ts
//   TRASH=1  empties the trash too (objects included)
//   SEEK=1   drops the seek vectors and OCR text (/.seek, s/, /.seek-ocr, ocr/) — they are keyed by id, re-embedded on demand
//   PURGE=1  deletes; without it, prints what would go
import { drive } from "../../drive.js"

const ORIGIN = process.env.ORIGIN
const PREFIX = process.env.PREFIX
const CODE = process.env.DRIVE_CODE
if (!CODE || !ORIGIN || !PREFIX) throw new Error("DRIVE_CODE, ORIGIN and PREFIX required")
const TRASH = !!process.env.TRASH, SEEK = !!process.env.SEEK, PURGE = !!process.env.PURGE

const bare = globalThis.fetch.bind(globalThis)
globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => bare(typeof input === "string" && input.startsWith("/") ? ORIGIN + input : input, init)) as typeof fetch

await drive.recover(CODE)
const st = await drive.loadDrive()
type Entry = { path: string; o: string; size?: number }
const under = (p: string) => p.toLowerCase().startsWith(PREFIX.toLowerCase())
const gone: [string, Entry][] = Object.entries(st.entries).filter(([, e]) => under(e.path))
const trashed: [string, Entry][] = TRASH ? Object.entries(st.trash) : []
const tally = (list: [string, Entry][]) => `${list.length} entries, ${(list.reduce((n, [, e]) => n + (e.size || 0), 0) / 1024 ** 3).toFixed(2)} GB`
console.log(`${ORIGIN}: ${Object.keys(st.entries).length} entries, ${Object.keys(st.trash).length} in trash, index at ${st.version || "(none)"}`)
console.log(`${PREFIX}: ${tally(gone)}`)
for (const [, e] of gone.slice(0, 5)) console.log(`  ${e.path}`)
if (gone.length > 5) console.log(`  … ${gone.length - 5} more`)
if (TRASH) console.log(`trash: ${tally(trashed)}`)
if (!PURGE) { console.log("dry run — PURGE=1 to delete"); process.exit(0) }

// Truth first: an index without them, then the bytes. A crash in between leaves orphans that
// maintain() reaps after RETENTION, never a live entry without its object. The empty meta record
// moves the version: a device whose cached index still names them repaints from the store.
for (const [id] of gone) delete st.entries[id]
for (const p of Object.keys(st.tomb)) if (under(p)) delete st.tomb[p]
if (TRASH) st.trash = {}
// An object dies only when no remaining entry or trash item still names it (album links, copies).
const named = new Set([...Object.values(st.entries), ...Object.values(st.trash)].map((e: Entry) => e.o))
const objects = [...new Set([...gone, ...trashed].map(([, e]) => e.o))].filter((o) => !named.has(o))
const version = await drive.journal({ op: "meta", m: {} })
await drive.compact({ ...st, maintAt: "" }, version) // snapshots today, runs maintain
console.log(`index rewritten at ${version}: ${Object.keys(st.entries).length} entries left`)

const pool = async (list: string[], fn: (x: string) => Promise<void>, n = 8) => {
  let i = 0, done = 0
  await Promise.all(Array.from({ length: n }, async () => {
    while (i < list.length) { await fn(list[i++]); if (++done % 500 === 0) console.log(`  ${done}/${list.length}`) }
  }))
}
await pool(objects.flatMap((o) => [`/o/${o}`, `/t/${o}`]), (p) => drive.rm(p))
console.log(`deleted ${objects.length} objects and their thumbs`)

const today = new Date().toISOString().slice(0, 10)
const snaps = (await drive.ls("/x")).map((o) => o.path).filter((p) => p !== `/x/${today}`)
await pool(snaps, (p) => drive.rm(p))
const spent = (await drive.ls("/j")).map((o) => o.path).filter((p) => p.slice(3) <= version)
await pool(spent, (p) => drive.rm(p))
console.log(`dropped ${snaps.length} old snapshots, ${spent.length} spent journal records`)

if (SEEK) {
  const seek = ["/.seek", "/.seek-ocr", ...(await drive.ls("/s")).map((o) => o.path), ...(await drive.ls("/ocr")).map((o) => o.path)]
  await pool(seek, (p) => drive.rm(p))
  console.log(`dropped seek: ${seek.length} objects`)
}
console.log("done — reload the app on every device (its cached index names entries that are gone)")
