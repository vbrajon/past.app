import { expect, test } from "bun:test"
import { createObjects } from "./authz"
import type { BlobStore } from "./store"

// The pump carries big bodies as parts: the same cap, `?part=n&of=N&size=S&psize=P`, a manifest at the key.
// What a client observes: one object, whole or by range, gone with its parts on DELETE; parts never listed.
function memoryStore(): BlobStore & { map: Map<string, Uint8Array> } {
  const map = new Map<string, Uint8Array>()
  return {
    kind: "fs", label: "mem", info: { kind: "fs" }, map,
    async get(key, range) {
      const b = map.get(key)
      if (!b) return new Response(null, { status: 404 })
      if (!range) return new Response(b, { headers: { "content-length": String(b.length) } })
      const end = Math.min(range.end, b.length - 1)
      const slice = b.subarray(range.start, end + 1)
      return new Response(slice, { status: 206, headers: { "content-range": `bytes ${range.start}-${end}/${b.length}`, "content-length": String(slice.length) } })
    },
    async put(key, body) { map.set(key, body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer())) },
    async delete(key) { map.delete(key) },
    async list(prefix) { return [...map].filter(([k]) => k.startsWith(prefix)).map(([key, b]) => ({ key, size: b.length, mtime: 0 })) },
  }
}

test("parted PUT reads back whole and by range, deletes with its parts, hides them from listings", async () => {
  const store = memoryStore()
  const objects = createObjects(store, new Uint8Array(32))
  const bytes = crypto.getRandomValues(new Uint8Array(250))
  const psize = 100, of = 3
  const base = `http://x${objects.mint("PUT", "o/big")}`
  for (let n = 1; n <= of; n++) {
    const r = await objects.fetch(new Request(`${base}&part=${n}&of=${of}&size=${bytes.length}&psize=${psize}`, { method: "PUT", body: bytes.subarray((n - 1) * psize, n * psize) }), new URL(`${base}&part=${n}&of=${of}&size=${bytes.length}&psize=${psize}`))
    expect(r.status).toBe(204)
  }
  expect([...store.map.keys()].filter((k) => k !== "o/big").every((k) => k.includes("/.p/"))).toBe(true) // a dot segment: /ls skips it, the drive's maintenance never sees it
  const get = `http://x${objects.mint("GET", "o/big")}`
  const whole = await objects.fetch(new Request(get), new URL(get))
  expect(whole.headers.get("content-length")).toBe("250")
  expect(new Uint8Array(await whole.arrayBuffer())).toEqual(bytes)
  const ranged = await objects.fetch(new Request(get, { headers: { range: "bytes=95-205" } }), new URL(get))
  expect({ status: ranged.status, range: ranged.headers.get("content-range") }).toEqual({ status: 206, range: "bytes 95-205/250" })
  expect(new Uint8Array(await ranged.arrayBuffer())).toEqual(bytes.subarray(95, 206))
  const del = `http://x${objects.mint("DELETE", "o/big")}`
  expect((await objects.fetch(new Request(del, { method: "DELETE" }), new URL(del))).status).toBe(204)
  expect([...store.map.keys()]).toEqual([])
})

// An upload paused past the sweep of its folder (hosted/account.ts deletes parts no manifest names) comes back to
// write its last part over nothing: the manifest is refused, so no object ever names parts that are gone.
test("the last part lands a manifest only over every part at its length", async () => {
  const store = memoryStore()
  const objects = createObjects(store, new Uint8Array(32))
  const bytes = crypto.getRandomValues(new Uint8Array(250))
  const base = `http://x${objects.mint("PUT", "o/late")}`
  const put = (n: number) => { const u = `${base}&part=${n}&of=3&size=250&psize=100`; return objects.fetch(new Request(u, { method: "PUT", body: bytes.subarray((n - 1) * 100, n * 100) }), new URL(u)) }
  await put(1)
  await put(2)
  store.map.delete("o/.p/late/1") // swept while the phone slept
  const last = await put(3)
  expect([last.status, await last.json(), store.map.has("o/late")]).toEqual([409, { error: "o/late: parts 1 missing, upload again" }, false])
})

test("a small real object is served as is", async () => {
  const store = memoryStore()
  const objects = createObjects(store, new Uint8Array(32))
  const empty = new Uint8Array(80).fill(0x44) // an empty sealed file: header + one tag, under the manifest size
  const put = `http://x${objects.mint("PUT", "o/e")}`
  await objects.fetch(new Request(put, { method: "PUT", body: empty }), new URL(put))
  const get = `http://x${objects.mint("GET", "o/e")}`
  expect(new Uint8Array(await (await objects.fetch(new Request(get), new URL(get))).arrayBuffer())).toEqual(empty)
  const head = await objects.fetch(new Request(get, { headers: { range: "bytes=0-3" } }), new URL(get))
  expect({ status: head.status, len: (await head.arrayBuffer()).byteLength }).toEqual({ status: 206, len: 4 })
})

test("a whole object is one store read and keeps its length; a parted one is its manifest, then its parts", async () => {
  const store = memoryStore()
  const objects = createObjects(store, new Uint8Array(32))
  const reads: string[] = []
  const get = store.get
  store.get = (key, range) => { reads.push(range ? `${key} ${range.start}-${range.end}` : key); return get(key, range) }
  const put = async (key: string, body: Uint8Array, q = "") => { const u = `http://x${objects.mint("PUT", key)}${q}`; await objects.fetch(new Request(u, { method: "PUT", body }), new URL(u)) }
  const read = async (key: string) => {
    const u = `http://x${objects.mint("GET", key)}`
    const r = await objects.fetch(new Request(u), new URL(u))
    return { status: r.status, length: r.headers.get("content-length"), bytes: new Uint8Array(await r.arrayBuffer()), reads: reads.splice(0) }
  }

  const thumb = crypto.getRandomValues(new Uint8Array(500))
  await put("t/x", thumb)
  const empty = new Uint8Array(80).fill(0x44) // an empty sealed file: under MANIFEST_MAX, not a manifest
  await put("o/e", empty)
  const parted = crypto.getRandomValues(new Uint8Array(250))
  for (let n = 1; n <= 3; n++) await put("o/big", parted.subarray((n - 1) * 100, n * 100), `&part=${n}&of=3&size=250&psize=100`)
  reads.length = 0

  expect(await read("t/x")).toEqual({ status: 200, length: "500", bytes: thumb, reads: ["t/x"] })
  expect(await read("o/e")).toEqual({ status: 200, length: "80", bytes: empty, reads: ["o/e"] })
  expect(await read("o/big")).toEqual({ status: 200, length: "250", bytes: parted, reads: ["o/big", "o/.p/big/1 0-99", "o/.p/big/2 0-99", "o/.p/big/3 0-49"] })
  expect((await read("o/none")).status).toBe(404)
})
