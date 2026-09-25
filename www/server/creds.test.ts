import { expect, test } from "bun:test"
import { createAuthz } from "./authz"
import type { BlobStore } from "./store"

// A store that refuses the next N writes of the credential file, like a Storage Box answering 507.
function flakyStore() {
  const map = new Map<string, Uint8Array>()
  const s = {
    kind: "fs", label: "mem", info: { kind: "fs" }, map, refuse: 0,
    async get(key: string) { const b = map.get(key); return b ? new Response(b) : new Response(null, { status: 404 }) },
    async put(key: string, body: ReadableStream<Uint8Array> | Uint8Array) {
      if (key === ".auth/state.json" && s.refuse > 0) { s.refuse--; throw Object.assign(new Error("webdav PUT .auth/state.json: 507"), { status: 507 }) }
      map.set(key, body instanceof Uint8Array ? body : new Uint8Array(await new Response(body).arrayBuffer()))
    },
    async delete(key: string) { map.delete(key) },
    async list() { return [] },
  }
  return s as typeof s & BlobStore
}

test("a revocation the store refused is not half-done: the credential stays listed, and the retry lands", async () => {
  const store = flakyStore()
  const proof = Buffer.from("paper").toString("base64url")
  store.map.set(".auth/state.json", new TextEncoder().encode(JSON.stringify({
    recovery: { pub: "", envelope: "e", proof, label: "recovery", counter: 0, at: 0 },
    laptop: { pub: "AA", label: "laptop", counter: 0, at: 0 },
  })))
  const authz = await createAuthz({ store, origins: ["http://x"], serveWww: async () => null })
  const call = (path: string, init?: RequestInit) => authz.fetch(new Request(`http://x${path}`, init))
  const { token } = await (await call("/recover", { method: "POST", body: JSON.stringify({ proof }) })).json() as { token: string }
  const auth = { authorization: `Bearer ${token}` }
  const listed = async () => (await call("/creds", { headers: auth })).json()
  const both = [
    { id: "recovery", label: "recovery", at: 0, hasEnvelope: true, passkey: false },
    { id: "laptop", label: "laptop", at: 0, hasEnvelope: false, passkey: true },
  ]

  store.refuse = 1
  expect((await call("/cred?id=laptop", { method: "DELETE", headers: auth })).status).toBe(507)
  expect(await listed()).toEqual(both)
  expect((await call("/cred?id=laptop", { method: "DELETE", headers: auth })).status).toBe(200)
  expect(await listed()).toEqual([both[0]])
  expect(Object.keys(JSON.parse(new TextDecoder().decode(store.map.get(".auth/state.json"))))).toEqual(["recovery"])
})
