// Durable Objects on one machine: the classes the hosted layer is written against (account.ts, wish.ts, reports.ts)
// keep their shape — a name, a storage, an alarm — over one SQLite file. Every object lives in this one process and
// its storage calls are synchronous underneath, so a run of awaits on storage alone is never interleaved with another
// request: what a Durable Object's input gate promised. Values are structured clones (bun:jsc), as Cloudflare kept
// them: a Uint8Array comes back a Uint8Array.
import { Database } from "bun:sqlite"
import { deserialize, serialize } from "bun:jsc"

export type Bind = string | number | null | Uint8Array
export type Rows<T> = Iterable<T> & { toArray(): T[]; one(): T; rowsWritten: number }
export interface Storage {
  get<T>(key: string): Promise<T | undefined>
  get<T>(keys: string[]): Promise<Map<string, T>>
  put(key: string, value: unknown): Promise<void>
  put(pairs: Record<string, unknown>): Promise<void>
  delete(key: string): Promise<boolean>
  delete(keys: string[]): Promise<number>
  list<T = unknown>(opts?: { prefix?: string; limit?: number }): Promise<Map<string, T>>
  transaction<T>(fn: (txn: Storage) => Promise<T>): Promise<T>
  getAlarm(): Promise<number | null>
  setAlarm(at: number | Date): Promise<void>
  deleteAlarm(): Promise<void>
  sql: { exec<T = Record<string, unknown>>(query: string, ...binds: Bind[]): Rows<T> }
}
export type State = { storage: Storage }
export class DurableObject<E = unknown> {
  constructor(readonly ctx: State, readonly env: E) {}
}
// A stub: every method of the object, called as Cloudflare's RPC would be — always a promise.
export type Stub<T> = { [K in keyof T]: T[K] extends (...a: infer A) => infer R ? (...a: A) => Promise<Awaited<R>> : never }
export type Namespace<T> = { idFromName(name: string): string; get(id: string): Stub<T> }

const MAX_TIMER = 2 ** 31 - 1 // setTimeout's ceiling, ~24 days: a later alarm is armed again when this one fires
const ALARM_RETRY_MS = 60_000 // an alarm that threw runs again, as Cloudflare retries it

export function open(path: string): Database {
  const db = new Database(path, { create: true, strict: true })
  db.exec("PRAGMA journal_mode = WAL") // what Litestream replicates from
  db.exec("PRAGMA synchronous = FULL")
  db.exec("PRAGMA busy_timeout = 5000") // Litestream checkpoints beside us
  db.exec("CREATE TABLE IF NOT EXISTS kv (class TEXT NOT NULL, name TEXT NOT NULL, key TEXT NOT NULL, value BLOB NOT NULL, PRIMARY KEY (class, name, key)) WITHOUT ROWID")
  db.exec("CREATE TABLE IF NOT EXISTS alarms (class TEXT NOT NULL, name TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (class, name)) WITHOUT ROWID")
  return db
}

// One class's objects, built on first use and kept: `make` is the class's constructor over its state.
export function namespace<T extends object>(db: Database, cls: string, make: (state: State) => T): Namespace<T> & { restore(): void } {
  const q = {
    get: db.query<{ value: Uint8Array }, [string, string, string]>("SELECT value FROM kv WHERE class = ? AND name = ? AND key = ?"),
    put: db.query<never, [string, string, string, Uint8Array]>("INSERT OR REPLACE INTO kv VALUES (?, ?, ?, ?)"),
    del: db.query<never, [string, string, string]>("DELETE FROM kv WHERE class = ? AND name = ? AND key = ?"),
    list: db.query<{ key: string; value: Uint8Array }, [string, string, string, number]>("SELECT key, value FROM kv WHERE class = ?1 AND name = ?2 AND substr(key, 1, length(?3)) = ?3 ORDER BY key LIMIT ?4"),
    alarm: db.query<{ at: number }, [string, string]>("SELECT at FROM alarms WHERE class = ? AND name = ?"),
    setAlarm: db.query<never, [string, string, number]>("INSERT OR REPLACE INTO alarms VALUES (?, ?, ?)"),
    delAlarm: db.query<never, [string, string]>("DELETE FROM alarms WHERE class = ? AND name = ?"),
    alarms: db.query<{ name: string; at: number }, [string]>("SELECT name, at FROM alarms WHERE class = ?"),
  }
  const objects = new Map<string, T>()
  const timers = new Map<string, Timer>()

  function storage(name: string): Storage {
    const read = (key: string) => { const r = q.get.get(cls, name, key); return r ? deserialize(r.value) : undefined }
    const s: Storage = {
      async get(key: string | string[]) {
        if (!Array.isArray(key)) return read(key)
        const out = new Map<string, unknown>()
        for (const k of key) { const v = read(k); if (v !== undefined) out.set(k, v) }
        return out
      },
      async put(key: string | Record<string, unknown>, value?: unknown) {
        const pairs = typeof key === "string" ? [[key, value] as const] : Object.entries(key)
        db.transaction(() => { for (const [k, v] of pairs) q.put.run(cls, name, k, serialize(v, { binaryType: "nodebuffer" })) })()
      },
      async delete(key: string | string[]) {
        let n = 0
        db.transaction(() => { for (const k of [key].flat()) n += q.del.run(cls, name, k).changes })()
        return (Array.isArray(key) ? n : n > 0) as never
      },
      async list(opts = {}) {
        return new Map(q.list.all(cls, name, opts.prefix ?? "", opts.limit ?? -1).map((r) => [r.key, deserialize(r.value)]))
      },
      // Atomic as Cloudflare's: nothing but storage runs between its awaits (see the head of this file).
      transaction: (fn) => fn(s),
      async getAlarm() { return q.alarm.get(cls, name)?.at ?? null },
      async setAlarm(at) { q.setAlarm.run(cls, name, +at); arm(name, +at) },
      async deleteAlarm() { q.delAlarm.run(cls, name); arm(name, null) },
      sql: {
        exec<R>(query: string, ...binds: Bind[]): Rows<R> {
          const stmt = db.prepare(query)
          const reads = stmt.columnNames.length > 0
          const rows = reads ? (stmt.all(...binds) as R[]) : []
          const rowsWritten = reads ? 0 : stmt.run(...binds).changes
          return {
            [Symbol.iterator]: () => rows[Symbol.iterator](),
            toArray: () => rows,
            one: () => { if (rows.length !== 1) throw new Error(`expected one row, got ${rows.length}`); return rows[0]! },
            rowsWritten,
          }
        },
      },
    }
    return s
  }
  function object(name: string): T {
    let o = objects.get(name)
    if (!o) { o = make({ storage: storage(name) }); objects.set(name, o) }
    return o
  }
  function arm(name: string, at: number | null): void {
    clearTimeout(timers.get(name))
    timers.delete(name)
    if (at !== null) timers.set(name, setTimeout(() => fire(name, at), Math.min(Math.max(0, at - Date.now()), MAX_TIMER)))
  }
  async function fire(name: string, at: number): Promise<void> {
    timers.delete(name)
    if (at > Date.now()) return arm(name, at) // past setTimeout's ceiling: not yet
    if (q.alarm.get(cls, name)?.at !== at) return // moved or cleared since
    q.delAlarm.run(cls, name)
    try { const o = object(name); if ("alarm" in o && typeof o.alarm === "function") await o.alarm() }
    catch (e) {
      console.error(`${cls}:${name} alarm: ${e instanceof Error ? e.message : e}`)
      if (!q.alarm.get(cls, name)) { const t = Date.now() + ALARM_RETRY_MS; q.setAlarm.run(cls, name, t); arm(name, t) }
    }
  }
  return {
    idFromName: (name) => name,
    get: (name) => new Proxy({}, {
      get: (_t, method) => (method === "then" ? undefined : async (...args: unknown[]) => {
        const o = object(name), fn: unknown = Reflect.get(o, method)
        if (typeof fn !== "function") throw new TypeError(`${cls} has no method ${String(method)}`) // as Cloudflare's RPC answers it
        return fn.apply(o, args)
      }),
    }) as Stub<T>,
    // The alarms the last process left armed.
    restore() { for (const r of q.alarms.all(cls)) arm(r.name, r.at) },
  }
}
