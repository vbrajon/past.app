// Fleet: the control plane, one Durable Object. Boxes come from the Hetzner API,
// accounts and move jobs live in its SQLite. Policy only: it decides when to call
// an account's mechanisms (place, freeze, copyTo, purge). Delete this file and
// `export * from "./fleet"` in worker.ts: the hosted worker serves one placed drive.
import { DurableObject } from "cloudflare:workers"
import { timingSafeEqual } from "node:crypto"
import { each, handleOf, layers, type Env, type Placement } from "./account"
import { hetzner, type Box } from "./hetzner"

type FleetEnv = Env & { FLEET: DurableObjectNamespace<Fleet>; HETZNER_TOKEN: string; ADMIN_TOKEN: string }
export type Account = { handle: string; box: number; sub: number; bytes: number; files: number; at: number; created: number }
type JobRow = { handle: string; phase: "copy" | "verify" | "cut" | "done" | "cancel"; to_box: number; to_sub: number; to: string; from_box: number; from_sub: number; from: string | null; at: number }
export type Job = Omit<JobRow, "to" | "from"> & { to: Placement; from: Placement | null }
export type Advice = { handle: string; from: number; to: number; bytes: number }

const HIGH = 0.85, TARGET = 0.8, SPARE = 2, MEASURE_MS = 24 * 3600_000, PURGE_MS = 30 * 86400_000
const RESERVED = ["fleet", "www", "box"] // hosts the worker means something else by
const err = (status: number, message: string) => Object.assign(new Error(message), { status })

// New account: the box with the most free bytes that still has sub-accounts to give.
export function pick(boxes: Box[], accounts: Account[]): Box | undefined {
  const subs: Record<number, number> = {}
  for (const a of accounts) subs[a.box] = (subs[a.box] ?? 0) + 1
  return boxes
    .filter((b) => (subs[b.id] ?? 0) < b.limit - SPARE)
    .sort((x, y) => (y.cap - y.used) - (x.cap - x.used))[0]
}

// A box past HIGH sheds the smallest account that brings it back under TARGET
// (else its largest), towards the box with the most room left after the move.
export function advise(boxes: Box[], accounts: Account[]): Advice[] {
  const out: Advice[] = []
  const subs: Record<number, number> = {}
  for (const a of accounts) subs[a.box] = (subs[a.box] ?? 0) + 1
  for (const b of boxes) {
    if (b.used <= b.cap * HIGH) continue
    const deficit = b.used - b.cap * TARGET
    const mine = accounts.filter((a) => a.box === b.id).sort((x, y) => x.bytes - y.bytes)
    const victim = mine.find((a) => a.bytes >= deficit) ?? mine.at(-1)
    if (!victim) continue
    const to = boxes
      .filter((t) => t.id !== b.id && (subs[t.id] ?? 0) < t.limit - SPARE && t.used + victim.bytes < t.cap * TARGET)
      .sort((x, y) => (y.cap - y.used) - (x.cap - x.used))[0]
    if (to) out.push({ handle: victim.handle, from: b.id, to: to.id, bytes: victim.bytes })
  }
  return out
}

export class Fleet extends DurableObject<FleetEnv> {
  private readonly sql = this.ctx.storage.sql
  private readonly hz = hetzner(this.env.HETZNER_TOKEN)
  private tail: Promise<unknown> = Promise.resolve()
  constructor(ctx: DurableObjectState, env: FleetEnv) {
    super(ctx, env)
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS box (id INTEGER PRIMARY KEY, name TEXT NOT NULL, cap INTEGER NOT NULL, used INTEGER NOT NULL, "limit" INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS account (handle TEXT PRIMARY KEY, box INTEGER NOT NULL, sub INTEGER NOT NULL, bytes INTEGER NOT NULL DEFAULT 0, files INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS job (handle TEXT PRIMARY KEY, phase TEXT NOT NULL, to_box INTEGER NOT NULL, to_sub INTEGER NOT NULL, "to" TEXT NOT NULL, from_box INTEGER NOT NULL, from_sub INTEGER NOT NULL, "from" TEXT, at INTEGER NOT NULL);
    `)
  }

  private authz(handle: string) { return this.env.AUTHZ.get(this.env.AUTHZ.idFromName(handle)) }
  private boxes(): Box[] { return this.sql.exec<Box>(`SELECT * FROM box`).toArray() }
  private accounts(): Account[] { return this.sql.exec<Account>(`SELECT * FROM account ORDER BY handle`).toArray() }
  private jobs(): Job[] {
    return this.sql.exec<JobRow>(`SELECT * FROM job`).toArray().map((j) => ({ ...j, to: JSON.parse(j.to) as Placement, from: j.from ? JSON.parse(j.from) as Placement : null }))
  }
  private async refreshBoxes(): Promise<Box[]> {
    const boxes = await this.hz.boxes()
    this.sql.exec(`DELETE FROM box`)
    for (const b of boxes) this.sql.exec(`INSERT INTO box (id, name, cap, used, "limit") VALUES (?, ?, ?, ?, ?)`, b.id, b.name, b.cap, b.used, b.limit)
    return boxes
  }
  private async subaccount(box: number, handle: string): Promise<{ sub: number; placement: Placement }> {
    const pass = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url") + "!"
    const s = await this.hz.createSubaccount(box, handle, pass)
    return { sub: s.id, placement: { box: String(box), url: `https://${s.server}`, user: s.username, pass } }
  }
  private async arm(): Promise<void> {
    const active = this.jobs().some((j) => j.phase !== "done")
    await this.ctx.storage.setAlarm(Date.now() + (active ? 60_000 : 3600_000))
  }

  // ---- RPC ----
  async account(handle: string): Promise<Record<string, unknown> | null> {
    const a = this.sql.exec<Account>(`SELECT * FROM account WHERE handle = ?`, handle).toArray()[0]
    if (!a) return null
    const box = this.boxes().find((b) => b.id === a.box)
    const job = this.jobs().find((j) => j.handle === handle)
    return { handle, box: box?.name ?? String(a.box), bytes: a.bytes, files: a.files, at: a.at, moving: !!job && job.phase !== "done" }
  }
  // The claim link is shown once; whoever opens it first registers the first passkey.
  async create(handle: string, boxId?: number): Promise<{ handle: string; box: string; url: string; claim: string }> {
    if (!handleOf(`${handle}.${this.env.APEX}`, this.env.APEX) || RESERVED.includes(handle)) throw err(400, "bad handle")
    if (this.sql.exec(`SELECT 1 FROM account WHERE handle = ?`, handle).toArray().length) throw err(409, "handle taken")
    if ((await this.authz(handle).status()).placed) throw err(409, "handle placed outside the fleet")
    const boxes = await this.refreshBoxes()
    const box = boxId ? boxes.find((b) => b.id === boxId) : pick(boxes, this.accounts())
    if (!box) throw err(boxId ? 404 : 507, boxId ? "no such box" : "no box with room")
    const { sub, placement } = await this.subaccount(box.id, handle)
    const claim = Buffer.from(crypto.getRandomValues(new Uint8Array(24))).toString("base64url")
    await this.authz(handle).place(placement, claim)
    this.sql.exec(`INSERT INTO account (handle, box, sub, created) VALUES (?, ?, ?, ?)`, handle, box.id, sub, Date.now())
    return { handle, box: box.name, url: `https://${handle}.${this.env.APEX}/?claim=${claim}`, claim }
  }
  // Every job transition runs under one queue: an outgoing RPC does not hold the DO's
  // input gate, so tick and cancel would otherwise interleave around their awaits.
  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn)
    this.tail = run.then(() => {}, () => {})
    return run
  }
  move(handle: string, boxId: number): Promise<Job> {
    return this.serial(async () => {
      const a = this.sql.exec<Account>(`SELECT * FROM account WHERE handle = ?`, handle).toArray()[0]
      if (!a) throw err(404, "no such account")
      if (this.jobs().some((j) => j.handle === handle)) throw err(409, "move in progress")
      if (a.box === boxId) throw err(400, "already there")
      const box = (await this.refreshBoxes()).find((b) => b.id === boxId)
      if (!box) throw err(404, "no such box")
      const { sub, placement } = await this.subaccount(box.id, handle)
      this.sql.exec(`INSERT INTO job (handle, phase, to_box, to_sub, "to", from_box, from_sub, at) VALUES (?, 'copy', ?, ?, ?, ?, ?, ?)`,
        handle, box.id, sub, JSON.stringify(placement), a.box, a.sub, Date.now())
      await this.authz(handle).copyTo(placement)
      await this.arm()
      return this.jobs().find((j) => j.handle === handle)!
    })
  }
  // Undo an unfinished move: persist `cancel`, the tick thaws, drops the half-copied
  // target and its sub-account. `cut` is the point of no return: place(B) may have applied.
  cancel(handle: string): Promise<void> {
    return this.serial(async () => {
      const job = this.jobs().find((j) => j.handle === handle)
      if (!job) throw err(404, "no move")
      if (job.phase === "cut" || job.phase === "done") throw err(409, "already cutting over")
      this.sql.exec(`UPDATE job SET phase = 'cancel', at = ? WHERE handle = ?`, Date.now(), handle)
      await this.advance(this.jobs().find((j) => j.handle === handle)!, Date.now())
    })
  }
  async measure(): Promise<void> {
    await this.refreshBoxes()
    await each(this.accounts(), 8, Infinity, async (a) => {
      const u = await this.authz(a.handle).usage()
      if (u) this.sql.exec(`UPDATE account SET bytes = ?, files = ?, at = ? WHERE handle = ?`, u.bytes, u.files, Date.now(), a.handle)
    })
    await this.ctx.storage.put("measured", Date.now())
  }
  // copy → (idle) freeze + final copy → verify → (verified) cut → done → (30 d) purge the old box.
  // Every transition is persisted before the RPC it commands; a lost reply is retried
  // next tick and the account's mechanisms tolerate the repeat (copyTo restarts a pass,
  // place returns the same previous placement). One failing job never blocks the others.
  tick(now = Date.now()): Promise<void> {
    return this.serial(async () => {
      for (const job of this.jobs()) {
        try { await this.advance(job, now) }
        catch (e) { console.error(`move ${job.handle} ${job.phase}: ${e instanceof Error ? e.message : String(e)}`) }
      }
    })
  }
  private async advance(job: Job, now: number): Promise<void> {
    const authz = this.authz(job.handle)
    if (job.phase === "copy") {
      const st = await authz.status()
      if (!st.copy || st.copy.to.box !== job.to.box) { await authz.copyTo(job.to); return }
      if (!st.copy.idle) return
      this.sql.exec(`UPDATE job SET phase = 'verify', at = ? WHERE handle = ?`, now, job.handle)
      await authz.freeze()
      await authz.copyTo(job.to)
    } else if (job.phase === "verify") {
      const st = await authz.status()
      if (!st.frozen) { await authz.freeze(); await authz.copyTo(job.to); return } // the freeze reply was lost
      if (!st.copy?.verified) return
      this.sql.exec(`UPDATE job SET phase = 'cut', at = ? WHERE handle = ?`, now, job.handle)
      await this.cut(job, now)
    } else if (job.phase === "cut") {
      await this.cut(job, now)
    } else if (job.phase === "cancel") {
      await authz.abort()
      await authz.purge(job.to)
      await this.hz.deleteSubaccount(job.to_box, job.to_sub)
      this.sql.exec(`DELETE FROM job WHERE handle = ?`, job.handle)
    } else if (job.phase === "done" && now - job.at > PURGE_MS) {
      if (job.from) await authz.purge(job.from)
      await this.hz.deleteSubaccount(job.from_box, job.from_sub)
      this.sql.exec(`DELETE FROM job WHERE handle = ?`, job.handle)
    }
  }
  private async cut(job: Job, now: number): Promise<void> {
    const from = await this.authz(job.handle).place(job.to)
    this.sql.exec(`UPDATE account SET box = ?, sub = ? WHERE handle = ?`, job.to_box, job.to_sub, job.handle)
    this.sql.exec(`UPDATE job SET phase = 'done', "from" = ?, at = ? WHERE handle = ?`, from ? JSON.stringify(from) : null, now, job.handle)
  }
  async alarm(): Promise<void> {
    await this.tick()
    if (Date.now() - ((await this.ctx.storage.get<number>("measured")) ?? 0) > MEASURE_MS) await this.measure()
    await this.arm()
  }

  async fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    try {
      const got = Buffer.from(req.headers.get("authorization")?.replace(/^Bearer /, "") ?? ""), want = Buffer.from(this.env.ADMIN_TOKEN ?? "")
      if (!want.length || got.length !== want.length || !timingSafeEqual(got, want)) throw err(401, "admin token required")
      if (await this.ctx.storage.getAlarm() == null) await this.arm()
      switch (`${req.method} ${url.pathname}`) {
        case "GET /_admin/fleet": {
          const boxes = this.boxes(), accounts = this.accounts()
          return Response.json({ boxes, accounts, jobs: this.jobs().map((j) => ({ ...j, to: j.to.box, from: j.from?.box ?? null })), advice: advise(boxes, accounts) })
        }
        case "POST /_admin/accounts": {
          const body = await req.json() as { handle?: string; box?: number }
          return Response.json(await this.create(String(body.handle ?? ""), body.box))
        }
        case "POST /_admin/move": {
          const body = await req.json() as { handle?: string; box?: number }
          if (!body.box) throw err(400, "box required")
          const job = await this.move(String(body.handle ?? ""), Number(body.box))
          return Response.json({ handle: job.handle, phase: job.phase, to: job.to_box })
        }
        case "DELETE /_admin/move":
          await this.cancel(url.searchParams.get("handle") ?? "")
          return Response.json({ ok: true })
        case "POST /_admin/measure":
          await this.measure()
          return Response.json({ ok: true, accounts: this.accounts() })
        case "POST /_admin/tick":
          await this.tick()
          return Response.json({ jobs: this.jobs().map((j) => ({ handle: j.handle, phase: j.phase })) })
        default:
          throw err(404, "no such route")
      }
    } catch (e) {
      const status = e && typeof e === "object" && "status" in e && typeof e.status === "number" ? e.status : 500
      return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status })
    }
  }
}

layers.push({
  async route(req, env, url) {
    if (url.hostname !== `fleet.${env.APEX}` || !url.pathname.startsWith("/_admin/")) return null
    const fleet = env as FleetEnv // binding declared in wrangler.jsonc next to this file
    return fleet.FLEET.get(fleet.FLEET.idFromName("fleet")).fetch(req)
  },
  async account(env, handle) {
    const fleet = env as FleetEnv
    return fleet.FLEET.get(fleet.FLEET.idFromName("fleet")).account(handle)
  },
})
