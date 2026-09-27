import { expect, mock, test } from "bun:test"

mock.module("cloudflare:workers", () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }))
mock.module("./fleet.html", () => ({ default: "<title>Fleet</title>" })) // a wrangler Text rule in prod
mock.module("./signup.html", () => ({ default: "" }))
mock.module("./members.js", () => ({ default: "" }))
mock.module("./wish.html", () => ({ default: "" }))
// Dynamic on purpose: the mock above must be registered before fleet.ts resolves its imports.
const { fleet } = await import("./fleet")

// A stand-in Access team: one RSA key, its certs endpoint, JWTs it signs. Hetzner answers one box, two sub-accounts.
const { publicKey, privateKey } = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])
const jwk = { ...(await crypto.subtle.exportKey("jwk", publicKey)), kid: "k1", alg: "RS256", use: "sig" } // Access certs look like this
const b64u = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url")
async function jwt(claims: Record<string, unknown>, kid = "k1"): Promise<string> {
  const body = `${b64u({ alg: "RS256", kid })}.${b64u(claims)}`
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privateKey, Buffer.from(body))
  return `${body}.${Buffer.from(sig).toString("base64url")}`
}
const good = { aud: ["aud-1"], exp: Math.floor(Date.now() / 1000) + 60, iss: "https://acme.cloudflareaccess.com", email: "op@acme.io" }
// Hetzner: one box, two sub-accounts; writes are recorded and answer a settled action.
const subs = [{ id: 1, name: "ann", username: "u7-sub1", server: "u7-sub1.box", home_directory: "ann" }, { id: 2, name: "x", username: "u7-sub2", server: "u7-sub2.box", home_directory: "t/x" }]
const hz: string[] = []
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
  if (u.hostname.endsWith(".cloudflareaccess.com")) return Response.json({ keys: [jwk] }) // any team publishes its keys: the issuer alone decides nothing
  if (u.hostname !== "api.hetzner.com") return realFetch(input, init)
  const method = init?.method ?? "GET", path = u.pathname.slice(3)
  if (method !== "GET") hz.push(`${method} ${path} ${init?.body ? JSON.stringify(JSON.parse(String(init.body))) : ""}`.trim())
  if (path === "/storage_boxes") return Response.json({ storage_boxes: [{ id: 7, name: "drive", server: "u7.box", status: "active", location: { name: "fsn1" }, storage_box_type: { size: 100, subaccounts_limit: 100 }, stats: { size_data: 90, size_snapshots: 1 }, snapshot_plan: null, protection: { delete: true } }] })
  if (path === "/storage_boxes/7/subaccounts" && method === "GET") return Response.json({ subaccounts: subs })
  if (path === "/storage_boxes/7/subaccounts" && method === "POST") { subs.push({ id: 3, name: "bob", username: "u7-sub3", server: "u7-sub3.box", home_directory: "bob" }); return Response.json({ subaccount: { id: 3 }, action: { id: 9, status: "running" } }) }
  if (path === "/storage_boxes/7/subaccounts/3") return Response.json({ subaccount: subs[2] })
  if (path.startsWith("/storage_boxes/actions/")) return Response.json({ action: { id: 9, status: "success" } })
  if (path.startsWith("/storage_boxes/7/subaccounts/")) return Response.json({ action: { id: 9, status: "running" } })
  return new Response("no route", { status: 404 })
}) as typeof fetch

const usage = { ann: { bytes: 42, objects: 3, at: 1000 } }
const dos: Record<string, string[]> = {}
const env = {
  ASSETS: {} as Fetcher, APEX: "past.app", HETZNER_TOKEN: "rw", ACCESS_TEAM: "acme", ACCESS_AUD: "aud-1",
  AUTHZ: { idFromName: (n: string) => n, get: (h: string) => ({
    usage: async (fresh: boolean) => (fresh ? { ...usage[h as "ann"], at: 2000 } : usage[h as "ann"]) ?? null,
    place: async (p: { url: string; user: string; pass: string }, o: { claim?: string }) => { (dos[h] ??= []).push(`place ${p.url} ${p.user} ${p.pass.length}${o.claim ? " claim" : ""}`) },
    unplace: async () => { (dos[h] ??= []).push("unplace") },
    claim: async () => (h === "ann" ? null : 1234),
    reclaim: async (token: string) => { (dos[h] ??= []).push(`reclaim ${token.length}`); return h !== "ann" },
  }) } as never,
}
const forgotten: string[] = []
const at = (path: string, init?: RequestInit, e = env) => fleet(new Request(`https://fleet.past.app${path}`, init), e as never, new URL(`https://fleet.past.app${path}`), (h) => forgotten.push(h))

test("the view needs a JWT Access signed for this audience; no Access configured refuses everyone", async () => {
  expect((await at("/api/fleet")).status).toBe(401)
  expect((await at("/", { headers: { cookie: `CF_Authorization=${await jwt(good)}` } })).status).toBe(200)
  expect((await at("/", { headers: { cookie: `CF_Authorization=${encodeURIComponent(await jwt(good))}` } })).status).toBe(200)
  expect((await at("/api/fleet", { headers: { "cf-access-jwt-assertion": await jwt(good) } })).status).toBe(200)
  expect((await at("/api/fleet", { headers: { "cf-access-jwt-assertion": await jwt({ ...good, aud: "other" }) } })).status).toBe(401)
  expect((await at("/api/fleet", { headers: { "cf-access-jwt-assertion": await jwt({ ...good, exp: good.exp - 120 }) } })).status).toBe(401)
  expect((await at("/api/fleet", { headers: { "cf-access-jwt-assertion": await jwt({ ...good, iss: "https://evil.cloudflareaccess.com" }) } })).status).toBe(401) // another team, a valid signature, our public aud
  expect((await at("/api/fleet", { headers: { "cf-access-jwt-assertion": await jwt(good, "k2") } })).status).toBe(401) // unknown key
  expect((await at("/api/fleet", { headers: { "cf-access-jwt-assertion": (await jwt(good)).slice(0, -4) + "AAAA" } })).status).toBe(401) // bad signature
  expect((await at("/api/fleet", { headers: { "cf-access-jwt-assertion": await jwt(good) } }, { ...env, ACCESS_AUD: "" })).status).toBe(401)
})

test("the view joins Hetzner boxes and sub-accounts with each account's usage; a sub-account whose name is not its home is flagged, not measured", async () => {
  const r = await at("/api/fleet", { headers: { "cf-access-jwt-assertion": await jwt(good) } })
  const f = await r.json() as { boxes: unknown[]; accounts: unknown[] }
  expect(f.boxes).toEqual([{ id: 7, name: "drive", location: "fsn1", server: "u7.box", status: "active", cap: 100, used: 90, snapshots: 1, limit: 100, plan: false, protected: true }])
  expect(f.accounts).toEqual([
    { handle: "ann", box: 7, username: "u7-sub1", account: true, usage: { bytes: 42, objects: 3, at: 1000 }, claim: null },
    { handle: "x", box: 7, username: "u7-sub2", account: false, usage: null, claim: null },
  ])
  const fresh = await (await at("/api/fleet?fresh", { headers: { "cf-access-jwt-assertion": await jwt(good) } })).json() as { accounts: { usage: { at: number } }[] }
  expect(fresh.accounts[0]!.usage.at).toBe(2000)
})

test("writes: same-origin behind Access; create = sub-account + placement with a claim, reset re-keys and re-places, remove unplaces then drops the sub-account", async () => {
  const auth = { "cf-access-jwt-assertion": await jwt(good), "content-type": "application/json" }
  const same = { ...auth, "sec-fetch-site": "same-origin" }
  expect((await at("/api/accounts", { method: "POST", headers: auth, body: JSON.stringify({ handle: "bob" }) })).status).toBe(403) // a cross-site form carrying the Access cookie
  expect((await at("/api/accounts", { method: "POST", headers: same, body: JSON.stringify({ handle: "www" }) })).status).toBe(400) // reserved
  expect((await at("/api/accounts", { method: "POST", headers: same, body: JSON.stringify({ handle: "ann" }) })).status).toBe(409) // taken
  expect(hz).toEqual([])

  const created = await (await at("/api/accounts", { method: "POST", headers: same, body: JSON.stringify({ handle: "bob" }) })).json() as { url: string; username: string }
  expect(created.username).toBe("u7-sub3")
  expect(created.url).toMatch(/^https:\/\/past\.app\/bob\/\?claim=[\w-]{32}$/)
  expect(hz.at(-1)).toMatch(/^POST \/storage_boxes\/7\/subaccounts \{"home_directory":"bob","name":"bob","password":"[\w-]{32}!","access_settings":\{"reachable_externally":true,"webdav_enabled":true,"samba_enabled":false,"ssh_enabled":false,"readonly":false\}\}$/)
  expect(dos.bob).toEqual(["place https://u7-sub3.box u7-sub3 33 claim"])

  const reset = await (await at("/api/accounts/ann/reset", { method: "POST", headers: same })).json() as { url: string; user: string; pass: string }
  expect([reset.url, reset.user, reset.pass.length]).toEqual(["https://u7-sub1.box", "u7-sub1", 33])
  expect(hz.at(-1)).toBe(`POST /storage_boxes/7/subaccounts/1/actions/reset_subaccount_password {"password":"${reset.pass}"}`)
  expect(dos.ann).toEqual([`place https://u7-sub1.box u7-sub1 33`])
  expect(forgotten).toEqual(["ann"])

  expect((await at("/api/accounts/ann/claim", { method: "POST", headers: same })).status).toBe(409) // a passkey owns it
  const again = await (await at("/api/accounts/bob/claim", { method: "POST", headers: same })).json() as { url: string }
  expect(again.url).toMatch(/^https:\/\/past\.app\/bob\/\?claim=[\w-]{32}$/)
  expect(dos.bob.at(-1)).toBe("reclaim 32")

  expect((await at("/api/accounts/x", { method: "DELETE", headers: same })).status).toBe(404) // name ≠ home: not an account
  expect((await at("/api/accounts/ann", { method: "DELETE", headers: same })).status).toBe(200)
  expect(dos.ann.at(-1)).toBe("unplace")
  expect(hz.at(-1)).toBe("DELETE /storage_boxes/7/subaccounts/1")
})
