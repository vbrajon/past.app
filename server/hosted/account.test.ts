import { expect, mock, test } from "bun:test"
import type { BlobStore, Entry } from "../store"

// Two in-memory "boxes" stand in for WebDAV; the DO base class is a bag for ctx/env.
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
// Dynamic on purpose: the mocks above must be registered before account.ts resolves its imports.
const { Authz } = await import("./account")

function fakeCtx() {
  const kv = new Map<string, unknown>()
  let alarm: number | null = null
  return {
    alarms: () => alarm,
    storage: {
      async get<T>(key: string) { return kv.get(key) as T | undefined },
      async put(key: string | Record<string, unknown>, value?: unknown) { if (typeof key === "string") kv.set(key, value); else for (const [k, v] of Object.entries(key)) kv.set(k, v) },
      async delete(key: string | string[]) { for (const k of Array.isArray(key) ? key : [key]) kv.delete(k) },
      async list() { return new Map() },
      async transaction<T>(fn: (txn: unknown) => Promise<T>) { return fn(this) },
      async getAlarm() { return alarm },
      async setAlarm(t: number) { alarm = t },
    },
  }
}
const A = { box: "1", url: "https://a", user: "u", pass: "p" }
const B = { box: "2", url: "https://b", user: "u", pass: "p" }
const bytes = (s: string) => new TextEncoder().encode(s)
const dump = (url: string) => Object.fromEntries([...boxes[url]!].map(([k, v]) => [k, new TextDecoder().decode(v)]))

test("move: live copy catches up, frozen passes reconcile rewrites and deletions, verified only when identical", async () => {
  const ctx = fakeCtx()
  const env = { ASSETS: {} as Fetcher, AUTHZ: {} as never, APEX: "past.app", OWNER: "owner" }
  const authz = new Authz(ctx as never, env)
  const a = memStore(A.url)
  await a.put("o/1", bytes("object one"))
  await a.put("j/1-a", bytes("put 1"))
  await a.put("t/1", bytes("thumb-v1"))
  await a.put(".index", bytes("index-v1"))
  await a.put(".auth/state.json", bytes(`{"cred":"AAAA"}`))
  await authz.place(A)

  await authz.copyTo(B)
  await authz.alarm() // copies 5
  await authz.alarm() // finds nothing: caught up
  expect(dump(B.url)).toEqual(dump(A.url))
  expect((await authz.status()).copy).toMatchObject({ idle: true, verified: false, copied: 5 })

  // Meanwhile A keeps living: a same-size rewrite, a revocation of same size, a gc, a new record.
  await a.put("t/1", bytes("thumb-v2"))
  await a.put(".auth/state.json", bytes(`{"cred":"BBBB"}`))
  await a.delete("o/1")
  await a.put("j/2-b", bytes("rm 1"))
  await authz.alarm() // live pass: sizes match, nothing seen
  expect(dump(B.url)["t/1"]).toBe("thumb-v1")
  expect(dump(B.url)["o/1"]).toBe("object one")

  await authz.freeze()
  await authz.copyTo(B)
  await authz.alarm() // frozen pass: hashes differ, extras go
  let st = await authz.status()
  expect(st.copy).toMatchObject({ idle: false, verified: false })
  expect(ctx.alarms()).toBeLessThanOrEqual(Date.now())
  await authz.alarm() // clean pass = proof
  st = await authz.status()
  expect(st.copy).toMatchObject({ idle: true, verified: true, copied: 2, deleted: 1 }) // t/1 + state.json rewritten, o/1 gone; j/2-b came with the live pass
  expect(dump(B.url)).toEqual(dump(A.url))

  const prev = await authz.place(B)
  expect(prev).toEqual(A)
  expect(await authz.place(B)).toEqual(A) // retried after a lost reply: same answer, nothing moved
  expect(await authz.status()).toEqual({ placed: true, box: "2", frozen: false, copy: null })
  expect(await authz.purge(A)).toBe(5)
  expect(boxes[A.url]!.size).toBe(0)
})

test("frozen DO answers 503 to every request, unplaced 404", async () => {
  const ctx = fakeCtx()
  const authz = new Authz(ctx as never, { ASSETS: {} as Fetcher, AUTHZ: {} as never, APEX: "past.app", OWNER: "owner" })
  expect((await authz.fetch(new Request("https://past.app/health", { headers: { "x-handle": "x" } }))).status).toBe(404)
  await authz.place(A)
  await authz.freeze()
  const r = await authz.fetch(new Request("https://past.app/health", { headers: { "x-handle": "x" } }))
  expect(r.status).toBe(503)
  expect(r.headers.get("retry-after")).toBe("30")
})

test("claim: first-passkey routes need the cookie the claim link sets; a successful register burns it", async () => {
  const ctx = fakeCtx()
  const env = { ASSETS: { fetch: async () => new Response(null, { status: 404 }) } as unknown as Fetcher, AUTHZ: {} as never, APEX: "past.app", OWNER: "owner" }
  const authz = new Authz(ctx as never, env)
  await authz.place({ box: "1", url: "https://claim", user: "u", pass: "p" }, { handle: "new", claim: "tok3n" })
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
