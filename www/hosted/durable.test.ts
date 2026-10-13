import { expect, test } from "bun:test"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DurableObject, namespace, open, type State } from "./durable"

class Counter extends DurableObject<{ rang: PromiseWithResolvers<string> }> {
  async bump(by: number) { const n = ((await this.ctx.storage.get<number>("n")) ?? 0) + by; await this.ctx.storage.put("n", n); return n }
  async alarm() { this.env.rang.resolve(`n=${await this.ctx.storage.get("n")}`) }
  votes() { return this.ctx.storage.sql.exec<{ n: number }>("SELECT count(*) AS n FROM votes").one().n }
}
// One process's view of the file: its namespace, the state of the object it built, and its alarm ringing.
function boot(path: string) {
  const made: { state?: State } = {}
  const env = { rang: Promise.withResolvers<string>() }
  const db = open(path)
  const ns = namespace(db, "Counter", (s) => { made.state = s; return new Counter(s, env) })
  return { db, ns, made, rang: env.rang.promise }
}

test("state outlives the process: values as stored (bytes too), prefix listings in key order, deletes counted, an alarm left armed rings once restored", async () => {
  const path = join(mkdtempSync(join(tmpdir(), "durable-")), "past.db")
  const one = boot(path)
  expect([await one.ns.get("a").bump(2), await one.ns.get("a").bump(3)]).toEqual([2, 5])

  const two = boot(path)
  await two.ns.get("a").bump(0)
  const s = two.made.state!.storage
  await s.put({ "sh:2": { visits: 1 }, "sh:1": { visits: 3 }, other: 1, capSecret: new Uint8Array([1, 2, 3]) })
  expect([...(await s.list({ prefix: "sh:" })).entries()]).toEqual([["sh:1", { visits: 3 }], ["sh:2", { visits: 1 }]])
  expect([...(await s.list({ prefix: "sh:", limit: 1 })).keys()]).toEqual(["sh:1"])
  expect(await s.get("capSecret")).toEqual(new Uint8Array([1, 2, 3]))
  expect([await s.delete(["sh:1", "sh:2", "nope"]), await s.delete("other"), await s.delete("other")]).toEqual([2, true, false])
  expect(await s.get("n")).toBe(5) // the first process wrote it

  // What a process that died with an alarm armed leaves behind: the row, and no timer.
  two.db.query("INSERT OR REPLACE INTO alarms VALUES (?, ?, ?)").run("Counter", "a", Date.now() - 1)
  const three = boot(path)
  three.ns.restore()
  expect(await three.rang).toBe("n=5")
  expect(await three.made.state!.storage.getAlarm()).toBeNull()
  await expect(three.ns.get("a").rang()).rejects.toThrow("Counter has no method rang") // a field is no method, as Cloudflare's RPC says
})

test("sql: the object's own tables, rows written and exactly-one reads", async () => {
  const { ns, made } = boot(":memory:")
  await ns.get("wish").bump(0)
  const sql = made.state!.storage.sql
  sql.exec("CREATE TABLE votes (issue INTEGER, email TEXT, PRIMARY KEY (issue, email))")
  expect([sql.exec("INSERT OR IGNORE INTO votes VALUES (?, ?)", 1, "a@x").rowsWritten, sql.exec("INSERT OR IGNORE INTO votes VALUES (?, ?)", 1, "a@x").rowsWritten]).toEqual([1, 0])
  expect(await ns.get("wish").votes()).toBe(1)
  expect(() => sql.exec("SELECT * FROM votes WHERE issue = 9").one()).toThrow("expected one row, got 0")
})
