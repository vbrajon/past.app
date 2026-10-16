import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { drive, sha256 } from "./drive.js"

// `h` must equal what any sha-256 tool says, whatever the chunking of the stream.
test("sha256 streams like WebCrypto digests", async () => {
  const ref = async (u8) => Buffer.from(await crypto.subtle.digest("SHA-256", u8)).toString("base64url")
  for (const n of [0, 55, 56, 64, 65, 119, 65537, 300_001]) {
    const data = crypto.getRandomValues(new Uint8Array(n))
    const s = sha256()
    for (let o = 0; o < n; o += 1 + (o % 97)) s.update(data.subarray(o, Math.min(n, o + 1 + (o % 97))))
    expect([drive.hash(data), s.digest()]).toEqual([await ref(data), await ref(data)])
  }
})

// A range read fetches only the chunks it covers; chunk borders, the final chunk's flag and a request past
// the end are where an off-by-one would show. The seal is streamed in odd-sized pieces.
test("decryptRange returns the same bytes as a whole decrypt, chunk borders included", async () => {
  drive.mk = crypto.getRandomValues(new Uint8Array(32))
  for (const n of [0, 1, 65536, 65537, 200_000]) {
    const plain = crypto.getRandomValues(new Uint8Array(n))
    const parts = []
    const pieces = []
    for (let o = 0; o < n; o += 30_000) pieces.push(plain.subarray(o, Math.min(n, o + 30_000)))
    const { size, h } = await drive.sealStream(new Blob(pieces).stream(), (c) => { parts.push(c) })
    const sealed = new Uint8Array(await new Blob(parts).arrayBuffer())
    expect([size, h, drive.plainLen(sealed.length), sealed.length]).toEqual([n, drive.hash(plain), n, drive.sealedLen(n)])
    expect(await drive.decrypt(sealed)).toEqual(plain)
    const key = await drive.unwrapKey(sealed)
    const read = async (a, b) => sealed.slice(a, b)
    for (const [a, b] of [[0, 10], [65530, 65545], [65536, 65537], [n - 7, n + 100], [0, n]]) {
      expect(await drive.decryptRange(key, sealed.length, Math.max(0, a), b, read)).toEqual(plain.slice(Math.max(0, a), Math.min(b, n)))
    }
  }
  drive.mk = null
})
test("decryptStream yields the same bytes as decrypt", async () => {
  drive.mk = crypto.getRandomValues(new Uint8Array(32))
  for (const n of [0, 1, 65536, 65537, 200_000]) {
    const plain = crypto.getRandomValues(new Uint8Array(n))
    const parts = []
    const { size } = await drive.sealStream(new Blob([plain]).stream(), (c) => { parts.push(c) })
    const sealed = new Uint8Array(await new Blob(parts).arrayBuffer())
    const key = await drive.unwrapKey(sealed)
    const got = new Uint8Array(await new Response(drive.decryptStream(new Blob([sealed]).stream(), key, size)).arrayBuffer())
    expect(got).toEqual(plain)
  }
  drive.mk = null
})

test("exists true on 200 and cancels body", async () => {
  let cancelled = false
  const origFetch = globalThis.fetch
  const origSign = drive.sign
  drive.sign = async () => "https://example.test/o/abc"
  globalThis.fetch = async (url, opts) => {
    expect(url).toBe("https://example.test/o/abc")
    expect(opts.method).toBe("GET")
    return { ok: true, status: 200, body: { cancel: async () => { cancelled = true } } }
  }
  try {
    expect(await drive.exists("/o/abc")).toBe(true)
    expect(cancelled).toBe(true)
  } finally {
    globalThis.fetch = origFetch
    drive.sign = origSign
  }
})

test("exists false on 404", async () => {
  let cancelled = false
  const origFetch = globalThis.fetch
  const origSign = drive.sign
  drive.sign = async () => "https://example.test/o/missing"
  globalThis.fetch = async () => ({
    ok: false, status: 404, body: { cancel: async () => { cancelled = true } },
  })
  try {
    expect(await drive.exists("/o/missing")).toBe(false)
    expect(cancelled).toBe(true)
  } finally {
    globalThis.fetch = origFetch
    drive.sign = origSign
  }
})

test("local envelope opens on its PRF only, and survives lock", async () => {
  const mk = crypto.getRandomValues(new Uint8Array(32))
  const prf = crypto.getRandomValues(new Uint8Array(32))
  drive.mk = mk
  await drive.cacheMk(prf)
  drive.lock()
  expect(drive.mk).toBe(null)
  expect([...await drive.loadCachedMk(prf)]).toEqual([...mk])
  expect(await drive.loadCachedMk(crypto.getRandomValues(new Uint8Array(32)))).toBe(null)
})

// A copy between drives: the body travels as is, only the head changes owner.
test("rewrap: same body opens under the new master key, closes under the old", async () => {
  const a = crypto.getRandomValues(new Uint8Array(32)), b = crypto.getRandomValues(new Uint8Array(32))
  const plain = crypto.getRandomValues(new Uint8Array(70000)) // two chunks
  const ctx = await drive.beginSeal(a)
  const sealed = await drive.sealAll(ctx, plain)
  const moved = new Uint8Array(await (await drive.rewrap(new Blob([sealed]), ctx.key, b)).arrayBuffer())
  expect([...moved.subarray(64)]).toEqual([...sealed.subarray(64)])
  expect([...await drive.decrypt(moved, b)]).toEqual([...plain])
  await expect(drive.decrypt(moved, a)).rejects.toThrow()
})

// A give between two homes on one box: the giver's share carries whole paths, file keys and the apps' parts; the taker
// seals the records naming the files as its own — the giver's origin and devices are not its — and every object's key
// re-wrapped, records first, reads the parts before closing the link; the server (stubbed here as hosted/take.ts and
// account.ts do it) writes the records and moves each object under the head the taker sealed. A take cut on its way
// runs again from what the server queued; one the server finished returns without the link, gone by then.
test("take: given files become the taker's, their objects open under its key alone", async () => {
  const saved = { xfer: drive.xfer, url: drive.url, api: drive.api, origin: drive.origin, mk: drive.mk, token: drive.token }
  const box = new Map() // `<origin><path>` → sealed bytes
  let drop = 0 // the link's manifest reads that die on the way, as WebKit's fetch does on a phone ("Load failed")
  drive.xfer = async function (method, path, body) {
    const at = this.origin + path
    if (method === "PUT") { box.set(at, new Uint8Array(await new Response(body).arrayBuffer())); return { ok: true, status: 201 } }
    if (method === "GET" && /^\/share\/\w+$/.test(path) && drop && drop--) throw new TypeError("Load failed")
    if (method === "GET") { const b = box.get(at); return b ? { ok: true, status: 200, arrayBuffer: async () => b.slice().buffer } : { ok: false, status: 404 } }
    throw new Error(`xfer ${method}`)
  }
  drive.url = async (_method, path) => path
  try {
    const acl = {}
    const giver = Object.assign(Object.create(drive), { origin: "https://past.app/ann", mk: crypto.getRandomValues(new Uint8Array(32)), token: "a" })
    giver.api = async (_path, opts) => { const b = JSON.parse(opts.body); acl[b.id] = b; return { ok: true } }
    const entries = {}, plain = {}
    const add = async (path, bytes, fields = {}) => {
      const id = giver.randId()
      const k = await giver.put(`/o/${id}`, bytes)
      const tk = await giver.put(`/t/${id}`, bytes.slice(0, 3))
      entries[id] = { o: id, path, size: bytes.length, mtime: 1, k, tk, ...fields }
      plain[id] = bytes
      return id
    }
    const a = await add("/photos/2023/a.jpg", crypto.getRandomValues(new Uint8Array(70000)), { from: "partner", by: "ann-phone", people: ["Bo"] })
    const v = await add("/photos/2023/v.mp4", crypto.getRandomValues(new Uint8Array(5000)), { from: "partner", by: "ann-phone" })
    const own = await add("/photos/2023/mine.jpg", crypto.getRandomValues(new Uint8Array(100)))
    const album = giver.randId()
    entries[album] = { ...entries[a], path: "/Albums/Lake/a.jpg" }
    const rows = crypto.getRandomValues(new Uint8Array(3000))
    const rec = await giver.share({ ids: [a, v, album] }, { give: true, invite: "t0k", parts: async (put) => { await put("s", rows) } }, entries)
    expect([rec.give, rec.invite, rec.parts, acl[rec.sid].give, acl[rec.sid].ids.sort()]).toEqual([true, "t0k", ["s"], true, [`o/${a}`, `o/${a}`, `o/${v}`, `t/${a}`, `t/${a}`, `t/${v}`].sort()])

    const done = [], queue = {}, sent = [], links = [] // per headers request: its keys, the records in by then
    let state = null, cut = 0, lose = 0 // the server's take (account.ts `Take`); `cut`: the headers request refused; `lose`: the one that lands, its answer lost
    const taker = Object.assign(Object.create(drive), { origin: "https://past.app/bob", mk: crypto.getRandomValues(new Uint8Array(32)), token: "b", TAKE_HEADS: 2 })
    const journal = () => Promise.all([...box].filter(([k]) => k.startsWith(`${taker.origin}/j/`)).map(async ([, v]) => JSON.parse(new TextDecoder().decode(await taker.decrypt(v)))))
    taker.api = async (path, opts) => {
      if (path !== "/take") throw new Error(`unexpected ${path}`)
      if (!opts) return state
      const b = JSON.parse(opts.body)
      if (b.from !== "ann" || b.sid !== rec.sid) throw new Error("not this link")
      if (b.link) { links.push(b.link); return (state = { ...state, sid: b.sid, link: b.link }) }
      if (b.records) { for (const r of b.records) box.set(`${taker.origin}/${r.key}`, Buffer.from(r.body, "base64url")); return { written: b.records.length } }
      if (b.heads) {
        if (cut && !--cut) throw Object.assign(new Error("/take: box"), { status: 500 })
        sent.push([Object.keys(b.heads), (await journal()).length])
        Object.assign(queue, b.heads)
        state = { ...state, total: b.total, queued: (state.queued ?? 0) + Object.keys(b.heads).length, moved: 0 } // as account.ts counts: a chunk sent twice, twice
        if (lose && !--lose) throw Object.assign(new Error("offline"), { status: 503 })
        return { take: state }
      }
      done.push(b.sid)
      for (const [key, head] of Object.entries(queue)) {
        const src = `${giver.origin}/${key}`, dst = `${taker.origin}/${key}`
        const bytes = box.get(src) ?? box.get(dst)
        bytes.set(Buffer.from(head, "base64url"), 0)
        box.delete(src)
        box.set(dst, bytes)
      }
      return (state = { ...state, moved: state.total, taken: 1 })
    }
    const link = { host: giver.origin, from: "ann", sid: rec.sid, key: rec.key }
    cut = 2
    await expect(taker.take(link, {})).rejects.toThrow("/take: box")
    // Another device of the same drive, nothing kept on it: the link comes from the server, sealed under the drive's key.
    const other = Object.assign(Object.create(drive), { origin: taker.origin, mk: taker.mk, token: "b2", TAKE_HEADS: 2, TAKE_WAIT: 0, api: taker.api })
    lose = 1; drop = 1
    expect(await other.pendingTake()).toEqual(link)
    const have = {}
    for (const x of await journal()) drive.apply({ entries: have }, x)
    const kept = []
    const r = await other.take(await other.pendingTake(), have, () => {}, async (reader) => { kept.push([reader.link.parts, [...await reader.part("s")], done.length, await reader.part("f")]) })
    // Every record in before a header; the second run sends only what the first did not queue, each key once.
    expect([sent.map(([, records]) => records), sent.flatMap(([keys]) => keys).sort()]).toEqual([[3, 3], [`o/${a}`, `t/${a}`, `o/${v}`, `t/${v}`].sort()])
    expect(kept).toEqual([[["s"], [...rows], 0, null]]) // the parts read while the link is open, before `done`
    const mine = ({ from: _f, by: _b, ...f }) => f
    expect(Object.fromEntries((await journal()).map(({ op, id, ...f }) => [id, { op, ...f }]))).toEqual({
      [a]: { op: "put", ...mine(entries[a]) }, [v]: { op: "put", ...mine(entries[v]) }, [album]: { op: "put", ...mine(entries[album]) },
    })
    for (const id of [a, v]) {
      expect([...await taker.decrypt(box.get(`${taker.origin}/o/${id}`))]).toEqual([...plain[id]])
      expect([...await taker.decrypt(box.get(`${taker.origin}/t/${id}`))]).toEqual([...plain[id].slice(0, 3)])
      await expect(giver.decrypt(box.get(`${taker.origin}/o/${id}`))).rejects.toThrow()
    }
    expect([...box.keys()].filter((k) => /\/[ot]\//.test(k)).sort()).toEqual([`${giver.origin}/o/${own}`, `${giver.origin}/t/${own}`, ...[a, v].flatMap((id) => [`${taker.origin}/o/${id}`, `${taker.origin}/t/${id}`])].sort())
    expect([r, done, links.length]).toEqual([{ recs: [], take: { sid: rec.sid, link: links[0], total: 2, queued: 4, moved: 2, taken: 1 } }, [rec.sid], 1])
    expect([await other.take(link, have), await other.pendingTake(), done.length]).toEqual([r, null, 1])
  } finally { Object.assign(drive, saved) }
})

test("apply: rm and superseding put move entries to trash, restore brings them back", () => {
  const st = {
    entries: {
      a: { path: "/x/one.txt", size: 1, mtime: 10 },
      b: { path: "/x/two.txt", size: 2, mtime: 20 },
      c: { path: "/keep.txt", size: 3, mtime: 30 },
    },
    tomb: {}, trash: {},
  }
  drive.apply(st, { op: "rm", id: "a" }, 100)
  drive.apply(st, { op: "rm", ids: ["b"] }, 200)
  expect(st.entries).toEqual({ c: { path: "/keep.txt", size: 3, mtime: 30 } })
  expect(st.tomb).toEqual({ "/x/one.txt": 100, "/x/two.txt": 200 })
  expect(st.trash).toEqual({ a: { path: "/x/one.txt", size: 1, mtime: 10, at: 100 }, b: { path: "/x/two.txt", size: 2, mtime: 20, at: 200 } })
  // A put over a deleted path revives the path; over a live path it supersedes (old one → trash).
  drive.apply(st, { op: "put", id: "d", path: "/x/one.txt", size: 5, mtime: 300, k: "K" }, 300)
  expect(st.tomb).toEqual({ "/x/two.txt": 200 })
  expect(st.entries.d).toEqual({ path: "/x/one.txt", size: 5, mtime: 300, k: "K" })
  drive.apply(st, { op: "put", id: "e", path: "/keep.txt", size: 4, mtime: 400 }, 400)
  expect(st.entries.c).toBeUndefined()
  expect(st.trash.c).toEqual({ path: "/keep.txt", size: 3, mtime: 30, at: 400 })
  // Restore = a put with the trashed id; the live file at that path yields its place.
  const { at, ...t } = st.trash.c
  drive.apply(st, { op: "put", id: "c", ...t }, 500)
  expect(st.entries.c).toEqual({ path: "/keep.txt", size: 3, mtime: 30 })
  expect(st.trash.c).toBeUndefined()
  expect(st.trash.e).toMatchObject({ path: "/keep.txt", at: 500 })
  // Maps absent from the state are simply not tracked (shells replay entries only).
  const bare = { entries: { z: { path: "/z", size: 1, mtime: 1 } } }
  drive.apply(bare, { op: "rm", id: "z" }, 1)
  expect(bare).toEqual({ entries: {} })
})

test("apply: mv renames a file and a whole folder prefix", () => {
  const st = { entries: {
    a: { path: "/docs/a.txt", size: 1, mtime: 1 },
    b: { path: "/docs/sub/b.txt", size: 2, mtime: 2 },
    c: { path: "/docsother.txt", size: 3, mtime: 3 },
  } }
  drive.apply(st, { op: "mv", from: "/docs", to: "/archive" })
  expect(st.entries).toEqual({
    a: { path: "/archive/a.txt", size: 1, mtime: 1 },
    b: { path: "/archive/sub/b.txt", size: 2, mtime: 2 },
    c: { path: "/docsother.txt", size: 3, mtime: 3 },
  })
  drive.apply(st, { op: "mv", from: "/archive/a.txt", to: "/archive/renamed.txt" })
  expect(st.entries.a.path).toBe("/archive/renamed.txt")
})

// Journals replay in key order across devices: a put may land before the row of the device that wrote it, and a
// rename (a new row) must not lose what the puts said about it. Rows ride `meta` so a build without `devices`
// skips them — an unknown op would have landed as a pathless entry and been compacted into the shared index.
test("apply: devices keep last-put time through late rows and renames", () => {
  const st = { entries: {}, devices: {} }
  drive.apply(st, { op: "put", id: "a", path: "/a", size: 1, mtime: 1, by: "d1" }, 100)
  expect(st.devices).toEqual({ d1: { seen: 100 } })
  drive.apply(st, { op: "meta", d: { d1: { model: "iPhone15,2", cred: "c1" } } }, 50)
  drive.apply(st, { op: "put", id: "b", path: "/b", size: 1, mtime: 1, by: "d1" }, 200)
  drive.apply(st, { op: "meta", d: { d1: { model: "iPhone15,2", cred: "c1", name: "Work phone" } } }, 300)
  expect(st.devices).toEqual({ d1: { seen: 200, model: "iPhone15,2", cred: "c1", name: "Work phone" } })
  drive.apply(st, { op: "meta", d: { d1: null } }, 400) // forgotten: gone until it writes again
  expect(st.devices).toEqual({})
  drive.apply(st, { op: "put", id: "c", path: "/c", size: 1, mtime: 1, by: "d1" }, 500)
  expect(st.devices).toEqual({ d1: { seen: 500 } })
  const bare = { entries: {} }
  drive.apply(bare, { op: "meta", d: { d2: { model: "x" } } })
  drive.apply(bare, { op: "put", id: "c", path: "/c", size: 1, mtime: 1, by: "d2" }, 1)
  expect(bare).toEqual({ entries: { c: { path: "/c", size: 1, mtime: 1, by: "d2" } } })
})

test("revertRecords: one rm for the new, a put for the missing or moved, nothing for the same", () => {
  const entries = { a: { path: "/a", size: 1, mtime: 1 }, b: { path: "/b2", size: 2, mtime: 2 }, n: { path: "/new", size: 9, mtime: 9 } }
  const past = { a: { path: "/a", size: 1, mtime: 1 }, b: { path: "/b", size: 2, mtime: 2, t: 5 }, g: { path: "/gone", size: 3, mtime: 3, k: "K" } }
  expect(drive.revertRecords(entries, past)).toEqual([
    { op: "rm", ids: ["n"] },
    { op: "put", id: "b", path: "/b", size: 2, mtime: 2, t: 5 },
    { op: "put", id: "g", path: "/gone", size: 3, mtime: 3, k: "K" },
  ])
  expect(drive.revertRecords(past, past)).toEqual([])
})

// Sharing end to end against a real authorizer (fs store): the owner shares a folder,
// a reader with only the link reads bytes, follows the owner's edits, loses access on revoke.
test("share: reader follows a prefix share until revoke", async () => {
  const ROOT = import.meta.dir
  const root = mkdtempSync(join(tmpdir(), "drive-share-"))
  const mk = crypto.getRandomValues(new Uint8Array(32))
  const code = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("")
  const material = new TextEncoder().encode(code)
  const hk = await crypto.subtle.importKey("raw", material, "HKDF", false, ["deriveBits"])
  const proof = Buffer.from(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode("drive-recovery-proof") }, hk, 256)).toString("base64url")
  drive.mk = mk
  const envelope = await drive.sealMK(material)
  drive.mk = null
  mkdirSync(join(root, ".auth"), { recursive: true })
  writeFileSync(join(root, ".auth", "state.json"), JSON.stringify({ recovery: { pub: "", envelope, proof, label: "recovery", counter: 0, at: 0 } }))
  // PORT=0: the server binds what the OS picks and says so; stdout keeps draining after it, since a full pipe stalls
  // the server. A port probed then freed for it raced every other process on the machine: the server lost it.
  const proc = Bun.spawn([process.execPath, join(ROOT, "cli/past.ts"), "serve"], {
    cwd: ROOT, env: { ...process.env, STORE: "fs", DRIVE_ROOT: root, PORT: "0", TLS_CERT: "", TLS_KEY: "" }, stdout: "pipe", stderr: "ignore",
  })
  afterAll(() => proc.kill())
  const port = Promise.withResolvers()
  void (async () => {
    let said = "", found = false
    for await (const chunk of proc.stdout) {
      if (found) continue
      said += new TextDecoder().decode(chunk)
      const m = said.match(/listening on :(\d+)/)
      if (m) { found = true; port.resolve(m[1]) }
    }
    port.reject(new Error(`past serve exited ${await proc.exited} before listening: ${said}`))
  })()
  const origin = `http://127.0.0.1:${await port.promise}`
  const real = globalThis.fetch
  globalThis.fetch = (input, init) => real(typeof input === "string" && input.startsWith("/") ? origin + input : input, init)
  try {
    await drive.recover(code)
    const entries = {}
    const add = async (path, text, withKey = false) => {
      const id = drive.randId()
      const bytes = new TextEncoder().encode(text)
      const k = await drive.put(`/o/${id}`, bytes)
      await drive.journal({ op: "put", id, o: id, path, size: bytes.length, mtime: 1, ...(withKey ? { k } : {}) })
      entries[id] = { o: id, path, size: bytes.length, mtime: 1, ...(withKey ? { k } : {}) }
      return id
    }
    const a = await add("/trip/a.txt", "alpha")
    const b = await add("/trip/sub/b.txt", "bravo", true) // key journaled at upload: no head read
    const c = await add("/other/c.txt", "charlie")
    await drive.put(`/t/${a}`, new TextEncoder().encode("thumb-a")) // thumb travels with its own key
    entries[a].ph = "p" // a staged placeholder is the hint that t/<id> exists
    const rec = await drive.share({ prefix: "/trip" }, {}, entries)
    const loaded = await drive.loadDrive()
    expect(loaded.shares).toEqual({ [rec.sid]: rec })
    expect(loaded.entries[a]).toMatchObject({ k: entries[a].k, tk: entries[a].tk }) // learned keys were journaled as a meta patch
    expect(Object.keys(entries[a]).sort()).toEqual(["k", "mtime", "o", "path", "ph", "size", "tk"])
    expect(entries[b].tk).toBeUndefined()
    // Compaction moves keys off the boot path into /.keys; the next publish reads no head.
    await drive.compact(loaded, loaded.version)
    const compacted = await drive.loadDrive()
    expect(compacted.entries[a]).toEqual({ o: a, path: "/trip/a.txt", size: 5, mtime: 1 })
    drive._keys = null
    expect((await drive.loadKeys())[a]).toEqual({ k: entries[a].k, tk: entries[a].tk })
    const heads = drive.headerKey
    drive.headerKey = async () => { throw new Error("head read after compaction") }
    try { await drive.publishShare(rec, compacted.entries) } finally { drive.headerKey = heads }

    // A device cache paints before the journal listing answers (a held listing: the paint is already in), and
    // its delta repaints before .index is even asked for. The truth the store replays is the same whether the
    // cache trails the index (its delta is a tail of the one in hand) or leads it (this device synced after the
    // last compaction: listed again); a cache already at the truth paints once.
    await drive.journal({ op: "meta", m: { [c]: { note: "delta" } } })
    const truth = await drive.loadDrive()
    expect(truth.entries[c].note).toBe("delta")
    const gets = []
    const { get, journalSince } = drive
    drive.get = function (path) { gets.push(path); return get.call(this, path) }
    let release = null // holds the boot's first listing; later ones (an index behind the cache) pass
    drive.journalSince = function (v) { return release ? journalSince.call(this, v) : new Promise((r) => { release = () => r(journalSince.call(this, v)) }) }
    try {
      for (const cached of [compacted, truth]) {
        gets.length = 0
        release = null
        const cold = structuredClone({ entries: cached.entries, trash: cached.trash, version: cached.version })
        const paints = []
        const seeding = drive.loadDrive((view) => paints.push({ ...structuredClone(view), at: gets.includes("/.index") }), structuredClone(cold))
        await Bun.sleep(0)
        expect(paints).toEqual([{ ...cold, at: false }])
        release()
        const seeded = await seeding
        const warm = { entries: truth.entries, trash: truth.trash, version: truth.version, at: false }
        expect(paints).toEqual(cached === truth ? [warm] : [{ ...cold, at: false }, warm])
        expect(seeded).toEqual(truth)
      }
    } finally { Object.assign(drive, { get, journalSince }) }
    const reader = Object.assign(Object.create(drive), { token: null, mk: null, link: null, _signQ: null })
    const m = await reader.openShare(rec.sid, rec.key)
    expect(m.name).toBe("trip")
    expect(Object.fromEntries(Object.entries(m.files).map(([id, f]) => [id, f.path]))).toEqual({ [a]: "/a.txt", [b]: "/sub/b.txt" })
    expect(new TextDecoder().decode(await reader.get(`/o/${a}`))).toBe("alpha")
    expect(new TextDecoder().decode(await reader.get(`/t/${a}`))).toBe("thumb-a")
    await expect(reader.get(`/t/${b}`)).rejects.toMatchObject({ status: 404 })
    await expect(reader.rawGet(`/o/${c}`)).rejects.toMatchObject({ status: 403 })
    await expect(reader.put("/o/x", new Uint8Array(1), reader.link.key)).rejects.toThrow()

    // Owner edits under the prefix: the reader's next open sees the new file.
    const d = await add("/trip/d.txt", "delta")
    await drive.syncShares({ [rec.sid]: rec }, entries)
    expect(entries[d].k).toBeDefined()
    expect(Object.keys((await reader.openShare(rec.sid, rec.key)).files).sort()).toEqual(Object.keys(m.files).concat(d).sort())
    expect(new TextDecoder().decode(await reader.get(`/o/${d}`))).toBe("delta")

    // Following: an absolute link mounts a reader on its own origin; get() routes mounted ids there.
    const follow = await drive.followLink(`${origin}/s/${rec.sid}#${rec.key}`)
    expect(follow).toEqual({ op: "follow", sid: rec.sid, key: rec.key, host: origin, name: "trip" })
    await drive.journal(follow)
    expect((await drive.loadDrive()).shares).toEqual({ [rec.sid]: rec, [`follow:${rec.sid}`]: follow })
    const mount = await drive.mountShare(follow.host, follow.sid, follow.key)
    drive.mounts = { [a]: mount }
    expect(new TextDecoder().decode(await drive.get(`/o/${a}`))).toBe("alpha")
    drive.mounts = {}
    await expect(drive.followLink(`${origin}/s/${rec.sid}`)).rejects.toThrow("not a share link")
    await drive.journal({ op: "unfollow", sid: rec.sid })

    await drive.unshare(rec.sid)
    await expect(reader.openShare(rec.sid, rec.key)).rejects.toMatchObject({ status: 404 })
    expect((await drive.loadDrive()).shares).toEqual({})

    // Password: the fragment alone is not enough; a follow stores the derived key, not the password.
    const pw = await drive.share({ ids: [a] }, { password: "sésame" }, entries)
    expect(pw.pw).toBe(true)
    await expect(reader.openShare(pw.sid, pw.key)).rejects.toMatchObject({ status: 401, message: "password required" })
    await expect(reader.openShare(pw.sid, pw.key, "nope")).rejects.toMatchObject({ status: 401, message: "wrong password" })
    expect(Object.values((await reader.openShare(pw.sid, pw.key, "sésame")).files).map((f) => f.path)).toEqual(["/a.txt"])
    const pwFollow = await drive.followLink(`${origin}/s/${pw.sid}#${pw.key}`, "sésame")
    expect(pwFollow.key).toBe(pw.wrap)

    // Retention. First compaction of the day: x/<day> snapshot, journal folded up to its
    // version, unreferenced objects older than LEFTOVER_AGE gone, young orphans spared. An old
    // object named by an entry's `o` (a link, id ≠ object) stays.
    const old = new Date(Date.now() - 40 * 864e5)
    await drive.put("/o/orphanold", new Uint8Array(3))
    await drive.put("/o/orphannew", new Uint8Array(3))
    await drive.put("/o/shared", new Uint8Array(3))
    const l = drive.randId()
    await drive.journal({ op: "put", id: l, o: "shared", path: "/trip/l.txt", size: 3, mtime: 1 })
    await drive.put("/x/2020-01-01", new Uint8Array(3))
    utimesSync(join(root, "o", "orphanold"), old, old)
    utimesSync(join(root, "o", "shared"), old, old)
    utimesSync(join(root, "x", "2020-01-01"), old, old)
    const before = await drive.loadDrive()
    expect((await drive.ls("/j")).length).toBeGreaterThan(2)
    const tRm = Date.now()
    await drive.compact({ ...before, maintAt: "" }, before.version) // force today's pass (the keys test already ran one)
    const today = new Date().toISOString().slice(0, 10)
    expect((await drive.ls("/x")).map((o) => o.path)).toEqual([`/x/${today}`])
    expect((await drive.journalSince("")).map(([, r]) => r)).toEqual([{ op: "meta", fold: before.version }]) // everything up to the snapshot version is inside it; the fold left its mark
    expect((await drive.ls("/o")).map((o) => o.path.slice(3)).sort()).toEqual([a, b, c, d, "orphannew", "shared"].sort())
    const after = await drive.loadDrive()
    expect(after.maintAt).toBe(today)
    expect(Object.keys(after.entries).sort()).toEqual([a, b, c, d, l].sort())
    // Same day again: no second snapshot, no maintenance pass (the orphan would still be young anyway).
    await drive.compact(after, after.version)
    expect((await drive.ls("/x")).length).toBe(1)

    // stateAt: snapshot + journal up to t. Before the snapshot's version: folded, no history.
    await drive.journal({ op: "rm", id: a })
    const now = await drive.stateAt(Date.now())
    expect(now.entries[a]).toBeUndefined()
    expect(now.trash[a]).toMatchObject({ path: "/trip/a.txt" })
    const then = await drive.stateAt(tRm)
    expect(then.entries[a]).toMatchObject({ path: "/trip/a.txt" })
    expect(then.trash).toEqual({})
    await expect(drive.stateAt(Date.parse("2020-06-01"))).rejects.toThrow("no history that far back")
    // A move is history too — a folder's at that: before it the old paths, after it the new, the same objects.
    const tMv = Date.now()
    await Bun.sleep(2) // journal keys are wall-clock ms: the move must land on a later tick than `tMv`, or it is "at" it
    await drive.journal({ op: "mv", from: "/trip", to: "/moved" })
    expect([(await drive.stateAt(tMv)).entries[b].path, (await drive.stateAt(Date.now())).entries[b].path]).toEqual(["/trip/sub/b.txt", "/moved/sub/b.txt"])

    // Purge: out of the trash for good, bytes gone now — except an object another entry still names.
    const twin = drive.randId()
    await drive.journal({ op: "put", id: twin, o: "shared", path: "/trip/twin.txt", size: 3, mtime: 1 }) // a second name for "shared"
    await drive.journal({ op: "rm", id: l })
    const trashed = await drive.loadDrive()
    expect(Object.keys(trashed.trash).sort()).toEqual([a, l].sort())
    await drive.purge(trashed, [a, l])
    const purged = await drive.loadDrive()
    expect(purged.trash).toEqual({})
    expect(purged.entries[twin]).toMatchObject({ o: "shared" })
    expect((await drive.ls("/o")).map((o) => o.path.slice(3)).sort()).toEqual([b, c, d, "orphannew", "shared"].sort())
    expect(await drive.ls("/t")).toEqual([])

    // Empty trash resets the history: the state as of the listing is the one snapshot, the journal under it folded —
    // nothing before it to travel to. A record another device wrote after the listing survives. A cache from before
    // the fold reads the index (the mark rides its head), not its own replay, which would keep the purged in the trash.
    const listed = await drive.loadDrive()
    const late = drive.randId()
    await drive.journal({ op: "put", id: late, o: b, path: "/moved/late.txt", size: 5, mtime: 1 })
    await drive.resetHistory(listed, listed.version)
    expect((await drive.ls("/x")).map((o) => o.path)).toEqual([`/x/${today}`])
    expect((await drive.journalSince("")).map(([, r]) => r.op === "put" ? r.id : r)).toEqual([late, { op: "meta", fold: listed.version }])
    await expect(drive.stateAt(tRm)).rejects.toThrow("no history that far back")
    const reset = await drive.loadDrive()
    expect([reset.trash, Object.keys(reset.entries).sort()]).toEqual([{}, [b, c, d, twin, late].sort()])
    const fromStale = await drive.loadDrive(null, trashed)
    expect([fromStale.fromCache, fromStale.trash, !!fromStale.entries[late]]).toEqual([undefined, {}, true])
  } finally {
    globalThis.fetch = real
    drive.lock()
  }
})

test("url reuses a cap until e=, sign ignores abort", async () => {
  const real = globalThis.fetch
  const calls = []
  drive.origin = ""
  drive.token = "t"
  drive._caps = null
  globalThis.fetch = async (url) => {
    calls.push(String(url))
    const e = Date.now() + 300_000
    return new Response(JSON.stringify({ url: `/o/x?m=GET&e=${e}&s=1` }), { status: 200, headers: { "content-type": "application/json" } })
  }
  try {
    const a = new AbortController()
    const u1 = await drive.url("GET", "/t/a")
    const u2 = await drive.url("GET", "/t/a", { signal: a.signal })
    a.abort()
    const u3 = await drive.url("GET", "/t/a")
    expect(u1).toBe(u2)
    expect(u2).toBe(u3)
    expect(calls.filter((u) => u.includes("/sign")).length).toBe(1)
    await drive.url("GET", "/t/b")
    expect(calls.filter((u) => u.includes("/sign")).length).toBe(2)
  } finally {
    globalThis.fetch = real
    drive.lock()
  }
})

// The economics of the hosted drive: every /sign is one Durable Object request, so a screenful
// — or a whole gallery — must cost one round trip, not one per object.
test("concurrent signs share one POST /sign, 512 per call", async () => {
  const real = globalThis.fetch
  const posts = []
  drive.origin = ""
  drive.token = "t"
  drive._caps = null
  globalThis.fetch = async (url, init) => {
    const e = Date.now() + 300_000
    if (init?.method === "POST") {
      const items = JSON.parse(String(init.body)).items
      posts.push(items.length)
      return Response.json({ urls: items.map((it) => `/o/${it.path.slice(1)}?m=GET&e=${e}&s=1`) })
    }
    posts.push(1)
    return Response.json({ url: `/o/one?m=GET&e=${e}&s=1` })
  }
  try {
    const urls = await Promise.all(Array.from({ length: 600 }, (_, i) => drive.url("GET", `/t/${i}`)))
    expect(posts).toEqual([512, 88])
    expect(new Set(urls).size).toBe(600) // one cap per object, no reuse across paths
  } finally {
    globalThis.fetch = real
    drive.lock()
  }
})

test("authorizer 500 pauses further api calls", async () => {
  const real = globalThis.fetch
  let n = 0
  drive.origin = ""
  drive.token = "t"
  globalThis.fetch = async () => {
    n++
    return new Response(JSON.stringify({ error: "no" }), { status: 500, headers: { "content-type": "application/json" } })
  }
  try {
    await expect(drive.api("/ls")).rejects.toMatchObject({ status: 500 })
    await expect(drive.api("/ls")).rejects.toMatchObject({ status: 503 })
    expect(n).toBe(1)
  } finally {
    globalThis.fetch = real
    drive.lock()
  }
})

// A page paints ahead of its unlock (the demo's frame on a ?q= scene): a read goes out with no session, the session
// lands while it is in flight, and its 401 must not lock the session that just opened. One sent with the session and
// refused is the session dying.
test("a 401 locks the session only when the request carried it", async () => {
  const real = globalThis.fetch
  drive.origin = ""
  drive.token = null
  drive.mk = crypto.getRandomValues(new Uint8Array(32))
  const denied = () => new Response(JSON.stringify({ error: "session required" }), { status: 401, headers: { "content-type": "application/json" } })
  globalThis.fetch = async () => { drive.token = "fresh"; return denied() } // the session lands while the read is out
  try {
    await expect(drive.api("/ls")).rejects.toMatchObject({ status: 401 })
    expect([drive.token, !!drive.mk]).toEqual(["fresh", true])
    globalThis.fetch = async () => denied()
    await expect(drive.api("/ls")).rejects.toMatchObject({ status: 401 })
    expect([drive.token, drive.mk]).toEqual([null, null])
  } finally {
    globalThis.fetch = real
    drive.lock()
  }
})

test("a dead link backs off like a busy authorizer; navigator.onLine false alone stops nothing", async () => {
  const real = globalThis.fetch
  const nav = Object.getOwnPropertyDescriptor(globalThis, "navigator")
  let n = 0
  drive.origin = ""
  drive.token = "t"
  globalThis.fetch = async () => { n++; throw new TypeError("Failed to fetch") }
  try {
    await expect(drive.api("/ls")).rejects.toMatchObject({ status: 503 })
    await expect(drive.api("/ls")).rejects.toMatchObject({ status: 503 })
    expect(n).toBe(1)
    // An iOS web view reports offline while its network answers: the request goes, the network has the last word.
    drive._pauseUntil = 0
    Object.defineProperty(globalThis, "navigator", { value: { onLine: false }, configurable: true })
    globalThis.fetch = async () => { n++; return Response.json({ ok: true }) }
    expect([await drive.api("/ls"), n]).toEqual([{ ok: true }, 2])
  } finally {
    globalThis.fetch = real
    if (nav) Object.defineProperty(globalThis, "navigator", nav)
    else delete globalThis.navigator
    drive.lock()
  }
})

// Offline writes wait as sealed bytes and go up in order — objects, then the records naming them — the moment the
// network answers; a record written offline is then a journal entry like any other device's.
test("offline put queues; flush uploads objects before records, in key order", async () => {
  const real = globalThis.fetch
  const puts = []
  const cache = () => { const mem = new Map(); return { put: async (k, r) => { mem.set(k, new Uint8Array(await r.arrayBuffer())) }, match: async (k) => (mem.has(k) ? new Response(mem.get(k)) : undefined), delete: async (k) => mem.delete(k), keys: async () => [...mem.keys()].map((k) => ({ url: `http://x${k}` })) } }
  const named = {}
  globalThis.caches = { open: async (n) => (named[n] ??= cache()) }
  drive.origin = ""
  drive.token = "t"
  drive.mk = crypto.getRandomValues(new Uint8Array(32))
  drive._caps = null
  globalThis.fetch = async (url, init) => {
    if (drive._pauseUntil) throw new TypeError("Failed to fetch")
    if (String(url).includes("/sign")) return Response.json({ url: `/o${decodeURIComponent(String(url).split("path=")[1])}?m=PUT&e=${Date.now() + 300_000}` })
    puts.push(String(url).replace(/^\/o/, "").replace(/\?.*/, ""))
    return new Response(null, { status: 200 })
  }
  try {
    drive._pauseUntil = Date.now() + 60_000
    const k = await drive.put("/o/abc", new Uint8Array([1, 2, 3]))
    const j1 = await drive.journal({ op: "put", id: "abc", o: "abc", path: "/a", k })
    const j2 = await drive.journal({ op: "rm", id: "abc" })
    expect(await drive.queue.size()).toBe(3)
    expect(puts).toEqual([])
    expect([...await drive.get("/o/abc")]).toEqual([1, 2, 3]) // opens from the device meanwhile
    drive._pauseUntil = 0
    expect(await drive.queue.flush()).toBe(3)
    expect(puts).toEqual(["/o/abc", `/j/${j1}`, `/j/${j2}`])
    expect(await drive.queue.size()).toBe(0)
  } finally {
    globalThis.fetch = real
    delete globalThis.caches
    drive.lock()
  }
})

// The replay applies records in key order, and a meta replaces its fields whole: records this page writes in one
// millisecond must sort as they were written, or the earlier undoes the later (two twins' `aka` lost one name).
test("journal keys sort in write order, many in one millisecond", async () => {
  const put = drive.put, now = Date.now
  drive.put = async () => {}
  Date.now = () => 1_790_000_000_000
  try {
    const keys = []
    for (let i = 0; i < 50; i++) keys.push(await drive.journal({ op: "meta", m: {} }))
    expect(keys.toSorted()).toEqual(keys)
  } finally { drive.put = put; Date.now = now }
})

// No Cache API (Bun, a private window): nothing can wait, so the write's own failure is the error, not "offline".
test("put without a queue surfaces the store's error", async () => {
  const xfer = drive.xfer
  drive.mk = crypto.getRandomValues(new Uint8Array(32))
  drive.xfer = async () => { throw new TypeError("Unable to connect") }
  try {
    await expect(drive.put("/o/abc", new Uint8Array([1]))).rejects.toThrow("Unable to connect")
  } finally {
    drive.xfer = xfer
    drive.lock()
  }
})
