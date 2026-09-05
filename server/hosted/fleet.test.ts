import { Database } from "bun:sqlite"
import { expect, mock, test } from "bun:test"
import type { Copy, Placement, Status } from "./account"

// Fake account DOs: a status bag per handle, every mechanism recorded.
type Stub = Status & { placement?: Placement; previous?: Placement; lose?: boolean; gate?: Promise<void>; entered?: () => void; failAbort?: boolean; calls: string[] }
const stubs: Record<string, Stub> = {}
const stub = (id: string) => {
  const s = (stubs[id] ??= { placed: true, box: "10", frozen: false, copy: null, calls: [] })
  return {
    async status() { s.entered?.(); await s.gate; return { placed: s.placed, box: s.box, frozen: s.frozen, copy: s.copy } },
    // Mirrors account.ts: applies, remembers `previous`, idempotent on repeat; `lose` = reply lost after applying.
    async place(p: Placement) {
      s.calls.push(`place ${p.box}`)
      if (s.placement?.url !== p.url) { s.previous = s.placement; s.placement = p; s.box = p.box; s.frozen = false; s.copy = null }
      if (s.lose) throw new Error("reply lost")
      return s.previous
    },
    async freeze() { s.calls.push("freeze"); s.frozen = true },
    async copyTo(to: Placement) { s.calls.push(`copyTo ${to.box}`); s.copy = { to, passes: 0, idle: false, verified: false, copied: 0, deleted: 0, at: 0 } },
    async abort() {
      if (s.failAbort) { s.failAbort = false; throw new Error("evicted") } // the DO dies between the persisted phase and its RPCs
      s.calls.push("abort"); s.frozen = false; s.copy = null
    },
    async purge(p: Placement) { s.calls.push(`purge ${p.box}`); return 3 },
    async usage() { return { bytes: 7, files: 2 } },
  }
}
const hz = { deleted: [] as string[], boxes: [{ id: 10, name: "fsn-1", cap: 100, used: 90, limit: 100 }, { id: 20, name: "hel-1", cap: 100, used: 10, limit: 100 }] }
mock.module("./hetzner", () => ({
  hetzner: () => ({
    async boxes() { return hz.boxes },
    async createSubaccount(box: number, handle: string) { return { id: box * 1000, username: `u-${handle}`, server: `u-${handle}.box${box}` } },
    async deleteSubaccount(box: number, id: number) { hz.deleted.push(`${box}/${id}`) },
  }),
}))
mock.module("cloudflare:workers", () => ({
  DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} },
}))
// Dynamic on purpose: the mocks above must be registered before fleet.ts resolves its imports.
const { Fleet, advise, pick } = await import("./fleet")

function fakeCtx() {
  const db = new Database(":memory:")
  const kv = new Map<string, unknown>()
  let alarm: number | null = null
  return {
    alarm: () => alarm,
    storage: {
      sql: {
        exec(q: string, ...params: (string | number | null)[]) {
          if (!params.length && q.trim().split(";").filter((s) => s.trim()).length > 1) { db.exec(q); return { toArray: () => [] } }
          const rows = db.query(q).all(...params)
          return { toArray: () => rows }
        },
      },
      async get<T>(key: string) { return kv.get(key) as T | undefined },
      async put(key: string, value: unknown) { kv.set(key, value) },
      async getAlarm() { return alarm },
      async setAlarm(t: number) { alarm = t },
    },
  }
}
const env = {
  ASSETS: {} as Fetcher, APEX: "past.app", OWNER: "owner", HETZNER_TOKEN: "t", ADMIN_TOKEN: "admin",
  AUTHZ: { idFromName: (n: string) => n, get: (id: string) => stub(id) } as never,
  FLEET: {} as never,
}
const DAY = 86400_000

test("move: copy until idle, freeze + final copy, cut over when verified, purge the old box after 30 days", async () => {
  const fleet = new Fleet(fakeCtx() as never, env)
  stubs.alice = { placed: false, box: undefined, frozen: false, copy: null, calls: [] }
  const created = await fleet.create("alice")
  expect(created).toMatchObject({ handle: "alice", box: "hel-1" })
  expect(created.url).toBe(`https://past.app/alice/?claim=${created.claim}`)
  expect(created.claim.length).toBeGreaterThanOrEqual(32)
  expect(stubs.alice!.calls).toEqual(["place 20"])
  expect(stubs.alice!.placement).toMatchObject({ box: "20", url: "https://u-alice.box20", user: "u-alice" })

  const job = await fleet.move("alice", 10)
  expect(job).toMatchObject({ handle: "alice", phase: "copy", to_box: 10, to_sub: 10000, from_box: 20, from_sub: 20000 })
  expect(stubs.alice!.calls.at(-1)).toBe("copyTo 10")

  await fleet.tick(1000)
  expect(stubs.alice!.calls.length).toBe(2) // still copying: nothing new
  stubs.alice!.copy!.idle = true
  await fleet.tick(2000)
  expect(stubs.alice!.calls.slice(2)).toEqual(["freeze", "copyTo 10"])
  expect(await fleet.account("alice")).toMatchObject({ moving: true, box: "hel-1" })

  await fleet.tick(3000)
  expect(stubs.alice!.calls.length).toBe(4) // frozen pass not verified yet
  stubs.alice!.copy!.idle = true
  stubs.alice!.copy!.verified = true
  await fleet.tick(4000)
  expect(stubs.alice!.calls.at(-1)).toBe("place 10")
  expect(await fleet.account("alice")).toMatchObject({ moving: false, box: "fsn-1" })

  await fleet.tick(4000 + 29 * DAY)
  expect(hz.deleted).toEqual([])
  await fleet.tick(4000 + 31 * DAY)
  expect(stubs.alice!.calls.at(-1)).toBe("purge 20")
  expect(hz.deleted).toEqual(["20/20000"])
  expect(await fleet.account("alice")).toMatchObject({ moving: false, box: "fsn-1" })

  await fleet.measure()
  expect(await fleet.account("alice")).toMatchObject({ bytes: 7, files: 2 })
})

test("cut over survives a lost place reply; cancel refuses once cutting; the old placement is still learned", async () => {
  const fleet = new Fleet(fakeCtx() as never, env)
  stubs.carol = { placed: false, box: undefined, frozen: false, copy: null, calls: [] }
  await fleet.create("carol", 20)
  const from = stubs.carol!.placement
  await fleet.move("carol", 10)
  stubs.carol!.copy!.idle = true
  await fleet.tick(1000) // → verify
  stubs.carol!.copy!.idle = true
  stubs.carol!.copy!.verified = true
  stubs.carol!.lose = true
  await fleet.tick(2000) // place applied on the account, reply lost
  expect(stubs.carol!.box).toBe("10")
  expect(await fleet.account("carol")).toMatchObject({ moving: true, box: "hel-1" }) // fleet has not heard yet
  await expect(fleet.cancel("carol")).rejects.toMatchObject({ status: 409 })
  expect(stubs.carol!.calls).not.toContain("purge 10")
  hz.deleted.length = 0
  stubs.carol!.lose = false
  await fleet.tick(3000) // retry: same previous placement comes back
  expect(stubs.carol!.calls.filter((c) => c === "place 10")).toHaveLength(2)
  expect(await fleet.account("carol")).toMatchObject({ moving: false, box: "fsn-1" })
  await fleet.tick(3000 + 31 * DAY)
  expect(stubs.carol!.calls.at(-1)).toBe(`purge ${from!.box}`)
  expect(hz.deleted).toEqual(["20/20000"])
})

test("cancel arriving while a tick is suspended on status() cannot purge a placement the tick is about to make live", async () => {
  const fleet = new Fleet(fakeCtx() as never, env)
  stubs.dave = { placed: false, box: undefined, frozen: false, copy: null, calls: [] }
  await fleet.create("dave", 20)
  await fleet.move("dave", 10)
  stubs.dave!.copy!.idle = true
  await fleet.tick(1000) // → verify
  // The tick reads status() and suspends there; the account gets verified meanwhile; cancel lands during the await.
  const gate = Promise.withResolvers<void>(), entered = Promise.withResolvers<void>()
  stubs.dave!.gate = gate.promise
  stubs.dave!.entered = entered.resolve
  const tick = fleet.tick(2000)
  await entered.promise
  const cancel = fleet.cancel("dave")
  stubs.dave!.copy!.idle = true
  stubs.dave!.copy!.verified = true
  hz.deleted.length = 0
  gate.resolve()
  await tick
  await expect(cancel).rejects.toMatchObject({ status: 409 })
  expect(stubs.dave!.box).toBe("10")
  expect(stubs.dave!.calls).not.toContain("abort")
  expect(stubs.dave!.calls).not.toContain("purge 10")
  expect(hz.deleted).toEqual([])
  expect(await fleet.account("dave")).toMatchObject({ moving: false, box: "fsn-1" })
})

test("cancel is a persisted phase: interrupted before its RPCs, it resumes on the next tick instead of the copy", async () => {
  const fleet = new Fleet(fakeCtx() as never, env)
  stubs.erin = { placed: false, box: undefined, frozen: false, copy: null, calls: [], failAbort: true }
  await fleet.create("erin", 20)
  await fleet.move("erin", 10)
  hz.deleted.length = 0
  await expect(fleet.cancel("erin")).rejects.toThrow("evicted")
  expect(hz.deleted).toEqual([])
  expect(await fleet.account("erin")).toMatchObject({ moving: true })
  stubs.erin!.calls.length = 0
  await fleet.tick(3000)
  expect(stubs.erin!.calls).toEqual(["abort", "purge 10"]) // no status(), no copyTo: the cancel, not the move, resumed
  expect(hz.deleted).toEqual(["10/10000"])
  expect(await fleet.account("erin")).toMatchObject({ moving: false, box: "hel-1" })
})

test("cancel thaws, purges the half-copied target and drops its sub-account", async () => {
  const fleet = new Fleet(fakeCtx() as never, env)
  stubs.bob = { placed: false, box: undefined, frozen: false, copy: null, calls: [] }
  await fleet.create("bob", 20)
  await fleet.move("bob", 10)
  await expect(fleet.move("bob", 10)).rejects.toMatchObject({ status: 409 })
  hz.deleted.length = 0
  await fleet.cancel("bob")
  expect(stubs.bob!.calls.slice(-2)).toEqual(["abort", "purge 10"])
  expect(hz.deleted).toEqual(["10/10000"])
  expect(await fleet.account("bob")).toMatchObject({ moving: false, box: "hel-1" })
})

test("create refuses bad handles, taken handles and handles placed outside the fleet", async () => {
  const fleet = new Fleet(fakeCtx() as never, env)
  await expect(fleet.create("Bad_Handle")).rejects.toMatchObject({ status: 400 })
  await expect(fleet.create("fleet")).rejects.toMatchObject({ status: 400 }) // reserved: the admin host
  await expect(fleet.create("drive")).rejects.toMatchObject({ status: 400 }) // reserved: alias host
  await expect(fleet.create("taken")).rejects.toMatchObject({ status: 409 }) // stub defaults to placed
})

test("pick and advise", () => {
  const boxes = [{ id: 1, name: "a", cap: 100, used: 90, limit: 4 }, { id: 2, name: "b", cap: 100, used: 20, limit: 100 }]
  const accounts = [
    { handle: "big", box: 1, sub: 1, bytes: 60, files: 0, at: 0, created: 0 },
    { handle: "mid", box: 1, sub: 2, bytes: 20, files: 0, at: 0, created: 0 },
    { handle: "tiny", box: 1, sub: 3, bytes: 5, files: 0, at: 0, created: 0 },
  ]
  expect(pick(boxes, accounts)?.id).toBe(2)
  // deficit 10: "mid" is the smallest account that clears it
  expect(advise(boxes, accounts)).toEqual([{ handle: "mid", from: 1, to: 2, bytes: 20 }])
  // box 1 has 3 of 4 sub-accounts: with SPARE it takes no newcomer even when emptier
  expect(pick([{ ...boxes[0]!, used: 0 }, boxes[1]!], accounts)?.id).toBe(2)
})
