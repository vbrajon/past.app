import { expect, mock, test } from "bun:test"
import type { BlobStore, Entry } from "../store"

// In-memory "sub-accounts" stand in for WebDAV; the DO base class is a bag for ctx/env.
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
mock.module("../webdav", () => ({ webdavStore: (o: { url: string }) => memStore(o.url) }))
mock.module("cloudflare:workers", () => ({
  DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} },
}))
mock.module("./fleet.html", () => ({ default: "" })) // a wrangler Text rule in prod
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
  expect([r.status, r.headers.get("access-control-allow-origin"), await r.text()]).toEqual([200, "*", "on A"])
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

test("fleet api: bearer-gated; PUT puts the account on its sub-account, DELETE takes it off", async () => {
  const ctx = fakeCtx()
  const authz = new Authz(ctx as never, { ASSETS: {} as Fetcher, AUTHZ: {} as never, APEX: "past.app" })
  const env = { ASSETS: {} as Fetcher, APEX: "past.app", ADMIN_TOKEN: "s3cret", AUTHZ: { idFromName: (n: string) => n, get: () => authz } as never }
  const at = (path: string, init: RequestInit) => worker.fetch(new Request(`https://fleet.past.app${path}`, init), env)
  const ok = { authorization: "Bearer s3cret" }
  const body = JSON.stringify({ url: "https://zoe", user: "u", pass: "p" })
  const health = async () => (await authz.fetch(new Request("https://past.app/health", { headers: { "x-handle": "zoe" } }))).status
  expect((await at("/api/accounts/zoe", { method: "PUT", body })).status).toBe(401)
  expect((await at("/api/accounts/zoe", { method: "PUT", body, headers: { authorization: "Bearer wrong" } })).status).toBe(401)
  expect((await at("/api/accounts/www", { method: "PUT", body, headers: ok })).status).toBe(404) // reserved
  expect((await at("/api/accounts/zoe", { method: "PUT", body: "{}", headers: ok })).status).toBe(400)
  expect(await health()).toBe(404) // unplaced
  expect((await at("/api/accounts/zoe", { method: "PUT", body, headers: ok })).status).toBe(200)
  expect(await ctx.storage.get("placement")).toEqual({ url: "https://zoe", user: "u", pass: "p" })
  expect(await health()).toBe(200)
  expect((await at("/api/accounts/zoe", { method: "DELETE", headers: ok })).status).toBe(200)
  expect(await health()).toBe(404)
})

test("claim: first-passkey routes need the cookie the claim link sets; a successful register burns it", async () => {
  const ctx = fakeCtx()
  const env = { ASSETS: { fetch: async () => new Response(null, { status: 404 }) } as unknown as Fetcher, AUTHZ: {} as never, APEX: "past.app" }
  const authz = new Authz(ctx as never, env)
  await authz.place({ url: "https://claim", user: "u", pass: "p" }, { handle: "new", claim: "tok3n" })
  const at = (path: string, init?: RequestInit) => authz.fetch(new Request(`https://past.app${path}`, { ...init, headers: { ...(init?.headers as Record<string, string>), "x-handle": "new" } }))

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
})
