import { expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { drive } from "../drive.js"
import { destPath, importTakeout, zipList } from "./import.js"

// In-memory store behind drive.xfer/ls: engine + DRV1 + journal run for real.
function mockStore() {
  const store = new Map()
  drive.mk = crypto.getRandomValues(new Uint8Array(32))
  drive.xfer = async (method, path, body) => {
    if (method === "PUT") {
      store.set(path, new Uint8Array(await new Response(body).arrayBuffer()))
      return { ok: true, status: 201 }
    }
    if (method === "GET") {
      const b = store.get(path)
      return b ? { ok: true, status: 200, arrayBuffer: async () => b.buffer } : { ok: false, status: 404 }
    }
    if (method === "DELETE") { store.delete(path); return { ok: true, status: 204 } }
    throw new Error(`xfer ${method}`)
  }
  drive.ls = async (prefix, after = "") =>
    [...store.keys()].filter((k) => k.startsWith(`${prefix}/`) && k > after).sort().map((k) => ({ path: k }))
  return store
}

function makeTakeoutZip(files) {
  const dir = mkdtempSync(join(tmpdir(), "takeout-"))
  for (const [rel, bytes] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true })
    writeFileSync(join(dir, rel), bytes)
  }
  const proc = Bun.spawnSync(["zip", "-r", "-q", "takeout.zip", "Takeout"], { cwd: dir })
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString())
  return Bun.file(join(dir, "takeout.zip"))
}

// Minimal zip64 archive (stored entry, 0xffffffff placeholders + extras + zip64
// EOCD/locator) — the layout a 50 GB Takeout zip actually uses.
function makeZip64(name, data) {
  const enc = new TextEncoder().encode(name)
  const w = (len, fill) => { const b = new Uint8Array(len); const dv = new DataView(b.buffer); fill(dv, b); return b }
  const u64 = (dv, o, v) => dv.setBigUint64(o, BigInt(v), true)
  const local = w(30 + enc.length + 20, (dv, b) => {
    dv.setUint32(0, 0x04034b50, true)
    dv.setUint16(4, 45, true)
    dv.setUint16(8, 0, true) // stored
    dv.setUint32(18, 0xffffffff, true); dv.setUint32(22, 0xffffffff, true)
    dv.setUint16(26, enc.length, true); dv.setUint16(28, 20, true)
    b.set(enc, 30)
    dv.setUint16(30 + enc.length, 1, true); dv.setUint16(32 + enc.length, 16, true)
    u64(dv, 34 + enc.length, data.length); u64(dv, 42 + enc.length, data.length)
  })
  const cdOff = local.length + data.length
  const central = w(46 + enc.length + 28, (dv, b) => {
    dv.setUint32(0, 0x02014b50, true)
    dv.setUint16(6, 45, true)
    dv.setUint16(10, 0, true)
    dv.setUint32(20, 0xffffffff, true); dv.setUint32(24, 0xffffffff, true)
    dv.setUint16(28, enc.length, true); dv.setUint16(30, 28, true)
    dv.setUint32(42, 0xffffffff, true)
    b.set(enc, 46)
    dv.setUint16(46 + enc.length, 1, true); dv.setUint16(48 + enc.length, 24, true)
    u64(dv, 50 + enc.length, data.length); u64(dv, 58 + enc.length, data.length); u64(dv, 66 + enc.length, 0)
  })
  const eocd64 = w(56, (dv) => {
    dv.setUint32(0, 0x06064b50, true)
    u64(dv, 4, 44)
    u64(dv, 24, 1); u64(dv, 32, 1)
    u64(dv, 40, central.length); u64(dv, 48, cdOff)
  })
  const locator = w(20, (dv) => {
    dv.setUint32(0, 0x07064b50, true)
    u64(dv, 8, cdOff + central.length)
    dv.setUint32(16, 1, true)
  })
  const eocd = w(22, (dv) => {
    dv.setUint32(0, 0x06054b50, true)
    dv.setUint16(8, 0xffff, true); dv.setUint16(10, 0xffff, true)
    dv.setUint32(12, 0xffffffff, true); dv.setUint32(16, 0xffffffff, true)
  })
  return new Blob([local, data, central, eocd64, locator, eocd])
}

async function replay() {
  const { entries, ...rest } = await drive.loadDrive()
  const byPath = Object.fromEntries(Object.entries(entries).map(([id, e]) => [e.path, { id, ...e }]))
  return { entries, byPath, ...rest }
}

test("takeout zip → decrypted drive, sidecars skipped, re-import skips", async () => {
  mockStore()
  const photo = crypto.getRandomValues(new Uint8Array(200_000))
  const zip = makeTakeoutZip({
    "Takeout/Google Photos/2023/été.jpg": photo,
    "Takeout/Google Photos/2023/été.jpg.json": '{"photoTakenTime":{}}',
    "Takeout/Drive/doc.txt": "hello ".repeat(1000),
    "Takeout/Drive/data.json": '{"real":"file"}',
    "Takeout/Drive/empty.txt": "",
    "Takeout/Keep/note.md": "# note",
  })
  const res = await importTakeout(drive, [zip])
  expect(res.errors).toEqual([])
  expect(res.imported).toBe(5)

  const { byPath } = await replay()
  expect(Object.keys(byPath).sort()).toEqual([
    "/gdrive/data.json", "/gdrive/doc.txt", "/gdrive/empty.txt", "/photos/2023/été.jpg", "/takeout/Keep/note.md",
  ])
  expect(byPath["/photos/2023/été.jpg"].size).toBe(photo.length)
  expect(byPath["/photos/2023/été.jpg"].mtime).toBeGreaterThan(Date.UTC(2020, 0))
  expect([...await drive.get(`/o/${byPath["/photos/2023/été.jpg"].id}`)]).toEqual([...photo])
  expect([...await drive.get(`/o/${byPath["/gdrive/empty.txt"].id}`)]).toEqual([])

  const again = await importTakeout(drive, [zip])
  expect({ imported: again.imported, skipped: again.skipped, errors: again.errors }).toEqual({ imported: 0, skipped: 5, errors: [] })
})

test("zip64 archive roundtrips", async () => {
  mockStore()
  const data = crypto.getRandomValues(new Uint8Array(300_000))
  const zip = makeZip64("Takeout/Google Photos/big.jpg", data)
  const listed = await zipList(zip)
  expect(listed.map((e) => ({ name: e.name, size: e.size }))).toEqual([{ name: "Takeout/Google Photos/big.jpg", size: data.length }])
  const res = await importTakeout(drive, [zip])
  expect(res.errors).toEqual([])
  const { byPath } = await replay()
  expect([...await drive.get(`/o/${byPath["/photos/big.jpg"].id}`)]).toEqual([...data])
})

test("changed file supersedes, old id journaled rm", async () => {
  mockStore()
  const v1 = makeTakeoutZip({ "Takeout/Drive/doc.txt": "v1" })
  await importTakeout(drive, [v1])
  const oldId = (await replay()).byPath["/gdrive/doc.txt"].id
  const v2 = makeTakeoutZip({ "Takeout/Drive/doc.txt": "v2 longer" })
  await importTakeout(drive, [v2])
  const { entries, byPath } = await replay()
  expect(Object.keys(entries)).toHaveLength(1)
  expect(byPath["/gdrive/doc.txt"].size).toBe(9)
  expect(entries[oldId]).toBeUndefined()
  expect(new TextDecoder().decode(await drive.get(`/o/${byPath["/gdrive/doc.txt"].id}`))).toBe("v2 longer")
})

test("big import compacts: next boot replays nothing", async () => {
  const store = mockStore()
  const files = {}
  for (let i = 0; i < 60; i++) files[`Takeout/Drive/f${String(i).padStart(2, "0")}.txt`] = `content ${i}`
  const res = await importTakeout(drive, [makeTakeoutZip(files)])
  expect(res.imported).toBe(60)
  expect(store.has("/.index")).toBe(true)
  const { entries, hadIndex, delta } = await replay()
  expect({ hadIndex, delta, count: Object.keys(entries).length }).toEqual({ hadIndex: true, delta: 0, count: 60 })
})

test("destPath maps takeout roots", () => {
  expect(destPath("Takeout/Google Photos/2023/a.jpg")).toBe("/photos/2023/a.jpg")
  expect(destPath("Takeout/Google Photos/2023/a.jpg.json")).toBe(null)
  expect(destPath("Takeout/Drive/x/data.json")).toBe("/gdrive/x/data.json")
  expect(destPath("Takeout/Mail/inbox.mbox")).toBe("/takeout/Mail/inbox.mbox")
  expect(destPath("Takeout/Drive/dir/")).toBe(null)
  expect(destPath("Takeout/")).toBe(null)
})
