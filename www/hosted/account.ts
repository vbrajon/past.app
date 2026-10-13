// One Durable Object per hosted account, reached at `<apex>/<handle>/…`: the authorizer
// core over a `placement`, the Storage Box sub-account whose home is `<handle>`. It answers
// the API only; the worker is the data plane (`route`) and serves every page. The worker
// strips `/<handle>` and passes it as `x-handle`. `place` is the one operator mechanism.
import { DurableObject, type Namespace, type State } from "./durable"
import { randomBytes, timingSafeEqual } from "node:crypto"
import { capKeyOf, capSecretOf, createAuthz, err, SHARE_ID, SHARE_PATH, statusOf, type Authz as Core, type AuthzKv, type Share } from "../server/authz"
import { webdavStore } from "../server/webdav"
import { moveKeys } from "./take"
import type { BlobStore } from "../server/store"

export type Placement = { url: string; user: string; pass: string }
// What the worker needs to pump `/o/` without the DO: where the bytes are, and the key
// that verifies caps minted for that placement. Cached per isolate, refreshed on a bad MAC.
export type Route = { placement: Placement; capKey: string }
export type Env = {
  ASSETS: { fetch(req: Request): Promise<Response> }
  AUTHZ: Namespace<Authz>
  APEX: string
  DEMO?: string // handle of the public read-only demo
  DEMO_CODE?: string
  BOX_MAIN?: string // `{ "<main username>": "<password>" }`: moves between homes on one box (take.ts)
}

// Bytes on the box: every object (sealed originals and their parts, thumbs, journal, index), not the drive's files.
// `parts`: the bytes under `o/.p/<id>/` per big object — `/ls` shows only its manifest, the page needs its size.
export type Usage = { bytes: number; objects: number; at: number; parts: Record<string, number> }
type Claim = { token: string; at: number }
// The Stripe subscription paying for this account and the accounts it invited.
export type Plan = { sub: string; customer: string }
// A link the payer handed out: `handle` once someone took it — reopening it then reclaims that account.
export type Invite = { at: number; handle?: string }
export type Household = { plan: Plan | null; payer: string | null; members: string[]; invites: Record<string, Invite>; ended: number | null }
const USAGE_MS = 3600_000 // a figure older than this is walked again when someone asks
const DIRS_PER_STEP = 8 // PROPFINDs per alarm, well under the invocation's subrequest cap
// The parts of a big upload go up one request each and the last writes the manifest at `o/<id>` (authz.ts); a retry
// takes a new id. A part folder with no object at `o/<id>` whose newest part is `age` old is an upload that died: the
// drive's own leftover ages (drive.js LEFTOVER_AGE), a week unattended, an hour when the owner asks for a clean-up.
const LEFTOVER_AGE = 7 * 86400_000
const CLEAN_AGE = 3600_000
const DELETES_PER_STEP = 48 // a dead video is dozens of parts: deletions go on a budget, not a folder count
type Dead = { id: string; keys: string[]; bytes: number; checked?: boolean }
// A walk in progress. `manifests`: the ids under `o/` small enough to be a big object's manifest (MANIFEST_MAX, authz.ts)
// — `o/` is walked before `o/.p/`, so a part folder is judged against them.
type Measure = { queue: string[]; bytes: number; objects: number; at: number; age: number; parts: Record<string, number>; manifests: string[]; dead: Dead[]; tries?: number }
// What this account takes on a give link (take.ts): the link sealed by the receiver's device (`link`, opaque here), the
// headers queued so far (`queued`, keys: an original's, its thumbnail's), and in files — originals, a thumbnail travels
// with its own — how many were given (`total`), moved, or at neither end (`missing`); whether the device said it sent
// everything (`close`), and when the giver's link closed (`taken`). `error`: the last batch's failure — retried after
// TAKE_RETRY_MS unless it can never pass (`fatal`).
export type Take = { from: string; sid: string; link?: string; total: number; queued: number; moved: number; missing: number; batches: number; at: number; close?: true; taken?: number; error?: string; fatal?: true }
const TAKE_BATCH = 128 // keys a step: progress the page sees move, little to redo after a restart
const TAKE_RETRY_MS = 30_000
export const CLAIM_MS = 7 * 86400_000
export const GRACE_MS = 14 * 86400_000 // subscription over → read-only this long, then the bytes go
export const MEMBERS_MAX = 9 // the payer and nine more: "up to ten people"
// Signing in and reading stay open on an ended account; everything that changes the drive is refused.
const READ_POSTS = ["/register", "/login", "/recover", "/enroll", "/challenge"]
async function writes(req: Request, url: URL): Promise<boolean> {
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return url.pathname === "/sign" && (url.searchParams.get("method") ?? "GET") !== "GET"
  if (req.method === "POST" && READ_POSTS.includes(url.pathname)) return false
  if (req.method === "POST" && url.pathname === "/sign") {
    const body = await req.clone().json().catch(() => null) as { items?: { method?: string }[] } | null
    return !body?.items || body.items.some((it) => (it?.method ?? "GET") !== "GET")
  }
  return true
}
// First path segment that may be a handle: lowercase label, not a route the apex means
// something else by (worker paths, core routes, app files, alias hosts, signup pages).
export const RESERVED = ["marketing", "board", "design", "importer", "import", "vendor", "photos", "files", "drive", "s", "o", "t", "j", "x", "health", "store", "challenge", "register", "enroll", "login", "envelope", "creds", "cred", "recovery", "recover", "sign", "share", "ls", "www", "box", "copy", "img", "variants", "api", "models", "welcome", "join", "stripe", "ideas"]
export function handleOf(pathname: string): string | null {
  const seg = pathname.split("/")[1] ?? ""
  return /^[a-z0-9][a-z0-9-]{0,31}$/.test(seg) && !RESERVED.includes(seg) && !/\.(js|css|svg|html|json)$/.test(seg) ? seg : null
}

export function same(a: string, b: string): boolean {
  const x = Buffer.from(a), y = Buffer.from(b)
  return x.length === y.length && timingSafeEqual(x, y)
}

export class Authz extends DurableObject<Env> {
  private impl: Promise<Core> | null = null
  private readonly kv: AuthzKv
  constructor(ctx: State, env: Env) {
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

  // The authorizer core over this account's placement, built once per placement.
  private core(p: Placement, handle: string): Promise<Core> {
    // `kind: fs`: clients go through /o/ caps; the worker pumps ciphertext with this placement (`route`). The box never sees a client.
    return (this.impl ??= createAuthz({
      store: webdavStore({ ...p, info: { kind: "fs" } }),
      origins: [`https://${this.env.APEX}`],
      user: handle,
      kv: this.kv,
      serveWww: async () => null, // pages come from the worker
    }))
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const handle = await this.handle(req)
    const p = await this.ctx.storage.get<Placement>("placement")
    if (!p) return Response.json({ error: "no such drive" }, { status: 404 })
    const base = `/${handle}/`
    const core = await this.core(p, handle)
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
    // The subscription is over: the drive answers reads for GRACE_MS, refuses every write, then the operator's cron drops it.
    const ended = await this.ctx.storage.get<number>("ended")
    if (ended && (await writes(req, url))) return Response.json({ error: `subscription ended: read-only until ${new Date(ended + GRACE_MS).toISOString().slice(0, 10)}` }, { status: 402 })
    return core.fetch(req)
  }
  // Put the account on a sub-account. With `claim`, a fresh account: its first passkey needs the link.
  // A new cap secret every time: caps and sessions minted for the old placement die, so a worker isolate
  // still holding the old password fails the MAC and resolves again. A re-key keeps the URL; nothing else would tell it.
  async place(p: Placement, opts: { handle: string; claim?: string }): Promise<void> {
    await this.remember(opts.handle)
    await this.ctx.storage.put({ placement: p, capSecret: randomBytes(32), ...(opts.claim ? { claim: { token: opts.claim, at: Date.now() } satisfies Claim } : {}) })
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
    await this.ctx.storage.delete(["placement", "claim", "plan", "members", "invites", "payer", "ended"])
    this.impl = null
  }
  // Is this bearer token a live session of this account? The worker asks before acting for its owner.
  async owner(authorization: string): Promise<boolean> {
    const p = await this.ctx.storage.get<Placement>("placement")
    if (!p) return false
    try { await (await this.core(p, await this.handle())).session(new Request("https://owner", { headers: { authorization } })); return true } catch { return false }
  }
  // Who pays, who came in on this account's invitations, which links are still out (or taken), and since when the plan is over.
  async household(): Promise<Household> {
    const [plan, payer, members, invites, ended] = await Promise.all([this.ctx.storage.get<Plan>("plan"), this.ctx.storage.get<string>("payer"), this.ctx.storage.get<string[]>("members"), this.ctx.storage.get<Record<string, Invite>>("invites"), this.ctx.storage.get<number>("ended")])
    return { plan: plan ?? null, payer: payer ?? null, members: members ?? [], invites: invites ?? {}, ended: ended ?? null }
  }
  async setPlan(plan: Plan): Promise<void> { await this.ctx.storage.put("plan", plan) }
  // The subscription paying for this account is over: reads only from now, gone after GRACE_MS.
  async end(at: number): Promise<void> { await this.ctx.storage.put("ended", at) }
  // A new link; refused when the household is full — the payer and MEMBERS_MAX more.
  async invite(token: string): Promise<boolean> {
    const members = (await this.ctx.storage.get<string[]>("members")) ?? []
    if (members.length >= MEMBERS_MAX) return false
    const invites = (await this.ctx.storage.get<Record<string, Invite>>("invites")) ?? {}
    invites[token] = { at: Date.now() }
    await this.ctx.storage.put("invites", invites)
    return true
  }
  // Someone's account remembers who pays for it.
  async adopt(payer: string): Promise<void> { await this.ctx.storage.put("payer", payer) }
  // `handle` took the link: a member from now on.
  async joined(token: string, handle: string): Promise<void> {
    const invites = (await this.ctx.storage.get<Record<string, Invite>>("invites")) ?? {}
    const members = (await this.ctx.storage.get<string[]>("members")) ?? []
    invites[token] = { at: invites[token]?.at ?? Date.now(), handle }
    if (!members.includes(handle)) members.push(handle)
    await this.ctx.storage.put({ invites, members })
  }
  // A member is gone: off the list, its link with it.
  async drop(handle: string): Promise<void> {
    const invites = (await this.ctx.storage.get<Record<string, Invite>>("invites")) ?? {}
    const members = ((await this.ctx.storage.get<string[]>("members")) ?? []).filter((m) => m !== handle)
    for (const [t, inv] of Object.entries(invites)) if (inv.handle === handle) delete invites[t]
    await this.ctx.storage.put({ invites, members })
  }
  // A give link (authz.ts `Share`) as this home stores it, with the store to write it back; null when there is none.
  private async giveShare(sid: string): Promise<{ store: BlobStore; s: Share } | null> {
    const p = await this.ctx.storage.get<Placement>("placement")
    if (!p || !SHARE_ID.test(sid)) return null
    const store = webdavStore({ ...p, info: { kind: "fs" } })
    const r = await store.get(SHARE_PATH(sid))
    if (!r.ok) { await r.body?.cancel(); return null }
    const s = await r.json() as Share
    return s.give ? { store, s } : null
  }
  // Which of `keys` this home hands over on `sid`: the link must be a live give, not taken yet. take.ts asks before
  // it moves a byte out of this home; the giver's session never enters, the link is the giver's word.
  async given(sid: string, keys: string[]): Promise<string[]> {
    const g = await this.giveShare(sid)
    if (!g || g.s.taken || (g.s.exp && g.s.exp < Date.now())) return []
    const ids = new Set(g.s.ids)
    return keys.filter((k) => ids.has(k))
  }
  // The receiver has it all: the link gives nothing more, and the giver's page may drop the entries naming its objects
  // (apps/transfer.js). Only once none of them is left in this home — a taker that never moved them cannot make the
  // giver forget them. The first date stays, a repeat changes nothing.
  async taken(sid: string): Promise<"taken" | "no give" | "still here"> {
    const g = await this.giveShare(sid)
    if (!g) return "no give"
    if (!g.s.taken) {
      const here = new Set((await Promise.all([g.store.list("o/"), g.store.list("t/")])).flat().map((e) => e.key))
      if (g.s.ids.some((k) => here.has(k))) return "still here"
      await g.store.put(SHARE_PATH(sid), new TextEncoder().encode(JSON.stringify({ ...g.s, taken: Date.now() } satisfies Share)))
    }
    return "taken"
  }
  // The take under way or last done, for the receiver's page, its household's and the fleet.
  async takeStatus(): Promise<Take | null> {
    return (await this.ctx.storage.get<Take>("take")) ?? null
  }
  // The take of `sid`, as stored or new. One give at a time: another link waits until this one is taken.
  private async takeOf(from: string, sid: string): Promise<Take> {
    const t = await this.ctx.storage.get<Take>("take")
    if (t && t.sid !== sid && !t.taken) throw err(409, `the photos from ${t.from} are still on their way`)
    return t && t.sid === sid ? t : { from, sid, total: 0, queued: 0, moved: 0, missing: 0, batches: 0, at: Date.now() }
  }
  // The link itself, sealed by the receiver's device under its drive's key — this server cannot open it: another of the
  // receiver's devices opens it and resumes the take where the first one stopped (apps/transfer.js).
  async takeLink(from: string, sid: string, link: string): Promise<Take> {
    const t = await this.takeOf(from, sid)
    if (t.taken) return t
    const next: Take = { ...t, link }
    await this.ctx.storage.put("take", next)
    return next
  }
  // New headers from the receiver's device, `TAKE_BATCH` keys a batch, moved by `takeDrain` from now on.
  async takeQueue(from: string, sid: string, patches: Record<string, Uint8Array>, total: number): Promise<Take> {
    let t = await this.takeOf(from, sid)
    if (t.taken) return t
    const keys = Object.keys(patches), batches: Record<string, Record<string, Uint8Array>> = {}
    for (let i = 0; i < keys.length; i += TAKE_BATCH) batches[`take:${String(t.batches++).padStart(6, "0")}`] = Object.fromEntries(keys.slice(i, i + TAKE_BATCH).map((k) => [k, patches[k]!]))
    t = { ...t, total: Math.max(t.total, total), queued: t.queued + keys.length, error: undefined, fatal: undefined }
    await this.ctx.storage.put({ ...batches, take: t })
    await this.arm(Date.now())
    return t
  }
  // The device sent everything: once the queue is empty, the giver's link closes (`taken`).
  async takeClose(from: string, sid: string): Promise<Take> {
    const next: Take = { ...(await this.takeOf(from, sid)), close: true }
    await this.ctx.storage.put("take", next)
    await this.arm(Date.now())
    return next
  }
  // The operator's restart (fleet.ts) of a take an error stopped: the queue runs again from where it is.
  async takeRetry(): Promise<Take | null> {
    const t = await this.ctx.storage.get<Take>("take")
    if (!t || t.taken) return t ?? null
    const next: Take = { ...t, error: undefined, fatal: undefined }
    await this.ctx.storage.put("take", next)
    await this.arm(Date.now())
    return next
  }
  // The queue, batch after batch, until it is empty — then the link closes if the device said it sent everything. A
  // batch that fails stays queued for the next alarm; one that can never pass (the link is gone, two boxes) stops it.
  private draining = false
  private async takeDrain(): Promise<void> {
    if (this.draining) return
    this.draining = true
    try {
      const handle = await this.handle()
      for (;;) {
        const t = await this.ctx.storage.get<Take>("take")
        if (!t || t.taken || t.fatal) return
        const batch = [...(await this.ctx.storage.list<Record<string, Uint8Array>>({ prefix: "take:", limit: 1 })).entries()][0]
        try {
          if (!batch) {
            if (!t.close) return
            const closed = await this.env.AUTHZ.get(this.env.AUTHZ.idFromName(t.from)).taken(t.sid)
            const now = (await this.ctx.storage.get<Take>("take"))!
            await this.ctx.storage.put("take", closed === "taken" ? { ...now, taken: Date.now(), error: undefined } : { ...now, error: closed === "no give" ? "the link is gone" : `some files are still with ${t.from}`, fatal: true })
            return
          }
          const r = await moveKeys(this.env, t.from, handle, t.sid, batch[1])
          const now = (await this.ctx.storage.get<Take>("take"))! // queued meanwhile: counts read again, never overwritten
          await this.ctx.storage.put("take", { ...now, moved: now.moved + r.moved.filter((k) => k.startsWith("o/")).length, missing: now.missing + r.missing.filter((k) => k.startsWith("o/")).length, error: undefined })
          await this.ctx.storage.delete(batch[0])
        } catch (e) {
          const fatal = [403, 404, 409, 503].includes(statusOf(e))
          console.error(`take ${handle} ← ${t.from}: ${e instanceof Error ? e.message : e}`)
          const now = (await this.ctx.storage.get<Take>("take"))!
          await this.ctx.storage.put("take", { ...now, error: e instanceof Error ? e.message : String(e), ...(fatal ? { fatal: true } : {}) })
          if (!fatal) await this.arm(Date.now() + TAKE_RETRY_MS)
          return
        }
      }
    } finally {
      this.draining = false
      // A batch queued while the last step was ending: its alarm found this one running and passed.
      const t = await this.ctx.storage.get<Take>("take")
      if (t && !t.taken && !t.fatal && !t.error && (await this.ctx.storage.list({ prefix: "take:", limit: 1 })).size) await this.arm(Date.now())
    }
  }
  // The alarm at `at`, unless one is due sooner: the walk and the take share it.
  private async arm(at: number): Promise<void> {
    const cur = await this.ctx.storage.getAlarm()
    if (cur === null || at < cur) await this.ctx.storage.setAlarm(at)
  }
  // Bytes and objects on the sub-account: a walk of the box, no client trust. A walk is one PROPFIND per directory
  // (part folders under `o/.p/` included) and a drive has dozens to hundreds — more than one invocation may make —
  // so it runs under the alarm, DIRS_PER_STEP directories a step, its queue and its tally in storage (`measure`); the
  // figure lands as `usage` when the queue is empty. `usage()` answers what is in hand, `measuring` while a walk runs,
  // and starts one when the figure is older than USAGE_MS or the caller asked `fresh`: the members page on open (the
  // Files root's gauge, so every app open), its Measure button, the fleet view, the monthly meter. `clean`: the
  // owner's Clean up — a walk sweeping every dead upload an hour old, now, unless one already runs (a second tap joins it).
  async usage(fresh = false, clean = false): Promise<(Usage & { measuring: boolean }) | null> {
    const p = await this.ctx.storage.get<Placement>("placement")
    if (!p) return null
    const cached = (await this.ctx.storage.get<Usage>("usage")) ?? null
    const running = await this.ctx.storage.get<Measure>("measure")
    let measuring = !!running
    // A walk the box refused counts as an attempt for the hour: a page polling every 2 s must not restart it.
    const tried = Math.max(cached?.at ?? 0, (await this.ctx.storage.get<number>("failed")) ?? 0)
    if (clean ? running?.age !== CLEAN_AGE : (fresh || Date.now() - tried >= USAGE_MS) && !measuring) {
      await this.ctx.storage.put("measure", { queue: [""], bytes: 0, objects: 0, at: Date.now(), age: clean ? CLEAN_AGE : LEFTOVER_AGE, parts: {}, manifests: [], dead: [] } satisfies Measure)
      await this.ctx.storage.setAlarm(Date.now())
      measuring = true
    }
    return cached ? { ...cached, measuring } : measuring ? { bytes: 0, objects: 0, at: 0, parts: {}, measuring } : null
  }
  // One alarm for both runs the account keeps going on its own: the take's moves, then a step of the walk.
  async alarm(): Promise<void> {
    await this.takeDrain()
    await this.walk()
  }
  // The walk, then the sweep. A part folder is dead when no manifest under `o/` names it, every part carries a date and
  // the newest is `age` old; once the walk is done each is checked on its own — still no object at `o/<id>` — and
  // its parts go, then the folder. Nothing else deletes them: `/ls` hides dot folders, so the drive's maintenance never
  // sees them.
  private async walk(): Promise<void> {
    const [p, kept] = await Promise.all([this.ctx.storage.get<Placement>("placement"), this.ctx.storage.get<Measure>("measure")])
    if (!p || !kept) return
    const m = structuredClone(kept) // the step works on a copy: a failed one leaves what was stored before it
    const store = webdavStore({ ...p, info: { kind: "fs" } })
    try {
      for (let i = 0; i < DIRS_PER_STEP && m.queue.length; i++) {
        const dir = m.queue.pop()!
        const { files, dirs } = await store.step(dir)
        const id = dir.match(/^o\/\.p\/([^/]+)$/)?.[1]
        for (const e of files) { m.bytes += e.size; m.objects++; if (id) m.parts[id] = (m.parts[id] ?? 0) + e.size }
        if (dir === "o") m.manifests.push(...files.filter((e) => e.size < 120).map((e) => e.key.slice(2)))
        if (id && files.length && !m.manifests.includes(id) && files.every((e) => e.mtime > 0 && Date.now() - e.mtime > m.age)) m.dead.push({ id, keys: files.map((e) => e.key), bytes: m.parts[id]! })
        m.queue.push(...dirs)
      }
      let budget = m.queue.length ? 0 : DELETES_PER_STEP
      while (budget > 0 && m.dead.length) {
        const d = m.dead.at(-1)!
        if (!d.checked) {
          const head = await store.get(`o/${d.id}`, { start: 0, end: 0 })
          await head.body?.cancel()
          budget--
          if (head.status !== 404) { m.dead.pop(); continue } // the upload finished after all: its object names these parts
          d.checked = true
        }
        while (budget > 0 && d.keys.length) { await store.delete(d.keys.pop()!); budget--; m.objects-- }
        if (d.keys.length) break
        await store.delete(`o/.p/${d.id}/`).catch(() => {}) // the empty folder; a store without folders has none
        m.bytes -= d.bytes; delete m.parts[d.id]; m.dead.pop()
      }
    } catch (e) {
      console.error(`walk step ${kept.tries ?? 0}: ${e instanceof Error ? e.message : e}`) // journalctl -u past names what the box refused
      // The box did not answer, or the isolate went (a deploy) mid-step: the step again from what was stored before it
      // — every act in it is idempotent — in 2, 4, 8, 16, 32 s. A sixth failure ends the walk: an hour, or Measure,
      // before the next.
      if ((kept.tries ?? 0) < 5) { await this.ctx.storage.put("measure", { ...kept, tries: (kept.tries ?? 0) + 1 }); await this.ctx.storage.setAlarm(Date.now() + 2000 * 2 ** (kept.tries ?? 0)); return }
      await this.ctx.storage.put("failed", Date.now()); await this.ctx.storage.delete("measure"); return
    }
    m.tries = 0
    if (m.queue.length || m.dead.length) { await this.ctx.storage.put("measure", m); await this.ctx.storage.setAlarm(Date.now() + 100); return }
    await this.ctx.storage.put("usage", { bytes: m.bytes, objects: m.objects, at: m.at, parts: m.parts } satisfies Usage)
    await this.ctx.storage.delete("measure")
  }
}
