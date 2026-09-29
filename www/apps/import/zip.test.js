import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { drive } from "../../drive.js"
import { destPath, importTakeout, mineBundles, nativePlan, planTakeout, resolveLinks, sidecarOf, zipList } from "./zip.js"

// In-memory store behind drive.xfer/ls/url: engine + DRV1 + journal run for real. `url` is the delta's presign
// batch (journalSince): unstubbed it reaches for /sign, backs off, and the next put queues "offline".
const pristine = { xfer: drive.xfer, ls: drive.ls, url: drive.url }
afterAll(() => Object.assign(drive, pristine)) // one `drive` per process: the next file's readers must reach the network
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
      return b ? { ok: true, status: 200, arrayBuffer: async () => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) } : { ok: false, status: 404 }
    }
    if (method === "DELETE") { store.delete(path); return { ok: true, status: 204 } }
    throw new Error(`xfer ${method}`)
  }
  drive.ls = async (prefix, after = "") =>
    [...store.keys()].filter((k) => k.startsWith(`${prefix}/`) && k > after).sort().map((k) => ({ path: k }))
  drive.url = async (_method, path) => path
  return store
}

function makeTakeoutZip(files, name = "takeout.zip") {
  const dir = mkdtempSync(join(tmpdir(), "takeout-"))
  for (const [rel, bytes] of Object.entries(files)) {
    mkdirSync(join(dir, rel, ".."), { recursive: true })
    writeFileSync(join(dir, rel), bytes)
  }
  const proc = Bun.spawnSync(["zip", "-r", "-q", name, "Takeout"], { cwd: dir })
  if (proc.exitCode !== 0) throw new Error(proc.stderr.toString())
  return Bun.file(join(dir, name))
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

// Plan then run, as the app does: one result with the plan's present count folded in.
async function imp(zip) {
  const plan = await planTakeout(drive, [zip])
  return { ...(await importTakeout(drive, plan)), skipped: plan.present }
}

// A trashed file comes back by its id: one journal record, no upload — the object is still there.
test("trashed files are restored, not re-uploaded", async () => {
  const store = mockStore()
  const zip = makeTakeoutZip({
    "Takeout/Google Photos/Photos from 2023/a.jpg": crypto.getRandomValues(new Uint8Array(3000)),
    "Takeout/Google Photos/Photos from 2023/b.jpg": crypto.getRandomValues(new Uint8Array(4000)),
  })
  await imp(zip)
  const before = await replay()
  await Bun.sleep(2) // journal keys are ms-prefixed: rm after the puts, restore after the rm
  await drive.journal({ op: "rm", ids: [before.byPath["/photos/2023/a.jpg"].id] })
  await Bun.sleep(2)
  const objects = [...store.keys()].filter((k) => k.startsWith("/o/")).length

  const plan = await planTakeout(drive, [zip])
  expect({ n: plan.items.length, restore: plan.items.map((it) => !!it.restore), present: plan.present }).toEqual({ n: 1, restore: [true], present: 1 })
  const res = await importTakeout(drive, plan)
  expect({ imported: res.imported, restored: res.restored, bytes: res.bytes }).toEqual({ imported: 0, restored: 1, bytes: 0 })
  const after = await replay()
  expect(after.byPath["/photos/2023/a.jpg"]).toEqual(before.byPath["/photos/2023/a.jpg"])
  expect(Object.keys(after.trash)).toEqual([])
  expect([...store.keys()].filter((k) => k.startsWith("/o/")).length).toBe(objects)
})

// Same bytes under another name or year: the entry's `h` decides after one read, no upload.
// Same size, other bytes: uploaded like any new file.
test("renamed twins skipped by h, same-size strangers uploaded", async () => {
  const store = mockStore()
  const a = crypto.getRandomValues(new Uint8Array(3000))
  await imp(makeTakeoutZip({ "Takeout/Google Photos/Photos from 2023/a.jpg": a }))
  const first = await replay()
  expect(first.byPath["/photos/2023/a.jpg"].h).toBe(drive.hash(a))
  const objects = [...store.keys()].filter((k) => k.startsWith("/o/")).length

  const zip = makeTakeoutZip({
    "Takeout/Google Photos/Photos from 2024/renamed.jpg": a,
    "Takeout/Google Photos/Photos from 2024/other.jpg": crypto.getRandomValues(new Uint8Array(3000)),
  })
  const plan = await planTakeout(drive, [zip])
  expect(plan.items.map((it) => [it.path, !!it.twins])).toEqual([["/photos/2024/other.jpg", true], ["/photos/2024/renamed.jpg", true]])
  const res = await importTakeout(drive, plan)
  expect({ imported: res.imported, same: res.same, bytes: res.bytes }).toEqual({ imported: 1, same: 1, bytes: 3000 })
  const { byPath } = await replay()
  expect(Object.keys(byPath).sort()).toEqual(["/photos/2023/a.jpg", "/photos/2024/other.jpg", "/takeout/sidecars/takeout.zip.jsonl"])
  expect([...store.keys()].filter((k) => k.startsWith("/o/")).length).toBe(objects + 1)
  // The twin's name is remembered on the entry that holds its bytes: the next run plans nothing, reads nothing.
  expect(byPath["/photos/2023/a.jpg"].aka).toEqual(["/photos/2024/renamed.jpg"])
  expect((await planTakeout(drive, [zip])).items).toEqual([])
})

// Two renamed copies of one photo, imported together: both names are remembered, and the next run plans nothing.
// A journal record replaces `aka` whole, so the last one written must already hold every name.
test("two twins of one original in one run are both remembered", async () => {
  mockStore()
  const a = crypto.getRandomValues(new Uint8Array(3000))
  await imp(makeTakeoutZip({ "Takeout/Google Photos/Photos from 2023/a.jpg": a }))
  const zip = makeTakeoutZip({ "Takeout/Google Photos/Photos from 2024/one.jpg": a, "Takeout/Google Photos/Photos from 2024/two.jpg": a })
  const res = await imp(zip)
  expect({ imported: res.imported, same: res.same }).toEqual({ imported: 0, same: 2 })
  const { byPath } = await replay()
  expect(byPath["/photos/2023/a.jpg"].aka.toSorted()).toEqual(["/photos/2024/one.jpg", "/photos/2024/two.jpg"])
  expect((await planTakeout(drive, [zip])).items).toEqual([])
})

// A sidecar's caption, star, people and origin land on the photo and on every album that names it — once, at import.
// A drive imported before the records carried them gets them from the bundle instead, and only what it lacks: an
// unstar in the app (`fav: false`) is the user's, and a second pass writes nothing.
test("sidecar fields: caption, star, people, origin on the photo and its albums; a backfill fills only what is absent", async () => {
  mockStore()
  const a = crypto.getRandomValues(new Uint8Array(3000))
  const side = JSON.stringify({ photoTakenTime: { timestamp: String(Date.UTC(2023, 5, 1) / 1000) }, description: "  by the lake  ", favorited: true, googlePhotosOrigin: { fromPartnerSharing: {} }, people: [{ name: "Hana" }], title: "IMG_0001.JPG" })
  const zip = makeTakeoutZip({
    "Takeout/Google Photos/Photos from 2023/a.jpg": a,
    "Takeout/Google Photos/Photos from 2023/a.jpg.json": side,
    "Takeout/Google Photos/Vacances/a.jpg": a,
    "Takeout/Google Photos/Vacances/a.jpg.json": side,
  })
  await imp(zip)
  const pick = (e) => ({ desc: e.desc, fav: e.fav, from: e.from, people: e.people, title: e.title })
  const want = { desc: "by the lake", fav: true, from: "partner", people: ["Hana"], title: "IMG_0001.JPG" }
  const { byPath, entries } = await replay()
  expect(pick(byPath["/photos/2023/a.jpg"])).toEqual(want)
  expect(pick(byPath["/Albums/Vacances/a.jpg"])).toEqual(want)

  for (const e of Object.values(entries)) if (e.path.startsWith("/photos/") || e.path.startsWith("/Albums/")) { delete e.desc; delete e.from; delete e.people; delete e.title; e.fav = false }
  const first = await mineBundles(drive, entries)
  expect(first.bundles).toBe(1)
  for (const e of Object.values(entries)) if (e.path.startsWith("/photos/") || e.path.startsWith("/Albums/")) expect({ ...pick(e), fav: e.fav }).toEqual({ ...want, fav: false })
  expect((await mineBundles(drive, entries)).bundles).toBe(0) // already mined: not read, not written
})

// Google splits an export's folder across its zips: a sidecar in one part, its photo in the next. The backfill reads
// every part's listing, so the photo still gets what its sidecar says.
test("sidecar fields backfill across parts: the sidecar in one zip, its photo in another", async () => {
  mockStore()
  const a = crypto.getRandomValues(new Uint8Array(3000))
  const side = JSON.stringify({ photoTakenTime: { timestamp: String(Date.UTC(2023, 5, 1) / 1000) }, googlePhotosOrigin: { fromPartnerSharing: {} }, title: "a.jpg" })
  const one = makeTakeoutZip({ "Takeout/Google Photos/Photos from 2023/a.jpg.supplemental-metadata.json": side }, "takeout-1-001.zip")
  const two = makeTakeoutZip({ "Takeout/Google Photos/Photos from 2023/a.jpg": a }, "takeout-1-002.zip")
  await importTakeout(drive, await planTakeout(drive, [one, two]))
  const { entries } = await replay()
  const photo = Object.values(entries).find((e) => e.path === "/photos/2023/a.jpg")
  delete photo.from // a drive imported before the records kept the origin
  expect(await mineBundles(drive, entries)).toEqual({ bundles: 2, photos: 1, fields: 1 })
  expect(photo.from).toBe("partner")
})

// Google gives no sidecar to the motion half of a Live Photo nor to an edited copy: each borrows its original's — when,
// the caption, the star, who is in it, where it came from — but not its title, the original's name. A file with a
// sidecar of its own keeps it. A drive imported before they borrowed gets the same from its bundle; the shells are
// handed the original's sidecar.
test("a live-photo video and an edited copy borrow their original's sidecar, not its title", async () => {
  mockStore()
  const bytes = (n) => crypto.getRandomValues(new Uint8Array(n))
  const t = Date.UTC(2023, 5, 1)
  const side = (title) => JSON.stringify({ photoTakenTime: { timestamp: String(t / 1000) }, description: "at the market", favorited: true, googlePhotosOrigin: { fromPartnerSharing: {} }, people: [{ name: "Hana" }], title })
  const dir = "Takeout/Google Photos/Photos from 2023/"
  const zip = makeTakeoutZip({
    [`${dir}IMG_1234.HEIC`]: bytes(3000),
    [`${dir}IMG_1234.HEIC.supplemental-metadata.json`]: side("IMG_1234.HEIC"),
    [`${dir}IMG_1234.MP4`]: bytes(5000),
    [`${dir}DSC_0002(1).jpg`]: bytes(3100),
    [`${dir}DSC_0002.jpg(1).json`]: side("DSC_0002.jpg"),
    [`${dir}DSC_0002-edited(1).jpg`]: bytes(3200),
    [`${dir}IMG_5678.JPG`]: bytes(3300),
    [`${dir}IMG_5678.JPG.json`]: side("IMG_5678.JPG"),
    [`${dir}IMG_5678.MOV`]: bytes(5100),
    [`${dir}IMG_5678.MOV.json`]: JSON.stringify({ photoTakenTime: { timestamp: String(Date.UTC(2023, 6, 1) / 1000) }, googlePhotosOrigin: { mobileUpload: {} }, title: "clip.mov" }),
  })
  const plan = await planTakeout(drive, [zip])
  const { uploads } = await nativePlan(drive, plan, plan.items)
  expect(Object.fromEntries(uploads.map((u) => [u.path, u.sidecar?.name.slice(dir.length)]))).toEqual({
    "/photos/2023/IMG_1234.HEIC": "IMG_1234.HEIC.supplemental-metadata.json",
    "/photos/2023/IMG_1234.MP4": "IMG_1234.HEIC.supplemental-metadata.json",
    "/photos/2023/DSC_0002(1).jpg": "DSC_0002.jpg(1).json",
    "/photos/2023/DSC_0002-edited(1).jpg": "DSC_0002.jpg(1).json",
    "/photos/2023/IMG_5678.JPG": "IMG_5678.JPG.json",
    "/photos/2023/IMG_5678.MOV": "IMG_5678.MOV.json",
  })
  await importTakeout(drive, plan)
  const pick = (e) => ({ t: e.t, desc: e.desc, fav: e.fav, from: e.from, people: e.people, title: e.title })
  const lent = { t, desc: "at the market", fav: true, from: "partner", people: ["Hana"], title: undefined }
  const { byPath, entries } = await replay()
  expect(pick(byPath["/photos/2023/IMG_1234.MP4"])).toEqual(lent)
  expect(pick(byPath["/photos/2023/DSC_0002-edited(1).jpg"])).toEqual(lent)
  expect(pick(byPath["/photos/2023/DSC_0002(1).jpg"])).toEqual({ ...lent, title: "DSC_0002.jpg" })
  const clip = { t: Date.UTC(2023, 6, 1), desc: undefined, fav: undefined, from: "phone", people: undefined, title: "clip.mov" }
  expect(pick(byPath["/photos/2023/IMG_5678.MOV"])).toEqual(clip)

  // As an import before borrowing left them: nothing from the sidecar. Mining fills all but when and where.
  const bare = Object.values(entries).filter((e) => ["/photos/2023/IMG_1234.MP4", "/photos/2023/DSC_0002-edited(1).jpg"].includes(e.path))
  for (const e of bare) { delete e.t; delete e.desc; delete e.fav; delete e.from; delete e.people }
  expect(await mineBundles(drive, entries)).toEqual({ bundles: 1, photos: 2, fields: 8 })
  for (const e of bare) expect(pick(e)).toEqual({ ...lent, t: undefined })
  expect(pick(Object.values(entries).find((e) => e.path === "/photos/2023/IMG_5678.MOV"))).toEqual(clip) // its own sidecar said no more
})

async function replay() {
  const { entries, ...rest } = await drive.loadDrive()
  const byPath = Object.fromEntries(Object.entries(entries).map(([id, e]) => [e.path, { id, ...e }]))
  return { entries, byPath, ...rest }
}

test("takeout zip → decrypted drive, sidecars kept in one bundle, re-import skips", async () => {
  mockStore()
  const photo = crypto.getRandomValues(new Uint8Array(200_000))
  const zip = makeTakeoutZip({
    "Takeout/Google Photos/Photos from 2023/été.jpg": photo,
    "Takeout/Google Photos/Photos from 2023/été.jpg.json": '{"photoTakenTime":{},"description":"plage","people":[{"name":"Léa"}],"googlePhotosOrigin":{"mobileUpload":{"deviceType":"IOS_PHONE"}}}',
    "Takeout/Google Photos/WhatsApp Images/metadata.json": '{"title":"WhatsApp Images"}',
    "Takeout/Drive/doc.txt": "hello ".repeat(1000),
    "Takeout/Drive/data.json": '{"real":"file"}',
    "Takeout/Drive/empty.txt": "",
    "Takeout/Keep/note.md": "# note",
  })
  const res = await imp(zip)
  expect(res.errors).toEqual([])
  expect({ imported: res.imported, bundled: res.bundled }).toEqual({ imported: 5, bundled: 1 })

  const { byPath } = await replay()
  expect(Object.keys(byPath).sort()).toEqual([
    "/gdrive/data.json", "/gdrive/doc.txt", "/gdrive/empty.txt", "/photos/2023/été.jpg", "/takeout/Keep/note.md", "/takeout/sidecars/takeout.zip.jsonl",
  ])
  expect(byPath["/photos/2023/été.jpg"].size).toBe(photo.length)
  expect(byPath["/photos/2023/été.jpg"].mtime).toBeGreaterThan(Date.UTC(2020, 0))
  expect([...await drive.get(`/o/${byPath["/photos/2023/été.jpg"].id}`)]).toEqual([...photo])
  expect([...await drive.get(`/o/${byPath["/gdrive/empty.txt"].id}`)]).toEqual([])
  // The bundle: the zip's listing, then every Google Photos JSON verbatim — origin folder, people, device, album titles.
  const lines = new TextDecoder().decode(await drive.get(`/o/${byPath["/takeout/sidecars/takeout.zip.jsonl"].id}`)).split("\n").map((l) => JSON.parse(l))
  expect(lines[0].files.map(([name, size]) => [name, size])).toContainEqual(["Takeout/Google Photos/Photos from 2023/été.jpg", photo.length])
  expect(lines.slice(1).map((l) => l.name).sort()).toEqual(["Takeout/Google Photos/Photos from 2023/été.jpg.json", "Takeout/Google Photos/WhatsApp Images/metadata.json"])
  expect(lines.find((l) => l.name?.endsWith("été.jpg.json")).json).toMatchObject({ description: "plage", people: [{ name: "Léa" }], googlePhotosOrigin: { mobileUpload: { deviceType: "IOS_PHONE" } } })

  const again = await imp(zip)
  expect({ imported: again.imported, skipped: again.skipped, bundled: again.bundled, errors: again.errors }).toEqual({ imported: 0, skipped: 5, bundled: 0, errors: [] })
})

test("zip64 archive roundtrips", async () => {
  mockStore()
  const data = crypto.getRandomValues(new Uint8Array(300_000))
  const zip = makeZip64("Takeout/Drive/big.bin", data)
  const listed = await zipList(zip)
  expect(listed.map((e) => ({ name: e.name, size: e.size }))).toEqual([{ name: "Takeout/Drive/big.bin", size: data.length }])
  const res = await imp(zip)
  expect(res.errors).toEqual([])
  const { byPath } = await replay()
  expect([...await drive.get(`/o/${byPath["/gdrive/big.bin"].id}`)]).toEqual([...data])
})

test("a zip entry that climbs out is left out of the plan", async () => {
  mockStore()
  const plan = await planTakeout(drive, [makeZip64("Takeout/../../../../.zshrc", new Uint8Array([1, 2, 3]))])
  expect(plan.items.map((it) => it.path)).toEqual([])
})

test("changed file supersedes, old id journaled rm", async () => {
  mockStore()
  const v1 = makeTakeoutZip({ "Takeout/Drive/doc.txt": "v1" })
  await imp(v1)
  const oldId = (await replay()).byPath["/gdrive/doc.txt"].id
  const v2 = makeTakeoutZip({ "Takeout/Drive/doc.txt": "v2 longer" })
  await imp(v2)
  const { entries, byPath } = await replay()
  expect(Object.keys(entries)).toHaveLength(2) // the file and the zip's sidecar bundle
  expect(byPath["/gdrive/doc.txt"].size).toBe(9)
  expect(entries[oldId]).toBeUndefined()
  expect(new TextDecoder().decode(await drive.get(`/o/${byPath["/gdrive/doc.txt"].id}`))).toBe("v2 longer")
})

// Albums repeat the year folders: one object, in its year, plus a link under /Albums/<album>.
// Sidecars give taken time and place; two different photos with one name in one year stay two files.
test("photos: albums link the year entry, album-only by taken year, sidecar t/ll, name clash suffixed", async () => {
  const store = mockStore()
  const a = crypto.getRandomValues(new Uint8Array(3000)), b = crypto.getRandomValues(new Uint8Array(4000)), c2 = crypto.getRandomValues(new Uint8Array(5000))
  const taken = (y) => JSON.stringify({ photoTakenTime: { timestamp: String(Date.UTC(y, 5, 1) / 1000) }, geoData: { latitude: 48.8566123, longitude: 2.3522 } })
  const zip = makeTakeoutZip({
    "Takeout/Google Photos/Photos from 2023/a.jpg": a,
    "Takeout/Google Photos/Photos from 2023/a.jpg.supplemental-metadata.json": taken(2023),
    "Takeout/Google Photos/Photos from 2023/c.jpg": "c-2023",
    "Takeout/Google Photos/Vacances/a.jpg": a, // repeat of the year file
    "Takeout/Google Photos/Vacances/a.jpg.supplemental-metadata.json": taken(2023),
    "Takeout/Google Photos/Vacances/b.jpg": b, // album-only: year from its sidecar
    "Takeout/Google Photos/Vacances/b.jpg.json": taken(2019),
    "Takeout/Google Photos/Vacances/c.jpg": c2, // another photo named c.jpg, same year
    "Takeout/Google Photos/Vacances/c.jpg.json": taken(2023),
    "Takeout/Google Photos/Vacances/metadata.json": '{"title":"Vacances"}',
    "Takeout/Google Photos/Trash/old.jpg": "gone", // Google's bin is not an album
  })
  const res = await imp(zip)
  expect({ imported: res.imported, linked: res.linked, skipped: res.skipped, errors: res.errors }).toEqual({ imported: 4, linked: 3, skipped: 0, errors: [] })
  const { byPath } = await replay()
  expect(Object.keys(byPath).sort()).toEqual([
    "/Albums/Vacances/a.jpg", "/Albums/Vacances/b.jpg", "/Albums/Vacances/c.jpg",
    "/photos/2019/b.jpg", "/photos/2023/a.jpg", "/photos/2023/c (2).jpg", "/photos/2023/c.jpg", "/takeout/sidecars/takeout.zip.jsonl",
  ])
  expect(byPath["/photos/2023/a.jpg"]).toMatchObject({ size: 3000, t: Date.UTC(2023, 5, 1), mtime: Date.UTC(2023, 5, 1), ll: [48.85661, 2.3522] })
  expect(byPath["/photos/2019/b.jpg"].t).toBe(Date.UTC(2019, 5, 1))
  expect(byPath["/photos/2023/c (2).jpg"].size).toBe(5000)
  expect(byPath["/photos/2023/c.jpg"].t).toBeUndefined()
  // A link is the same record under another path: object, key, size, taken time — only id and path differ.
  const { id: _i, path: _p, ...year } = byPath["/photos/2023/c (2).jpg"]
  const { id: _j, path: _q, ...album } = byPath["/Albums/Vacances/c.jpg"]
  expect(album).toEqual(year)
  expect([...store.keys()].filter((k) => k.startsWith("/o/")).length).toBe(5) // four photos and the bundle

  const again = await imp(zip)
  expect({ imported: again.imported, linked: again.linked, skipped: again.skipped }).toEqual({ imported: 0, linked: 0, skipped: 5 }) // b.jpg and the album's c.jpg (landed as "c (2).jpg") are found by name on the drive: links only, no year item to skip
})

// Shells: the plan flattens to executor items (zip, entry, destination, sidecar or meta, twin hashes);
// album links land later, once the year entry — or a twin by h — is on the drive.
test("native plan: flat uploads, links resolve to landed photos", async () => {
  mockStore()
  const a = crypto.getRandomValues(new Uint8Array(3000)), b = crypto.getRandomValues(new Uint8Array(4000))
  const taken = (y) => JSON.stringify({ photoTakenTime: { timestamp: String(Date.UTC(y, 5, 1) / 1000) } })
  await imp(makeTakeoutZip({ "Takeout/Google Photos/Photos from 2020/old.jpg": b })) // b's bytes, another name
  const zip = makeTakeoutZip({
    "Takeout/Google Photos/Photos from 2023/a.jpg": a,
    "Takeout/Google Photos/Photos from 2023/a.jpg.json": taken(2023),
    "Takeout/Google Photos/Vacances/a.jpg": a,
    "Takeout/Google Photos/Vacances/b.jpg": b, // album-only: year from its sidecar
    "Takeout/Google Photos/Vacances/b.jpg.json": taken(2019),
  })
  zip.id = "z1"
  const plan = await planTakeout(drive, [zip])
  const { uploads, links } = await nativePlan(drive, plan, plan.items)
  expect(uploads.map(({ zip, name, path, sidecar, meta, twins }) => ({ zip, name, path, sidecar: sidecar?.name, meta, twins }))).toEqual([
    { zip: "z1", name: "Takeout/Google Photos/Photos from 2023/a.jpg", path: "/photos/2023/a.jpg", sidecar: "Takeout/Google Photos/Photos from 2023/a.jpg.json", meta: undefined, twins: undefined },
    { zip: "z1", name: "Takeout/Google Photos/Vacances/b.jpg", path: "/photos/2019/b.jpg", sidecar: undefined, meta: { t: Date.UTC(2019, 5, 1) }, twins: [drive.hash(b)] },
  ])
  const linkA = { path: "/Albums/Vacances/a.jpg", from: "/photos/2023/a.jpg", size: 3000 }
  expect(links.toSorted((x, y) => x.path.localeCompare(y.path))).toEqual([
    linkA,
    { path: "/Albums/Vacances/b.jpg", from: "/photos/2019/b.jpg", size: 4000, twins: [drive.hash(b)] },
  ])
  const { entries } = await replay()
  const first = resolveLinks(entries, links) // b found under its old name, a not uploaded yet
  expect(first.found.map(({ src, path }) => [src.path, path])).toEqual([["/photos/2020/old.jpg", "/Albums/Vacances/b.jpg"]])
  expect(first.left).toEqual([linkA])
  const landed = { ...entries, x: { path: "/photos/2023/a.jpg", size: 3000, o: "x", h: drive.hash(a) } }
  expect(resolveLinks(landed, first.left)).toEqual({ found: [{ src: landed.x, path: "/Albums/Vacances/a.jpg" }], left: [] })
})

test("sidecarOf names the media file", () => {
  expect(sidecarOf("IMG_1.jpg.json")).toBe("IMG_1.jpg")
  expect(sidecarOf("IMG_1.jpg.supplemental-metadata.json")).toBe("IMG_1.jpg")
  expect(sidecarOf("IMG_1.jpg.supplemental-me.json")).toBe("IMG_1.jpg")
  expect(sidecarOf("IMG_1.jpg(1).json")).toBe("IMG_1(1).jpg")
  expect(sidecarOf("IMG_1.jpg.supplemental-metadata(2).json")).toBe("IMG_1(2).jpg")
  expect(sidecarOf("metadata.json")).toBe(null)
})

test("destPath maps takeout roots", () => {
  expect(destPath("Takeout/Google Photos/Photos from 2023/a.jpg")).toBe(null)
  expect(destPath("Takeout/Drive/x/data.json")).toBe("/gdrive/x/data.json")
  expect(destPath("Takeout/Mail/inbox.mbox")).toBe("/takeout/Mail/inbox.mbox")
  expect(destPath("Takeout/Drive/dir/")).toBe(null)
  expect(destPath("Takeout/Drive/a/../../x")).toBe(null)
  expect(destPath("Takeout/Mail/..\\..\\x")).toBe(null)
})
