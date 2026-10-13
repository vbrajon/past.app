import { expect, mock, test } from "bun:test"
import { Authz, type Route, type Take } from "./account"
import { namespace, open, type Namespace } from "./durable"

mock.module("./fleet.html", () => ({ default: "" })) // a text import in prod
mock.module("./signup.html", () => ({ default: "" }))
mock.module("./members.js", () => ({ default: "" }))
mock.module("./wish.html", () => ({ default: "" }))
// Dynamic on purpose: the mocks above must be registered before the modules resolve their imports.
const worker = (await import("./worker")).default

// The box as its main account sees it: every home under `/<handle>/`, the WebDAV verbs with the statuses the real one
// answers (Apache mod_dav on a Storage Box): MOVE 404 without a source, 412 onto an existing target with `Overwrite: F`,
// 500 without the target's parent; MKCOL 405 on an existing collection; PUT with `Content-Range` patches in place.
const MAIN = "u7.your-storagebox.de"
const files = new Map<string, Uint8Array>()
const dirs = new Set<string>()
const verbs: string[] = []
let down = 0 // the box's next MOVEs answer 503
const parent = (p: string) => p.replace(/\/[^/]+\/?$/, "")
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
  if (u.hostname !== MAIN) return realFetch(input, init)
  const method = init?.method ?? "GET", h = new Headers(init?.headers), path = u.pathname
  verbs.push(`${method} ${path}`)
  if (h.get("authorization") !== `Basic ${btoa("u7:mainpass")}`) return new Response(null, { status: 401 })
  const dir = path.endsWith("/") ? path.slice(0, -1) : null
  if (method === "GET" || method === "HEAD") {
    const v = files.get(path)
    if (!v) return new Response(null, { status: 404 })
    const r = h.get("range")?.match(/^bytes=(\d+)-(\d+)$/)
    if (!r) return new Response(method === "HEAD" ? null : v)
    return new Response(method === "HEAD" ? null : v.slice(Number(r[1]), Number(r[2]) + 1), { status: 206 })
  }
  if (method === "MKCOL") {
    if (dirs.has(dir!)) return new Response(null, { status: 405 })
    if (!dirs.has(parent(dir!))) return new Response(null, { status: 409 })
    dirs.add(dir!)
    return new Response(null, { status: 201 })
  }
  if (method === "PUT") {
    if (!dirs.has(parent(path))) return new Response(null, { status: 409 })
    const body = new Uint8Array(await new Response(init!.body).arrayBuffer())
    const range = h.get("content-range")?.match(/^bytes (\d+)-(\d+)\/\*$/)
    const old = files.get(path)
    if (!range) { files.set(path, body); return new Response(null, { status: old ? 204 : 201 }) }
    const next = new Uint8Array(Math.max(old?.length ?? 0, Number(range[2]) + 1))
    next.set(old ?? new Uint8Array()); next.set(body, Number(range[1]))
    files.set(path, next)
    return new Response(null, { status: old ? 204 : 201 })
  }
  if (method === "DELETE") return new Response(null, { status: files.delete(path) ? 204 : 404 })
  if (method === "MOVE" || method === "COPY") {
    if (down > 0) { down--; return new Response(null, { status: 503 }) }
    const to = new URL(h.get("destination")!).pathname
    if (h.get("overwrite") !== "F") return new Response(null, { status: 400 }) // take.ts never overwrites
    if (dir) { // a collection: its files and its sub-collections go with it
      const dest = to.slice(0, -1)
      if (!dirs.has(dir)) return new Response(null, { status: 404 })
      if (dirs.has(dest)) return new Response(null, { status: 412 })
      if (!dirs.has(parent(dest))) return new Response(null, { status: 500 })
      for (const d of [...dirs]) if (d === dir || d.startsWith(`${dir}/`)) { dirs.add(dest + d.slice(dir.length)); if (method === "MOVE") dirs.delete(d) }
      for (const [k, v] of [...files]) if (k.startsWith(`${dir}/`)) { files.set(dest + k.slice(dir.length), v); if (method === "MOVE") files.delete(k) }
      return new Response(null, { status: 201 })
    }
    const v = files.get(path)
    if (!v) return new Response(null, { status: 404 })
    if (files.has(to)) return new Response(null, { status: 412 })
    if (!dirs.has(parent(to))) return new Response(null, { status: 500 })
    files.set(to, v)
    if (method === "MOVE") files.delete(path)
    return new Response(null, { status: 201 })
  }
  return new Response(null, { status: 405 })
}) as typeof fetch

// The giver's side and the sessions as bags of state: where each home is, who is signed in, the giver's give links.
// The receivers are real account objects (account.ts) over SQLite — their queue, their drain — their alarm theirs to
// ring only when a test says so (`ring`).
const SID = "0123456789abcdef0123456789abcdef"
const place = (sub: string): Route => ({ placement: { url: `https://${sub}.your-storagebox.de`, user: sub, pass: "subpass" }, capKey: "AA" })
const routes: Record<string, Route> = { gil: place("u7-sub1"), ria: place("u7-sub2"), far: place("u8-sub1") }
const shares: Record<string, { ids: string[]; taken?: number }> = {}
let accounts: Namespace<Authz>
const env = {
  ASSETS: {} as never, APEX: "past.app", BOX_MAIN: JSON.stringify({ u7: "mainpass" }) as string | undefined,
  AUTHZ: { idFromName: (n: string) => n, get: (h: string) => ({
    owner: async (auth: string) => auth === `Bearer ${h}`,
    route: async () => routes[h] ?? null,
    given: async (sid: string, keys: string[]) => { const s = shares[`${h}/${sid}`]; return s && !s.taken ? keys.filter((k) => s.ids.includes(k)) : [] },
    taken: async (sid: string) => { const s = shares[`${h}/${sid}`]; if (!s) return "no give"; if (!s.taken && s.ids.some((k) => files.has(`/${h}/${k}`))) return "still here"; s.taken ??= Date.now(); return "taken" },
    takeQueue: (from: string, sid: string, patches: Record<string, Uint8Array>, total: number) => accounts.get(h).takeQueue(from, sid, patches, total),
    takeLink: (from: string, sid: string, link: string) => accounts.get(h).takeLink(from, sid, link),
    takeClose: (from: string, sid: string) => accounts.get(h).takeClose(from, sid),
    takeStatus: () => accounts.get(h).takeStatus(),
  }) } as never,
}
// A fresh receiver: `h` remembered as `place` does, nothing queued.
async function receiver(h = "ria") {
  accounts = namespace(open(":memory:"), "Authz", (s) => new Authz({ storage: { ...s.storage, getAlarm: async () => null, setAlarm: async () => {} } }, env as never))
  await accounts.get(h).place(routes[h]!.placement, { handle: h })
}
const ring = (h = "ria") => accounts.get(h).alarm()
const status = async (h = "ria") => (await accounts.get(h).takeStatus()) as Take
const take = (who: string, body: unknown, token = who) => worker.fetch(new Request(`https://past.app/${who}/take`, { method: "POST", headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) }), env as never)
const b = (s: string) => new TextEncoder().encode(s)
const cat = (...parts: Uint8Array[]) => { const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0)); let at = 0; for (const p of parts) { out.set(p, at); at += p.length } return out }
const header = (fill: number) => cat(b("DRV1"), new Uint8Array(60).fill(fill))
const snapshot = () => ({ files: Object.fromEntries([...files].sort(([x], [y]) => x.localeCompare(y))), dirs: [...dirs].sort() })

const SMALL = "a".repeat(32), BIG = "b".repeat(32), GONE = "c".repeat(32), KEPT = "d".repeat(32)
const manifest = b(`{"parts":2,"psize":80,"size":150}`)
function seed() {
  files.clear(); dirs.clear()
  for (const d of ["/gil", "/gil/o", "/gil/o/.p", `/gil/o/.p/${BIG}`, "/gil/t", "/gil/.auth", "/ria", "/far"]) dirs.add(d)
  files.set(`/gil/o/${SMALL}`, cat(header(1), b("small-body")))
  files.set(`/gil/t/${SMALL}`, cat(header(2), b("thumb")))
  files.set(`/gil/o/${BIG}`, manifest)
  files.set(`/gil/o/.p/${BIG}/1`, cat(header(3), b("part-one-rest...")))
  files.set(`/gil/o/.p/${BIG}/2`, b("p2".repeat(35)))
  files.set(`/gil/o/${KEPT}`, cat(header(4), b("not given")))
  files.set("/gil/.auth/state.json", b("{}"))
  shares[`gil/${SID}`] = { ids: [`o/${SMALL}`, `t/${SMALL}`, `o/${BIG}`, `o/${GONE}`] }
}
const heads = { [`o/${SMALL}`]: header(9), [`t/${SMALL}`]: header(8), [`o/${BIG}`]: header(7), [`o/${GONE}`]: header(6) }
const wire = (h: Record<string, Uint8Array>) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k, Buffer.from(v).toString("base64url")]))


test("take: the headers queue and the box is untouched; the account then moves small, parted and thumb objects with them, and again changes nothing", async () => {
  seed(); await receiver()
  const before = snapshot()
  const r = await take("ria", { from: "gil", sid: SID, heads: wire(heads), total: 3 })
  expect([r.status, ((await r.json()) as { take: Take }).take]).toEqual([200, { from: "gil", sid: SID, total: 3, queued: 4, moved: 0, missing: 0, batches: 1, at: expect.any(Number) }])
  expect(snapshot()).toEqual(before) // queued only: the device may close now
  await ring()
  expect(await status()).toMatchObject({ queued: 4, moved: 2, missing: 1 }) // files: a thumbnail travels with its original
  const after = snapshot()
  expect(after).toEqual({
    files: {
      "/gil/.auth/state.json": b("{}"),
      [`/gil/o/${KEPT}`]: cat(header(4), b("not given")),
      [`/ria/o/${BIG}`]: manifest,
      [`/ria/o/${SMALL}`]: cat(header(9), b("small-body")),
      [`/ria/o/.p/${BIG}/1`]: cat(header(7), b("part-one-rest...")),
      [`/ria/o/.p/${BIG}/2`]: b("p2".repeat(35)),
      [`/ria/t/${SMALL}`]: cat(header(8), b("thumb")),
    },
    dirs: ["/far", "/gil", "/gil/.auth", "/gil/o", "/gil/o/.p", "/gil/t", "/ria", "/ria/o", "/ria/o/.p", `/ria/o/.p/${BIG}`, "/ria/t"],
  })
  // The same headers again (a device that lost the answer): the same box.
  await take("ria", { from: "gil", sid: SID, heads: wire(heads), total: 3 })
  await ring()
  expect(snapshot()).toEqual(after)
})

// A manifest moves by copy, parts, then delete: a batch cut after any of those steps finishes on the next run.
test("take: a parted object cut short after its copy, or after its parts, finishes on the next run", async () => {
  for (const cut of ["copied", "parts moved"]) {
    seed(); await receiver()
    files.set(`/ria/o/${BIG}`, manifest); dirs.add("/ria/o"); dirs.add("/ria/o/.p")
    if (cut === "parts moved") {
      dirs.delete(`/gil/o/.p/${BIG}`); dirs.add(`/ria/o/.p/${BIG}`)
      for (const n of [1, 2]) { files.set(`/ria/o/.p/${BIG}/${n}`, files.get(`/gil/o/.p/${BIG}/${n}`)!); files.delete(`/gil/o/.p/${BIG}/${n}`) }
    }
    await take("ria", { from: "gil", sid: SID, heads: wire({ [`o/${BIG}`]: header(7) }), total: 1 })
    await ring()
    expect(await status()).toMatchObject({ moved: 1, missing: 0 })
    expect([files.has(`/gil/o/${BIG}`), files.get(`/ria/o/.p/${BIG}/1`), files.get(`/ria/o/.p/${BIG}/2`)]).toEqual([false, cat(header(7), b("part-one-rest...")), b("p2".repeat(35))])
  }
})

test("take: a box that fails a batch keeps it queued, the next ring finishes it; a thumb the receiver made meanwhile stays, the giver's goes", async () => {
  seed(); await receiver()
  dirs.add("/ria/t"); files.set(`/ria/t/${SMALL}`, cat(header(5), b("minted here")))
  await take("ria", { from: "gil", sid: SID, heads: wire(heads), total: 3 })
  down = 1
  await ring()
  expect(await status()).toMatchObject({ moved: 0, missing: 0, error: expect.stringContaining("503") })
  await ring()
  expect(await status()).toMatchObject({ moved: 2, missing: 1 })
  expect([(await status()).error, files.get(`/ria/t/${SMALL}`), files.has(`/gil/t/${SMALL}`)]).toEqual([undefined, cat(header(5), b("minted here")), false])
})

test("take: refused before a byte moves — not the receiver's session, a bad body, a key outside the link, two boxes, no main password", async () => {
  seed(); await receiver()
  const before = snapshot()
  verbs.length = 0
  const body = { from: "gil", sid: SID, heads: wire(heads), total: 3 }
  expect((await take("ria", body, "gil")).status).toBe(401)
  expect((await take("ria", { ...body, from: "ria" })).status).toBe(400)
  expect((await take("ria", { ...body, total: undefined })).status).toBe(400)
  expect((await take("ria", { ...body, heads: { [`o/${SMALL}`]: Buffer.from(b("x".repeat(64))).toString("base64url") } })).status).toBe(400) // not DRV1
  expect((await take("ria", { ...body, heads: { [`o/${SMALL}`]: Buffer.from(header(1).slice(0, 63)).toString("base64url") } })).status).toBe(400)
  expect((await take("ria", { ...body, heads: { "o/../x": body.heads[`o/${SMALL}`] } })).status).toBe(400)
  const outside = await take("ria", { ...body, heads: wire({ ...heads, [`o/${KEPT}`]: header(5) }) })
  expect([outside.status, await outside.json()]).toEqual([403, { error: "not given" }])
  await receiver("far")
  expect((await take("far", body, "far")).status).toBe(409)
  await receiver()
  env.BOX_MAIN = undefined
  expect((await take("ria", body)).status).toBe(503)
  env.BOX_MAIN = JSON.stringify({ u7: "mainpass" })
  expect([verbs, snapshot()]).toEqual([[], before])
  expect(await accounts.get("ria").takeStatus()).toBeNull() // nothing queued
})

test("take: the link the device sealed waits in the account for its other devices, the queue kept; a bad one, or another give's while this one runs, is refused", async () => {
  seed(); await receiver()
  const link = Buffer.from(cat(header(3), b("sealed link"))).toString("base64url")
  await take("ria", { from: "gil", sid: SID, heads: wire(heads), total: 3 })
  expect((await take("ria", { from: "gil", sid: SID, link })).status).toBe(200)
  const got = await worker.fetch(new Request("https://past.app/ria/take", { headers: { authorization: "Bearer ria" } }), env as never) // what another device of ria's reads
  expect(await got.json()).toEqual({ from: "gil", sid: SID, link, total: 3, queued: 4, moved: 0, missing: 0, batches: 1, at: expect.any(Number) })
  expect((await take("ria", { from: "gil", sid: SID, link: Buffer.from(b("x".repeat(80))).toString("base64url") })).status).toBe(400) // not sealed
  expect((await take("ria", { from: "gil", sid: "f".repeat(32), link })).status).toBe(409)
})

test("take: the records the device sealed land in its journal at once, through the main account; a bad one refuses the lot", async () => {
  seed(); await receiver()
  const rec = (n: number) => ({ key: `j/17918900000${n}0-abcdef`, body: Buffer.from(cat(header(n), b("sealed record"))).toString("base64url") })
  const r = await take("ria", { from: "gil", sid: SID, records: [rec(1), rec(2)] })
  expect([r.status, await r.json(), files.get("/ria/j/1791890000010-abcdef"), files.get("/ria/j/1791890000020-abcdef")]).toEqual([200, { written: 2 }, cat(header(1), b("sealed record")), cat(header(2), b("sealed record"))])
  verbs.length = 0
  expect((await take("ria", { from: "gil", sid: SID, records: [rec(3), { ...rec(4), key: "j/../o/x" }] })).status).toBe(400)
  expect((await take("ria", { from: "gil", sid: SID, records: [{ ...rec(5), body: Buffer.from(b("x".repeat(80))).toString("base64url") }] })).status).toBe(400) // not sealed
  expect(verbs).toEqual([])
})

test("take: done closes the link once the queue is empty and the objects left the giver — a done too early says so; nothing more is given after", async () => {
  seed(); await receiver()
  await take("ria", { from: "gil", sid: SID, done: true })
  await ring()
  expect(await status()).toMatchObject({ close: true, error: "some files are still with gil", fatal: true }) // nothing moved: the giver keeps its entries
  await take("ria", { from: "gil", sid: SID, heads: wire(heads), total: 3 }) // the headers after all: the stop is lifted
  await ring()
  const done = await status()
  expect(done).toMatchObject({ moved: 2, missing: 1, taken: expect.any(Number) })
  expect([done.error, done.fatal, shares[`gil/${SID}`]!.taken]).toEqual([undefined, undefined, expect.any(Number)])
  const at = shares[`gil/${SID}`]!.taken
  await take("ria", { from: "gil", sid: SID, done: true }); await ring()
  expect([shares[`gil/${SID}`]!.taken, (await status()).taken]).toEqual([at, done.taken])
  expect((await take("ria", { from: "gil", sid: SID, heads: wire(heads), total: 3 })).status).toBe(403)
  await receiver()
  await take("ria", { from: "gil", sid: "f".repeat(32), done: true }); await ring()
  expect(await status()).toMatchObject({ error: "the link is gone", fatal: true })
})
