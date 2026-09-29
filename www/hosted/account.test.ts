import { expect, mock, test } from "bun:test"
import type { BlobStore, Entry } from "../server/store"

// In-memory "sub-accounts" stand in for WebDAV; the DO base class is a bag for ctx/env. A placement on
// 127.0.0.1 is the real store, against the PROPFIND box the usage test serves.
const boxes: Record<string, Map<string, Uint8Array>> = {}
function memStore(url: string): BlobStore {
  const m = (boxes[url] ??= new Map())
  return {
    kind: "fs", label: url, info: { kind: "fs" },
    async get(key) { const v = m.get(key); return v ? new Response(v) : new Response(null, { status: 404 }) },
    async put(key, body) { m.set(key, body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer())) },
    async delete(key) { m.delete(key) },
    async list(prefix) {
      const out: Entry[] = []
      for (const [key, v] of m) if (key.startsWith(prefix)) out.push({ key, size: v.length, mtime: 0 })
      return out
    },
  }
}
const { webdavStore: realWebdav } = await import("../server/webdav") // dynamic and destructured: the mock below rewrites the namespace
mock.module("../server/webdav", () => ({ webdavStore: (o: { url: string; user: string; pass: string }) => (o.url.startsWith("http://127.0.0.1") ? realWebdav(o) : memStore(o.url)) }))
mock.module("cloudflare:workers", () => ({
  DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} },
}))
mock.module("./fleet.html", () => ({ default: "" })) // a wrangler Text rule in prod
mock.module("./signup.html", () => ({ default: "" }))
mock.module("./members.js", () => ({ default: "" }))
mock.module("./wish.html", () => ({ default: "" }))
// Dynamic on purpose: the mocks above must be registered before account.ts resolves its imports.
const { Authz } = await import("./account")
const worker = (await import("./worker")).default

function fakeCtx() {
  const kv = new Map<string, unknown>()
  return {
    storage: {
      async get<T>(key: string) { return kv.get(key) as T | undefined },
      async put(key: string | Record<string, unknown>, value?: unknown) { if (typeof key === "string") kv.set(key, value); else for (const [k, v] of Object.entries(key)) kv.set(k, v) },
      async delete(key: string | string[]) { for (const k of Array.isArray(key) ? key : [key]) kv.delete(k) },
      async list() { return new Map() },
      async setAlarm() {},
      async transaction<T>(fn: (txn: unknown) => Promise<T>) { return fn(this) },
    },
  }
}
const bytes = (s: string) => new TextEncoder().encode(s)

// The worker holds a per-isolate data plane; the DO only signs. A cap signed after a move
// fails the stale key, and one re-resolve lands the request on the new box.
test("worker pumps /o/ from the account's placement; a cap minted after a move re-resolves the plane", async () => {
  const ctx = fakeCtx()
  const authz = new Authz(ctx as never, { ASSETS: {} as Fetcher, AUTHZ: {} as never, APEX: "past.app" })
  const env = { ASSETS: {} as Fetcher, APEX: "past.app", AUTHZ: { idFromName: (n: string) => n, get: () => authz } as never }
  const P = { url: "https://plane-a", user: "u", pass: "p" }
  const Q = { url: "https://plane-b", user: "u", pass: "p" }
  await memStore(P.url).put(".auth/state.json", bytes(`{"recovery":{"pub":"","envelope":"e","proof":"AAAA","label":"paper","counter":0,"at":0}}`))
  await memStore(P.url).put("o/1", bytes("on A"))
  await memStore(Q.url).put(".auth/state.json", bytes(`{"recovery":{"pub":"","envelope":"e","proof":"AAAA","label":"paper","counter":0,"at":0}}`))
  await memStore(Q.url).put("o/1", bytes("on B"))
  await authz.place(P, { handle: "wanda" })
  const at = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://past.app/wanda${path}`, init), env)
  const sign = async () => {
    const { token } = await (await at("/recover", { method: "POST", body: JSON.stringify({ proof: "AAAA" }) })).json() as { token: string }
    return ((await (await at("/sign?method=GET&path=/o/1", { headers: { authorization: `Bearer ${token}` } })).json()) as { url: string }).url
  }

  const cap = await sign()
  expect(cap).toStartWith("/o/o/1?m=GET&e=") // path /o/1 = key o/1
  let r = await at(cap)
  expect([r.status, r.headers.get("access-control-allow-origin"), r.headers.get("x-content-type-options"), r.headers.get("content-security-policy"), r.headers.get("content-disposition"), await r.text()]).toEqual([200, "*", "nosniff", "sandbox; default-src 'none'", "attachment", "on A"])
  expect((await at(cap.replace(/s=.*$/, "s=forged"))).status).toBe(403)

  await authz.place(Q, { handle: "wanda" })
  const moved = await sign()
  expect((await at(moved)).status).toBe(403) // the plane resolved seconds ago: no refresh yet
  const route = authz.route.bind(authz)
  let rpcs = 0
  authz.route = (h) => { rpcs++; return route(h) }
  const now = Date.now
  Date.now = () => now() + 11_000
  try {
    // A burst on the stale plane: every request lands on B, one RPC resolves it for all.
    const burst = await Promise.all([at(moved), at(moved), at(moved), at(cap.replace(/s=.*$/, "s=forged")), at(moved)])
    expect(await Promise.all(burst.map(async (b) => [b.status, await b.text()]))).toEqual([[200, "on B"], [200, "on B"], [200, "on B"], [403, `{"error":"bad cap"}`], [200, "on B"]])
    expect(rpcs).toBe(1)
    Date.now = () => now() + 22_000
    expect((await at(cap.replace(/s=.*$/, "s=forged"))).status).toBe(403) // fresh plane, forged cap: one more RPC, not one per request
    expect((await at(cap.replace(/s=.*$/, "s=forged"))).status).toBe(403)
    expect(rpcs).toBe(2)
  } finally { Date.now = now }
})

// A reset keeps the box and changes its password: the label is the same, so only a fresh cap secret makes a cap
// minted after it fail on the stale plane and the worker resolve the new password. (The in-memory box ignores
// passwords, so a cap minted before the reset cannot show the box's 401 here.)
test("a reset on the same box re-keys: a cap minted after it makes a stale plane re-resolve once", async () => {
  const ctx = fakeCtx()
  const authz = new Authz(ctx as never, { ASSETS: {} as Fetcher, AUTHZ: {} as never, APEX: "past.app" })
  const env = { ASSETS: {} as Fetcher, APEX: "past.app", AUTHZ: { idFromName: (n: string) => n, get: () => authz } as never }
  const P = { url: "https://plane-r", user: "u", pass: "p1" }
  await memStore(P.url).put(".auth/state.json", bytes(`{"recovery":{"pub":"","envelope":"e","proof":"AAAA","label":"paper","counter":0,"at":0}}`))
  await memStore(P.url).put("o/1", bytes("same box"))
  await authz.place(P, { handle: "rita" })
  const at = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://past.app/rita${path}`, init), env)
  const sign = async () => {
    const { token } = await (await at("/recover", { method: "POST", body: JSON.stringify({ proof: "AAAA" }) })).json() as { token: string }
    return ((await (await at("/sign?method=GET&path=/o/1", { headers: { authorization: `Bearer ${token}` } })).json()) as { url: string }).url
  }
  const before = (await authz.route("rita"))!
  expect((await at(await sign())).status).toBe(200)

  await authz.place({ ...P, pass: "p2" }, { handle: "rita" })
  const after = (await authz.route("rita"))!
  expect([after.placement, after.capKey === before.capKey]).toEqual([{ ...P, pass: "p2" }, false])
  const route = authz.route.bind(authz)
  let rpcs = 0
  authz.route = (h) => { rpcs++; return route(h) }
  const now = Date.now
  Date.now = () => now() + 11_000
  try {
    const r = await at(await sign())
    expect([r.status, await r.text(), rpcs]).toEqual([200, "same box", 1])
  } finally { Date.now = now }
})

test("claim: first-passkey routes need the cookie the claim link sets; a successful register burns it; 7 days unused it expires until reclaimed", async () => {
  const ctx = fakeCtx()
  const env = { ASSETS: { fetch: async () => new Response(null, { status: 404 }) } as unknown as Fetcher, AUTHZ: {} as never, APEX: "past.app" }
  const authz = new Authz(ctx as never, env)
  await authz.place({ url: "https://claim", user: "u", pass: "p" }, { handle: "new", claim: "old" })
  const at = (path: string, init?: RequestInit) => authz.fetch(new Request(`https://past.app${path}`, { ...init, headers: { ...(init?.headers as Record<string, string>), "x-handle": "new" } }))

  await ctx.storage.put("claim", { token: "old", at: Date.now() - 8 * 86400_000 })
  expect((await at("/?claim=old")).status).toBe(410)
  expect((await at("/challenge?type=create")).status).toBe(410)
  expect((await at("/challenge?type=get")).status).toBe(200)
  expect(await authz.reclaim("tok3n")).toBe(true)
  expect(await authz.claim()).toBeGreaterThan(Date.now() - 1000)

  expect((await at("/challenge?type=create")).status).toBe(401)
  expect((await at("/register", { method: "POST", body: "{}" })).status).toBe(401)
  expect((await at("/challenge?type=get")).status).toBe(200) // only the first-passkey routes are gated
  expect((await at("/?claim=wrong")).status).toBe(401)

  const link = await at("/?claim=tok3n")
  expect(link.status).toBe(302)
  const cookie = link.headers.get("set-cookie")!.split(";")[0]!
  expect(cookie).toBe("claim=tok3n")
  expect(link.headers.get("location")).toBe("/new/")
  expect(link.headers.get("set-cookie")).toContain("Path=/new/")
  expect((await at("/challenge?type=create", { headers: { cookie } })).status).toBe(200)
  const bad = await at("/register", { method: "POST", body: "{}", headers: { cookie } })
  expect(bad.status).toBe(500) // core rejects an empty body; the claim survives a failed register
  expect((await at("/challenge?type=create")).status).toBe(401)

  // Once a passkey exists the core itself refuses `create`, claim or not.
  await memStore("https://claim").put(".auth/state.json", bytes(`{"k":{"pub":"AA","label":"t","counter":0,"at":0}}`))
  const authz2 = new Authz(ctx as never, env)
  expect((await authz2.fetch(new Request("https://past.app/challenge?type=create", { headers: { cookie, "x-handle": "new" } }))).status).toBe(401)

  // A successful register burns the claim: nothing to reclaim.
  await ctx.storage.delete("claim")
  expect(await authz.claim()).toBeNull()
  expect(await authz.reclaim("again")).toBe(false)
})

test("household: a live session makes an owner; invites fill up to MEMBERS_MAX members, a taken link remembers its handle, drop forgets both", async () => {
  const ctx = fakeCtx()
  const env = { ASSETS: {} as Fetcher, AUTHZ: {} as never, APEX: "past.app" }
  const authz = new Authz(ctx as never, env)
  expect(await authz.owner("Bearer x")).toBe(false) // unplaced
  const P = { url: "https://payer", user: "u", pass: "p" }
  await memStore(P.url).put(".auth/state.json", bytes(`{"recovery":{"pub":"","envelope":"e","proof":"AAAA","label":"paper","counter":0,"at":0}}`))
  await authz.place(P, { handle: "pam" })
  const { token } = await (await authz.fetch(new Request("https://past.app/recover", { method: "POST", body: JSON.stringify({ proof: "AAAA" }), headers: { "x-handle": "pam" } }))).json() as { token: string }
  expect(await authz.owner(`Bearer ${token}`)).toBe(true)
  expect(await authz.owner(`Bearer ${token.slice(0, -2)}xx`)).toBe(false)
  expect(await authz.owner("")).toBe(false)

  expect(await authz.household()).toEqual({ plan: null, payer: null, members: [], invites: {}, ended: null })
  await authz.setPlan({ sub: "sub_1", customer: "cus_1" })
  const t0 = Date.now()
  expect(await authz.invite("tok1")).toBe(true)
  await authz.joined("tok1", "kid")
  for (let i = 2; i <= 9; i++) { expect(await authz.invite(`tok${i}`)).toBe(true); await authz.joined(`tok${i}`, `m${i}`) }
  expect(await authz.invite("one-too-many")).toBe(false) // nine members: full
  const hh = await authz.household()
  expect([hh.plan, hh.members.length, hh.invites.tok1!.handle, hh.invites.tok1!.at >= t0]).toEqual([{ sub: "sub_1", customer: "cus_1" }, 9, "kid", true])
  await authz.drop("kid")
  expect(await authz.invite("again")).toBe(true)
  const after = await authz.household()
  expect([after.members.includes("kid"), "tok1" in after.invites, after.invites.again]).toEqual([false, false, { at: expect.any(Number) }])
  await authz.adopt("pam")
  expect((await authz.household()).payer).toBe("pam")

  // The plan is over: reads, sign-in and GET caps still answer; anything that writes is 402 until the account is dropped.
  await authz.end(Date.now())
  const at = (path: string, init?: RequestInit) => authz.fetch(new Request(`https://past.app${path}`, { ...init, headers: { ...(init?.headers as Record<string, string>), authorization: `Bearer ${token}`, "x-handle": "pam" } }))
  expect((await at("/health")).status).toBe(200)
  expect((await at("/ls")).status).toBe(200)
  expect((await at("/sign?method=GET&path=/o/1")).status).toBe(200)
  expect((await at("/sign", { method: "POST", body: JSON.stringify({ items: [{ method: "GET", path: "/o/1" }] }) })).status).toBe(200)
  expect((await at("/recover", { method: "POST", body: JSON.stringify({ proof: "AAAA" }) })).status).toBe(200)
  const refused = await at("/sign?method=PUT&path=/o/2")
  expect([refused.status, ((await refused.json()) as { error: string }).error]).toEqual([402, expect.stringMatching(/^subscription ended: read-only until \d{4}-\d{2}-\d{2}$/)])
  expect((await at("/sign", { method: "POST", body: JSON.stringify({ items: [{ method: "GET", path: "/o/1" }, { method: "PUT", path: "/o/2" }] }) })).status).toBe(402)
  expect((await at("/share", { method: "POST", body: "{}" })).status).toBe(402)
  expect((await at("/cred?id=x", { method: "DELETE" })).status).toBe(402)
  await authz.unplace()
  expect(await authz.household()).toEqual({ plan: null, payer: null, members: [], invites: {}, ended: null })
})

// A give link as the giver's home stores it: `given` names the keys it hands over, and nothing once it is taken,
// expired, or an ordinary share; `taken` stamps it once, and only when none of its objects is left in the home.
test("given filters keys by a live give share; taken closes it", async () => {
  const authz = new Authz(fakeCtx() as never, { ASSETS: {} as Fetcher, AUTHZ: {} as never, APEX: "past.app" })
  const sid = "0123456789abcdef0123456789abcdef", other = "fedcba9876543210fedcba9876543210", old = "00000000000000000000000000000000"
  expect(await authz.given(sid, ["o/1"])).toEqual([]) // unplaced
  const P = { url: "https://giver", user: "u", pass: "p" }
  await authz.place(P, { handle: "gil" })
  const box = memStore(P.url)
  await box.put(`.auth/share/${sid}.json`, bytes(JSON.stringify({ ids: ["o/1", "t/1", "o/2"], at: 1, give: true })))
  await box.put(`.auth/share/${other}.json`, bytes(JSON.stringify({ ids: ["o/1"], at: 1 })))
  await box.put(`.auth/share/${old}.json`, bytes(JSON.stringify({ ids: ["o/1"], at: 1, give: true, exp: Date.now() - 1 })))
  expect(await authz.given(sid, ["o/1", "o/3", "t/1"])).toEqual(["o/1", "t/1"])
  expect(await authz.given(other, ["o/1"])).toEqual([])
  expect(await authz.given(old, ["o/1"])).toEqual([])
  expect(await authz.given("../state", ["o/1"])).toEqual([])
  expect([await authz.taken(other), await authz.taken("11111111111111111111111111111111")]).toEqual(["no give", "no give"])
  await box.put("t/1", bytes("thumb"))
  expect(await authz.taken(sid)).toBe("still here") // the taker never moved it: the giver keeps it all
  expect(await authz.given(sid, ["t/1"])).toEqual(["t/1"])
  await box.delete("t/1")
  const t0 = Date.now()
  expect(await authz.taken(sid)).toBe("taken")
  const first = JSON.parse(new TextDecoder().decode(boxes[P.url]!.get(`.auth/share/${sid}.json`)))
  expect([first.taken >= t0, first.ids, first.give]).toEqual([true, ["o/1", "t/1", "o/2"], true])
  expect(await authz.given(sid, ["o/1"])).toEqual([])
  await box.put("o/1", bytes("back")) // a repeat after the stamp: the first word stands
  expect(await authz.taken(sid)).toBe("taken")
  expect(JSON.parse(new TextDecoder().decode(boxes[P.url]!.get(`.auth/share/${sid}.json`))).taken).toBe(first.taken)
})

// The figure is a walk of the box under the alarm, one Depth 1 PROPFIND per directory, dot ones (`o/.p/` parts,
// `.auth/`) included — a listing skips those. Asked again within the hour it is served as is, `fresh` walks again,
// and `measuring` says a walk is under way. A part folder no manifest names, whose parts are all a week old, is an
// upload that died: the walk deletes it. One written yesterday, one whose dates the box does not give, and the parts
// of a finished object stay.
test("usage: the alarm walks every directory of the box, parts included, and sweeps uploads that died a week ago; a fresh figure is reused for an hour", async () => {
  const DAY = 86400_000
  const dav: Record<string, number> = { "o/a": 100, "o/v": 40, "o/.p/v/1": 1000, "o/.p/v/2": 600, "t/a": 7, "j/1": 3, ".auth/state.json": 9, "x/y/z/deep": 1, "o/.p/dead/1": 5000, "o/.p/dead/2": 3000, "o/.p/young/1": 700, "o/.p/undated/1": 400 }
  const age: Record<string, number> = { "o/.p/v/1": 30 * DAY, "o/.p/v/2": 30 * DAY, "o/.p/dead/1": 9 * DAY, "o/.p/dead/2": 8 * DAY, "o/.p/young/1": DAY }
  const asked: string[] = []
  let down = false
  const box = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch(req) {
    const p = decodeURIComponent(new URL(req.url).pathname).replace(/^\/|\/$/g, "")
    if (down) return new Response(null, { status: 503 })
    if (req.method === "GET") return p in dav ? new Response("x", { status: 206, headers: { "content-range": `bytes 0-0/${dav[p]}` } }) : new Response(null, { status: 404 })
    if (req.method === "DELETE") { for (const k of Object.keys(dav)) if (k === p || k.startsWith(`${p}/`)) delete dav[k]; return new Response(null, { status: 204 }) }
    if (req.method !== "PROPFIND") return new Response(null, { status: 405 })
    asked.push(p)
    const prefix = p ? `${p}/` : ""
    const dirs = new Set<string>(), files: string[] = []
    for (const k of Object.keys(dav)) { if (!k.startsWith(prefix)) continue; const i = k.indexOf("/", prefix.length); i < 0 ? files.push(k) : dirs.add(k.slice(0, i)) }
    if (p && !files.length && !dirs.size) return new Response(null, { status: 404 })
    const one = (href: string, dir: boolean, size = 0) => `<D:response><D:href>/${href}${dir ? "/" : ""}</D:href><D:propstat><D:prop>${dir ? "<D:resourcetype><D:collection/></D:resourcetype>" : `<D:resourcetype/><D:getcontentlength>${size}</D:getcontentlength>${href.endsWith("undated/1") ? "" : `<D:getlastmodified>${new Date(Date.now() - (age[href] ?? 0)).toUTCString()}</D:getlastmodified>`}`}</D:prop></D:propstat></D:response>`
    return new Response(`<?xml version="1.0"?><D:multistatus xmlns:D="DAV:">${one(p, true)}${[...dirs].map((d) => one(d, true)).join("")}${files.map((f) => one(f, false, dav[f])).join("")}</D:multistatus>`, { status: 207, headers: { "content-type": "application/xml" } })
  } })
  const P = { url: `http://127.0.0.1:${box.port}/`, user: "u", pass: "p" }
  try {
    expect((await realWebdav(P).list("")).map((e) => e.key).sort()).toEqual(["j/1", "o/a", "o/v", "t/a", "x/y/z/deep"])
    asked.length = 0
    const ctx = fakeCtx()
    const authz = new Authz(ctx as never, { ASSETS: {} as Fetcher, AUTHZ: {} as never, APEX: "past.app" })
    expect(await authz.usage()).toBeNull() // unplaced
    await authz.place(P, { handle: "u" })
    const t0 = Date.now()
    expect(await authz.usage()).toEqual({ bytes: 0, objects: 0, at: 0, parts: {}, measuring: true }) // nothing yet: a walk starts
    let steps = 0
    while (await ctx.storage.get("measure")) { await authz.alarm(); steps++ }
    expect([steps, asked.sort()]).toEqual([2, ["", ".auth", "j", "o", "o/.p", "o/.p/dead", "o/.p/undated", "o/.p/v", "o/.p/young", "t", "x", "x/y", "x/y/z"]]) // eight directories a step, the sweep behind the last
    expect(Object.keys(dav).filter((k) => k.startsWith("o/.p/")).sort()).toEqual(["o/.p/undated/1", "o/.p/v/1", "o/.p/v/2", "o/.p/young/1"])
    const u = await authz.usage()
    expect(u).toEqual({ bytes: 2860, objects: 10, at: expect.any(Number), parts: { v: 1600, young: 700, undated: 400 }, measuring: false })
    expect(u!.at).toBeGreaterThanOrEqual(t0)
    dav["o/b"] = 50
    expect(await authz.usage()).toEqual(u) // within the hour: as is, no walk
    expect(await ctx.storage.get("measure")).toBeUndefined()
    expect(await authz.usage(true)).toEqual({ ...u!, measuring: true }) // asked: the old figure while the walk runs
    while (await ctx.storage.get("measure")) await authz.alarm()
    const u2 = await authz.usage()
    expect(u2).toEqual({ bytes: 2910, objects: 11, at: expect.any(Number), parts: { v: 1600, young: 700, undated: 400 }, measuring: false })
    // Clean up: the same walk, an hour for an age — yesterday's dead upload goes too, a walk already done or not.
    await authz.usage(true, true)
    while (await ctx.storage.get("measure")) await authz.alarm()
    expect([Object.keys(dav).filter((k) => k.startsWith("o/.p/")).sort(), await authz.usage()]).toEqual([["o/.p/undated/1", "o/.p/v/1", "o/.p/v/2"], { bytes: 2210, objects: 10, at: expect.any(Number), parts: { v: 1600, undated: 400 }, measuring: false }])
    const u3 = (await authz.usage())!
    // The box refuses a step: the walk keeps what it had and tries that step again; back in time, the walk lands.
    // Six refusals in a row end it — the old figure stays, and a page polling usage() does not restart it; Measure does.
    down = true
    expect(await authz.usage(true)).toEqual({ ...u3, measuring: true })
    await authz.alarm()
    expect(await ctx.storage.get("measure")).toMatchObject({ queue: [""], tries: 1 })
    down = false
    while (await ctx.storage.get("measure")) await authz.alarm()
    expect(await authz.usage()).toEqual({ ...u3, at: expect.any(Number), measuring: false })
    const u4 = (await authz.usage())!
    down = true
    expect(await authz.usage(true)).toEqual({ ...u4, measuring: true })
    let tries = 0
    while (await ctx.storage.get("measure")) { await authz.alarm(); tries++ }
    expect([tries, await authz.usage()]).toEqual([6, { ...u4, measuring: false }])
    expect(await authz.usage(true)).toEqual({ ...u4, measuring: true })
  } finally { box.stop(true) }
})
