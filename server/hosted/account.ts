// One Durable Object per hosted account, reached at `<apex>/<handle>/…`: the authorizer
// core over a `placement` (which Storage Box sub-account holds `t/<handle>`). Mechanisms
// only — freeze, place, usage, copy — a layer (fleet.ts) decides when to call them.
// The worker strips `/<handle>` and passes it as `x-handle`; the OWNER handle without a
// stored placement is placed by the WEBDAV_* secrets: the original single drive.
import { DurableObject } from "cloudflare:workers"
import { timingSafeEqual } from "node:crypto"
import { createAuthz, PAGE, pruneExpired, type Authz as Core, type AuthzKv } from "../authz"
import type { BlobStore } from "../store"
import { webdavStore } from "../webdav"

export type Placement = { box: string; url: string; user: string; pass: string }
export type Env = {
  ASSETS: Fetcher
  AUTHZ: DurableObjectNamespace<Authz>
  APEX: string
  OWNER: string
  DEMO?: string // handle of the public read-only demo, stored in `.demo/` beside the owner's drive
  DEMO_CODE?: string
  WEBDAV_URL?: string
  WEBDAV_USER?: string
  WEBDAV_PASS?: string
}
// Layers register here at import time. `route` runs in the Worker before any DO,
// `account` answers GET /_account for an unlocked session.
export type Layer = {
  route?(req: Request, env: Env, url: URL): Promise<Response | null>
  account?(env: Env, handle: string): Promise<Record<string, unknown> | null>
}
export const layers: Layer[] = []

// A copy job towards another placement. `idle` = the last pass found nothing to do;
// `verified` = idle while frozen, so B is byte-for-byte A and the cutover is safe.
export type Copy = { to: Placement; passes: number; idle: boolean; verified: boolean; copied: number; deleted: number; at: number }
export type Status = { placed: boolean; box?: string; frozen: boolean; copy: Copy | null }

// Immutable by name: never rewritten, only deleted. Presence + size proves them.
// Everything else (.auth/*, .index, .keys, x/*, share/*, .seek*, t/*) is compared by hash once frozen.
const IMMUTABLE = /^(o|j|s|ocr)\//
const STEP_MS = 8 * 60_000
const PARALLEL = 4

// First path segment that may be a handle: lowercase label, not a route the apex means
// something else by (worker paths, core routes, app files, alias hosts).
export const RESERVED = ["marketing", "board", "design", "importer", "vendor", "photos", "files", "drive", "s", "o", "t", "j", "x", "health", "store", "challenge", "register", "enroll", "login", "envelope", "creds", "cred", "recovery", "recover", "sign", "share", "ls", "fleet", "www", "box", "copy", "host", "img", "variants", "api", "models"]
export function handleOf(pathname: string): string | null {
  const seg = pathname.split("/")[1] ?? ""
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(seg) && !RESERVED.includes(seg) && !/\.(js|css|svg|html|json)$/.test(seg) ? seg : null
}

export function envPlacement(env: Env, handle: string): Placement | undefined {
  if (!env.WEBDAV_URL || !env.WEBDAV_USER || !env.WEBDAV_PASS) return undefined
  if (handle === env.OWNER) return { box: "env", url: env.WEBDAV_URL, user: env.WEBDAV_USER, pass: env.WEBDAV_PASS }
  if (env.DEMO && handle === env.DEMO) return { box: "env", url: `${env.WEBDAV_URL.replace(/\/$/, "")}/.demo`, user: env.WEBDAV_USER, pass: env.WEBDAV_PASS }
  return undefined
}

// n workers over `items` until `until`; returns how many were handled.
export async function each<T>(items: T[], n: number, until: number, fn: (t: T) => Promise<void>): Promise<number> {
  let i = 0
  const worker = async () => {
    while (i < items.length && Date.now() < until) await fn(items[i++]!)
  }
  await Promise.all(Array.from({ length: n }, worker))
  return Math.min(i, items.length)
}

async function digest(store: BlobStore, key: string): Promise<string> {
  const r = await store.get(key)
  if (!r.ok) throw Object.assign(new Error(`GET ${key}: ${r.status}`), { status: r.status })
  return Buffer.from(await crypto.subtle.digest("SHA-256", await r.arrayBuffer())).toString("base64")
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

  // The DO does not know its own name: `place`/`status` record it, the worker's header confirms it. Written once.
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
  private async placement(handle: string): Promise<Placement | undefined> {
    return (await this.ctx.storage.get<Placement>("placement")) ?? envPlacement(this.env, handle)
  }
  // `kind: fs`: clients go through /o/ caps, the DO pumps ciphertext. The box never
  // sees a client, so a frozen DO is the whole write fence.
  private store(p: Placement): BlobStore {
    return webdavStore({ url: p.url, user: p.user, pass: p.pass, info: { kind: "fs" } })
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const handle = await this.handle(req)
    const p = await this.placement(handle)
    if (!p) return Response.json({ error: "no such drive" }, { status: 404 })
    if (await this.ctx.storage.get("frozen")) return Response.json({ error: "moving, retry" }, { status: 503, headers: { "retry-after": "30" } })
    const base = `/${handle}/`
    this.impl ??= createAuthz({
      store: this.store(p),
      origins: [`https://${url.hostname}`],
      user: handle,
      kv: this.kv,
      serveWww: async (pathname) => {
        const u = new URL(pathname, url.origin)
        if (PAGE[u.pathname]) u.pathname = "/index.html"
        const r = await this.env.ASSETS.fetch(new Request(u))
        if (r.status === 404) return null
        if (!r.headers.get("content-type")?.includes("text/html")) return r
        return new HTMLRewriter().on("base", { element(e) { e.setAttribute("href", base) } }).transform(r)
      },
    })
    const core = await this.impl
    // A fresh account is claimed by whoever holds its claim token: the link sets a cookie,
    // the two first-passkey routes require it. The first successful register burns it.
    const claim = await this.ctx.storage.get<string>("claim")
    if (claim) {
      const given = url.searchParams.get("claim")
      if (given && url.pathname === "/") {
        if (!same(given, claim)) return Response.json({ error: "bad claim" }, { status: 401 })
        return new Response(null, { status: 302, headers: { location: base, "set-cookie": `claim=${claim}; Path=${base}; Secure; HttpOnly; SameSite=Strict; Max-Age=86400` } })
      }
      const firstPasskey = (url.pathname === "/challenge" && url.searchParams.get("type") === "create") || (req.method === "POST" && url.pathname === "/register")
      if (firstPasskey) {
        const cookie = req.headers.get("cookie")?.match(/(?:^|;\s*)claim=([^;]+)/)?.[1] ?? ""
        if (!same(cookie, claim)) return Response.json({ error: "claim required" }, { status: 401 })
        if (url.pathname === "/register") {
          const res = await core.fetch(req)
          if (res.ok) await this.ctx.storage.delete("claim")
          return res
        }
      }
    }
    if (url.pathname !== "/_account") return core.fetch(req)
    try { await core.session(req) }
    catch (e) {
      const status = e && typeof e === "object" && "status" in e && typeof e.status === "number" ? e.status : 500
      return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status })
    }
    for (const l of layers) {
      const a = await l.account?.(this.env, handle)
      if (a) return Response.json(a)
    }
    return Response.json({ error: "no such route" }, { status: 404 })
  }
  async status(handle?: string): Promise<Status> {
    if (handle) await this.remember(handle)
    const p = await this.placement(await this.handle())
    return { placed: !!p, box: p?.box, frozen: !!(await this.ctx.storage.get("frozen")), copy: (await this.ctx.storage.get<Copy>("copy")) ?? null }
  }
  // Returns the placement it replaces, so a layer can purge it later. Idempotent:
  // placing the current placement again returns the same `previous`, so a caller
  // whose first reply was lost can retry and still learn what to purge.
  async place(p: Placement, opts: { handle?: string; claim?: string } = {}): Promise<Placement | undefined> {
    if (opts.handle) await this.remember(opts.handle)
    const cur = await this.ctx.storage.get<Placement>("placement")
    if (cur && cur.url === p.url && cur.user === p.user) return this.ctx.storage.get<Placement>("previous")
    const prev = await this.placement(await this.handle())
    await this.ctx.storage.put({ placement: p, ...(prev ? { previous: prev } : {}), ...(opts.claim ? { claim: opts.claim } : {}) })
    await this.ctx.storage.delete(["frozen", "copy"])
    this.impl = null
    return prev
  }
  async abort(): Promise<void> {
    await this.ctx.storage.delete(["frozen", "copy"])
  }
  async freeze(on = true): Promise<void> {
    if (on) await this.ctx.storage.put("frozen", true)
    else await this.ctx.storage.delete("frozen")
  }
  async usage(): Promise<{ bytes: number; files: number } | null> {
    const p = await this.placement(await this.handle())
    if (!p) return null
    let bytes = 0, files = 0
    for (const e of await this.store(p).list("")) { bytes += e.size; files++ }
    return { bytes, files }
  }
  async copyTo(to: Placement): Promise<void> {
    await this.ctx.storage.put<Copy>("copy", { to, passes: 0, idle: false, verified: false, copied: 0, deleted: 0, at: Date.now() })
    await this.ctx.storage.setAlarm(Date.now())
  }
  // Empty a placement this account no longer uses (the old box after a move).
  async purge(p: Placement): Promise<number> {
    const store = this.store(p)
    const keys = (await store.list("")).map((e) => e.key)
    await each(keys, 8, Infinity, (k) => store.delete(k))
    return keys.length
  }

  // Alarms exist for copy jobs only: a pass, then the next right away while work remains, then
  // once a minute while the job waits for the fleet. No job, no alarm — GET /challenge prunes kv.
  async alarm(): Promise<void> {
    const copy = await this.ctx.storage.get<Copy>("copy")
    if (!copy) return
    const more = await this.copyStep(copy)
    await this.ctx.storage.setAlarm(Date.now() + (more ? 0 : 60_000))
  }

  // One bounded pass: copy what B lacks or has at another size; once frozen also
  // delete what A dropped and re-copy mutable keys whose bytes differ. Returns
  // true while another pass is needed; a pass that changed nothing is the proof.
  private async copyStep(copy: Copy): Promise<boolean> {
    const p = await this.placement(await this.handle())
    if (!p) return false
    const frozen = !!(await this.ctx.storage.get("frozen"))
    const src = this.store(p), dst = this.store(copy.to)
    const until = Date.now() + STEP_MS
    const [a, b] = await Promise.all([src.list(""), dst.list("")])
    const have = new Map(b.map((e) => [e.key, e.size]))
    const keep = new Set(a.map((e) => e.key))
    const work: string[] = []
    const check: string[] = []
    for (const e of a) {
      if (have.get(e.key) !== e.size) work.push(e.key)
      else if (frozen && !IMMUTABLE.test(e.key)) check.push(e.key)
    }
    const extra = frozen ? b.filter((e) => !keep.has(e.key)).map((e) => e.key) : []
    let touched = 0
    const checked = await each(check, PARALLEL, until, async (k) => {
      const [x, y] = await Promise.all([digest(src, k), digest(dst, k)])
      if (x !== y) work.push(k)
    })
    const copied = await each(work, PARALLEL, until, async (k) => {
      const r = await src.get(k)
      if (!r.ok || !r.body) throw Object.assign(new Error(`GET ${k}: ${r.status}`), { status: r.status })
      await dst.put(k, r.body)
      touched++
    })
    const deleted = await each(extra, PARALLEL, until, async (k) => { await dst.delete(k); touched++ })
    const pending = work.length - copied + extra.length - deleted + check.length - checked
    const idle = touched === 0 && pending === 0
    await this.ctx.storage.put<Copy>("copy", {
      ...copy, passes: copy.passes + 1, idle, verified: idle && frozen,
      copied: copy.copied + copied, deleted: copy.deleted + deleted, at: Date.now(),
    })
    return !idle
  }
}
