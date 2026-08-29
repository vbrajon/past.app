import { expect, test } from "bun:test"
import { memoryKv, pruneExpired } from "./authz"

test("concurrent take: one winner, key gone", async () => {
  const kv = memoryKv()
  await kv.put("ch:x", { type: "get", exp: Date.now() + 60_000 })
  const [a, b] = await Promise.all([kv.take("ch:x"), kv.take("ch:x")])
  expect([a, b].filter(Boolean)).toHaveLength(1)
  expect(await kv.get("ch:x")).toBeUndefined()
})

test("pruneExpired drops dead ch and old rl", async () => {
  const kv = memoryKv()
  const now = 1_700_000_000_000
  await kv.put("ch:dead", { type: "get", exp: now - 1 })
  await kv.put("ch:live", { type: "get", exp: now + 60_000 })
  await kv.put("rl:1.1.1.1:1", 9)
  await kv.put(`rl:1.1.1.1:${Math.floor(now / 60_000)}`, 3)
  await pruneExpired(kv, now)
  expect(await kv.get("ch:dead")).toBeUndefined()
  expect(await kv.get("ch:live")).toEqual({ type: "get", exp: now + 60_000 })
  expect(await kv.get("rl:1.1.1.1:1")).toBeUndefined()
})
