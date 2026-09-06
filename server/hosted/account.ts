// One Durable Object per hosted account, reached at `<apex>/<handle>/…`: the authorizer
// core over a `placement`, the Storage Box sub-account whose home is `<handle>`. It answers
// the API only; the worker is the data plane (`route`) and serves every page. The worker
// strips `/<handle>` and passes it as `x-handle`. `place` is the one operator mechanism.
import { DurableObject } from "cloudflare:workers"
import { timingSafeEqual } from "node:crypto"
import { capKeyOf, capSecretOf, createAuthz, type Authz as Core, type AuthzKv } from "../authz"
import { webdavStore } from "../webdav"

export type Placement = { url: string; user: string; pass: string }
// What the worker needs to pump `/o/` without the DO: where the bytes are, and the key
// that verifies caps minted for that placement. Cached per isolate, refreshed on a bad MAC.
export type Route = { placement: Placement; capKey: string }
export type Env = {
  ASSETS: Fetcher
  AUTHZ: DurableObjectNamespace<Authz>
  APEX: string
  DEMO?: string // handle of the public read-only demo
  DEMO_CODE?: string
}

export type Usage = { bytes: number; files: number; at: number }
type Claim = { token: string; at: number }
const USAGE_MS = 24 * 3600_000
export const CLAIM_MS = 7 * 86400_000
// First path segment that may be a handle: lowercase label, not a route the apex means
// something else by (worker paths, core routes, app files, alias hosts).
export const RESERVED = ["marketing", "board", "design", "importer", "vendor", "photos", "files", "drive", "s", "o", "t", "j", "x", "health", "store", "challenge", "register", "enroll", "login", "envelope", "creds", "cred", "recovery", "recover", "sign", "share", "ls", "www", "box", "copy", "img", "variants", "api", "models"]
export function handleOf(pathname: string): string | null {
  const seg = pathname.split("/")[1] ?? ""
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(seg) && !RESERVED.includes(seg) && !/\.(js|css|svg|html|json)$/.test(seg) ? seg : null
}

function same(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export class Authz extends DurableObject<Env> {
  private impl: Promise<Core> | null = null
  private readonly kv: AuthzKv
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.kv = {
      get: (key) => ctx.storage.get(key),
      put: (key, value) => ctx.storage.put(key, value),
      delete: async (key) => { await ctx.storage.delete(key) },
      take: <T>(key: string) => ctx.storage.transaction(async (txn) => {
        const v = await txn.get<T>(key)
        if (v !== undefined) await txn.delete(key)
        return v
      }),
      list: async (prefix, limit = 64) => [...(await ctx.storage.list({ prefix, limit })).keys()],
    }
  }

  // The DO does not know its own name: `place` records it, the worker's header confirms it. Written once.
  private name: string | null = null
  private async remember(h: string): Promise<void> {
    this.name ??= (await this.ctx.storage.get<string>("handle")) ?? ""
    if (h !== this.name) { this.name = h; await this.ctx.storage.put("handle", h) }
  }
  private async handle(req?: Request): Promise<string> {
    const h = req?.headers.get("x-handle")
    if (h) await this.remember(h)
    return (this.name ??= (await this.ctx.storage.get<string>("handle")) ?? "")
  }
  async route(handle: string): Promise<Route | null> {
    await this.remember(handle)
    const p = await this.ctx.storage.get<Placement>("placement")
    if (!p) return null
    return { placement: p, capKey: capKeyOf(await capSecretOf(this.kv), webdavStore({ ...p, info: { kind: "fs" } }).label).toString("base64url") }
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const handle = await this.handle(req)
    const p = await this.ctx.storage.get<Placement>("placement")
    if (!p) return Response.json({ error: "no such drive" }, { status: 404 })
    const base = `/${handle}/`
    // `kind: fs`: clients go through /o/ caps; the worker pumps ciphertext with this placement (`route`). The box never sees a client.
    this.impl ??= createAuthz({
      store: webdavStore({ ...p, info: { kind: "fs" } }),
      origins: [`https://${url.hostname}`],
      user: handle,
      kv: this.kv,
      serveWww: async () => null, // pages come from the worker
    })
    const core = await this.impl
    // A fresh account is claimed by whoever holds its claim token: the link sets a cookie,
    // the two first-passkey routes require it. The first successful register burns it;
    // CLAIM_MS later an unused claim is dead and the operator mints another (`reclaim`).
    const claim = await this.ctx.storage.get<Claim>("claim")
    if (claim) {
      const given = url.searchParams.get("claim")
      const firstPasskey = (url.pathname === "/challenge" && url.searchParams.get("type") === "create") || (req.method === "POST" && url.pathname === "/register")
      if ((given && url.pathname === "/") || firstPasskey) {
        if (Date.now() - claim.at > CLAIM_MS) return Response.json({ error: "claim expired" }, { status: 410 })
        const shown = given ?? req.headers.get("cookie")?.match(/(?:^|;\s*)claim=([^;]+)/)?.[1] ?? ""
        if (!same(shown, claim.token)) return Response.json({ error: given ? "bad claim" : "claim required" }, { status: 401 })
        if (given) return new Response(null, { status: 302, headers: { location: base, "set-cookie": `claim=${claim.token}; Path=${base}; Secure; HttpOnly; SameSite=Strict; Max-Age=86400` } })
        if (url.pathname === "/register") {
          const res = await core.fetch(req)
          if (res.ok) await this.ctx.storage.delete("claim")
          return res
        }
      }
    }
    return core.fetch(req)
  }
  // Put the account on a sub-account. With `claim`, a fresh account: its first passkey needs the link.
  async place(p: Placement, opts: { handle: string; claim?: string }): Promise<void> {
    await this.remember(opts.handle)
    await this.ctx.storage.put({ placement: p, ...(opts.claim ? { claim: { token: opts.claim, at: Date.now() } satisfies Claim } : {}) })
    this.impl = null
  }
  // Unclaimed still? `at` of the pending claim, else null: the first passkey landed (or none was ever needed).
  async claim(): Promise<number | null> {
    return (await this.ctx.storage.get<Claim>("claim"))?.at ?? null
  }
  // A fresh link for an account nobody claimed yet; refused once a passkey owns it.
  async reclaim(token: string): Promise<boolean> {
    if (!(await this.ctx.storage.get<Claim>("claim"))) return false
    await this.ctx.storage.put("claim", { token, at: Date.now() } satisfies Claim)
    return true
  }
  // The account is gone: every route answers `no such drive`. Its bytes are the operator's to drop.
  async unplace(): Promise<void> {
    await this.ctx.storage.delete(["placement", "claim"])
    this.impl = null
  }
  // Bytes and files on the sub-account, measured at most once a day unless asked fresh: one walk, no client trust.
  async usage(fresh = false): Promise<Usage | null> {
    const p = await this.ctx.storage.get<Placement>("placement")
    if (!p) return null
    const cached = await this.ctx.storage.get<Usage>("usage")
    if (cached && !fresh && Date.now() - cached.at < USAGE_MS) return cached
    const u: Usage = { bytes: 0, files: 0, at: Date.now() }
    for (const e of await webdavStore({ ...p, info: { kind: "fs" } }).list("")) { u.bytes += e.size; u.files++ }
    await this.ctx.storage.put("usage", u)
    return u
  }
}
