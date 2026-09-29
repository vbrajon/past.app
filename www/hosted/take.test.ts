import { expect, mock, test } from "bun:test"
import type { Route } from "./account"

mock.module("cloudflare:workers", () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }))
mock.module("./fleet.html", () => ({ default: "" })) // a wrangler Text rule in prod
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

// Durable Objects as bags of state: where each home is, who is signed in, and the giver's give links.
const SID = "0123456789abcdef0123456789abcdef"
const place = (sub: string): Route => ({ placement: { url: `https://${sub}.your-storagebox.de`, user: sub, pass: "subpass" }, capKey: "AA" })
const routes: Record<string, Route> = { gil: place("u7-sub1"), ria: place("u7-sub2"), far: place("u8-sub1") }
const shares: Record<string, { ids: string[]; taken?: number }> = {}
const env = {
  ASSETS: {} as Fetcher, APEX: "past.app", BOX_MAIN: JSON.stringify({ u7: "mainpass" }) as string | undefined,
  AUTHZ: { idFromName: (n: string) => n, get: (h: string) => ({
    owner: async (auth: string) => auth === `Bearer ${h}`,
    route: async () => routes[h] ?? null,
    given: async (sid: string, keys: string[]) => { const s = shares[`${h}/${sid}`]; return s && !s.taken ? keys.filter((k) => s.ids.includes(k)) : [] },
    taken: async (sid: string) => { const s = shares[`${h}/${sid}`]; if (!s) return "no give"; if (!s.taken && s.ids.some((k) => files.has(`/${h}/${k}`))) return "still here"; s.taken ??= Date.now(); return "taken" },
  }) } as never,
}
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

test("take: small objects, a parted one and a thumb move from the giver's home to the receiver's with new headers; again changes nothing", async () => {
  seed()
  const r = await take("ria", { from: "gil", sid: SID, heads: wire(heads) })
  expect(r.status).toBe(200)
  const out = await r.json() as { moved: string[]; missing: string[] }
  expect([out.moved.sort(), out.missing]).toEqual([[`o/${SMALL}`, `o/${BIG}`, `t/${SMALL}`], [`o/${GONE}`]])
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
  // The same batch again (a device that lost the answer): the same answer, the same box.
  const again = await (await take("ria", { from: "gil", sid: SID, heads: wire(heads) })).json() as typeof out
  expect([again.moved.sort(), again.missing]).toEqual([out.moved, out.missing])
  expect(snapshot()).toEqual(after)
})

// A manifest moves by copy, parts, then delete: a batch cut after any of those steps finishes on the next run.
test("take: a parted object cut short after its copy, or after its parts, finishes on the next run", async () => {
  for (const cut of ["copied", "parts moved"]) {
    seed()
    files.set(`/ria/o/${BIG}`, manifest); dirs.add("/ria/o"); dirs.add("/ria/o/.p")
    if (cut === "parts moved") {
      dirs.delete(`/gil/o/.p/${BIG}`); dirs.add(`/ria/o/.p/${BIG}`)
      for (const n of [1, 2]) { files.set(`/ria/o/.p/${BIG}/${n}`, files.get(`/gil/o/.p/${BIG}/${n}`)!); files.delete(`/gil/o/.p/${BIG}/${n}`) }
    }
    const out = await (await take("ria", { from: "gil", sid: SID, heads: wire({ [`o/${BIG}`]: header(7) }) })).json()
    expect(out).toEqual({ moved: [`o/${BIG}`], missing: [] })
    expect([files.has(`/gil/o/${BIG}`), files.get(`/ria/o/.p/${BIG}/1`), files.get(`/ria/o/.p/${BIG}/2`)]).toEqual([false, cat(header(7), b("part-one-rest...")), b("p2".repeat(35))])
  }
})

test("take: refused before a byte moves — not the receiver's session, a bad body, a key outside the link, two boxes, no main password", async () => {
  seed()
  const before = snapshot()
  verbs.length = 0
  const body = { from: "gil", sid: SID, heads: wire(heads) }
  expect((await take("ria", body, "gil")).status).toBe(401)
  expect((await take("ria", { ...body, from: "ria" })).status).toBe(400)
  expect((await take("ria", { ...body, heads: { [`o/${SMALL}`]: Buffer.from(b("x".repeat(64))).toString("base64url") } })).status).toBe(400) // not DRV1
  expect((await take("ria", { ...body, heads: { [`o/${SMALL}`]: Buffer.from(header(1).slice(0, 63)).toString("base64url") } })).status).toBe(400)
  expect((await take("ria", { ...body, heads: { "o/../x": body.heads[`o/${SMALL}`] } })).status).toBe(400)
  const outside = await take("ria", { ...body, heads: wire({ ...heads, [`o/${KEPT}`]: header(5) }) })
  expect([outside.status, await outside.json()]).toEqual([403, { error: "not given" }])
  expect((await take("far", body, "far")).status).toBe(409)
  env.BOX_MAIN = undefined
  expect((await take("ria", body)).status).toBe(503)
  env.BOX_MAIN = JSON.stringify({ u7: "mainpass" })
  expect([verbs, snapshot()]).toEqual([[], before])
})

test("take: done closes the link once its objects left the giver — nothing more is given, a repeat keeps the first date", async () => {
  seed()
  expect((await take("ria", { from: "gil", sid: "f".repeat(32), done: true })).status).toBe(404)
  expect((await take("ria", { from: "gil", sid: SID, done: true })).status).toBe(409) // nothing moved yet: the giver keeps its entries
  await take("ria", { from: "gil", sid: SID, heads: wire(heads) })
  const r = await take("ria", { from: "gil", sid: SID, done: true })
  expect([r.status, await r.json()]).toEqual([200, { ok: true }])
  const at = shares[`gil/${SID}`]!.taken
  expect(at).toBeGreaterThan(0)
  expect((await take("ria", { from: "gil", sid: SID, done: true })).status).toBe(200)
  expect(shares[`gil/${SID}`]!.taken).toBe(at!)
  expect((await take("ria", { from: "gil", sid: SID, heads: wire(heads) })).status).toBe(403)
})
