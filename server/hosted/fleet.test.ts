import { expect, mock, test } from "bun:test"

mock.module("cloudflare:workers", () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }))
mock.module("./fleet.html", () => ({ default: "<title>Fleet</title>" })) // a wrangler Text rule in prod
// Dynamic on purpose: the mock above must be registered before fleet.ts resolves its imports.
const { fleet } = await import("./fleet")

// A stand-in Access team: one RSA key, its certs endpoint, JWTs it signs. Hetzner answers one box, two sub-accounts.
const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])
const jwk = { ...(await crypto.subtle.exportKey("jwk", publicKey)), kid: "k1" }
const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url")
async function jwt(claims: Record<string, unknown>, kid = "k1"): Promise<string> {
  const body = `${b64u({ alg: "RS256", kid })}.${b64u(claims)}`
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, Buffer.from(body))
  return `${body}.${Buffer.from(sig).toString("base64url")}`
}
const good = { aud: ["aud-1"], exp: Math.floor(Date.now() / 1000) + 60, iss: "https://acme.cloudflareaccess.com", email: "op@acme.io" }
const hetzner: Record<string, unknown> = {
  "/v1/storage_boxes?per_page=50": { storage_boxes: [{ id: 7, name: "drive", server: "u7.box", status: "active", location: { name: "fsn1" }, storage_box_type: { size: 100, subaccounts_limit: 100 }, stats: { size_data: 90, size_snapshots: 1 }, snapshot_plan: null, protection: { delete: true } }] },
  "/v1/storage_boxes/7/subaccounts": { subaccounts: [{ id: 1, name: "ann", username: "u7-sub1", server: "u7-sub1.box", home_directory: "ann" }, { id: 2, name: "x", username: "u7-sub2", server: "u7-sub2.box", home_directory: "t/x" }] },
}
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
  if (u.hostname === "acme.cloudflareaccess.com") return Response.json({ keys: [jwk] })
  if (u.hostname === "api.hetzner.com") return Response.json(hetzner[u.pathname + u.search] ?? {}, { status: hetzner[u.pathname + u.search] ? 200 : 404 })
  return realFetch(input, init)
}) as typeof fetch

const usage = { ann: { bytes: 42, files: 3, at: 1000 } }
const env = {
  ASSETS: {} as Fetcher, APEX: "past.app", ADMIN_TOKEN: "s3cret", HETZNER_TOKEN: "ro", ACCESS_TEAM: "acme", ACCESS_AUD: "aud-1",
  AUTHZ: { idFromName: (n: string) => n, get: (h: string) => ({ usage: async (fresh: boolean) => (fresh ? { ...usage[h as "ann"], at: 2000 } : usage[h as "ann"]) ?? null }) } as never,
}
const at = (path: string, init?: RequestInit, e = env) => fleet(new Request(`https://fleet.past.app${path}`, init), e as never, new URL(`https://fleet.past.app${path}`), () => {})

test("the view needs a JWT Access signed for this audience; no Access configured refuses everyone", async () => {
  expect((await at("/api/fleet")).status).toBe(401)
  expect((await at("/", { headers: { cookie: `CF_Authorization=${await jwt(good)}` } })).status).toBe(200)
  expect((await at("/api/fleet", { headers: { "cf-access-jwt-assertion": await jwt(good) } })).status).toBe(200)
  expect((await at("/api/fleet", { headers: { "cf-access-jwt-assertion": await jwt({ ...good, aud: "other" }) } })).status).toBe(401)
  expect((await at("/api/fleet", { headers: { "cf-access-jwt-assertion": await jwt({ ...good, exp: good.exp - 120 }) } })).status).toBe(401)
  expect((await at("/api/fleet", { headers: { "cf-access-jwt-assertion": await jwt({ ...good, iss: "https://evil.cloudflareaccess.com" }) } })).status).toBe(401)
  expect((await at("/api/fleet", { headers: { "cf-access-jwt-assertion": await jwt(good, "k2") } })).status).toBe(401) // unknown key
  expect((await at("/api/fleet", { headers: { "cf-access-jwt-assertion": (await jwt(good)).slice(0, -4) + "AAAA" } })).status).toBe(401) // bad signature
  expect((await at("/api/fleet", { headers: { "cf-access-jwt-assertion": await jwt(good) } }, { ...env, ACCESS_AUD: "" })).status).toBe(401)
})

test("the view joins Hetzner boxes and sub-accounts with each account's usage; a sub-account whose name is not its home is flagged, not measured", async () => {
  const r = await at("/api/fleet", { headers: { "cf-access-jwt-assertion": await jwt(good) } })
  const f = await r.json() as { boxes: unknown[]; accounts: unknown[] }
  expect(f.boxes).toEqual([{ id: 7, name: "drive", location: "fsn1", server: "u7.box", status: "active", cap: 100, used: 90, snapshots: 1, limit: 100, plan: false, protected: true }])
  expect(f.accounts).toEqual([
    { handle: "ann", box: 7, username: "u7-sub1", account: true, usage: { bytes: 42, files: 3, at: 1000 } },
    { handle: "x", box: 7, username: "u7-sub2", account: false, usage: null },
  ])
  const fresh = await (await at("/api/fleet?fresh", { headers: { "cf-access-jwt-assertion": await jwt(good) } })).json() as { accounts: { usage: { at: number } }[] }
  expect(fresh.accounts[0]!.usage.at).toBe(2000)
})
