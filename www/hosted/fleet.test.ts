import { expect, mock, test } from "bun:test"

mock.module("./fleet.html", () => ({ default: "<title>Fleet</title>" })) // a text import in prod
mock.module("./signup.html", () => ({ default: "" }))
mock.module("./members.js", () => ({ default: "" }))
mock.module("./wish.html", () => ({ default: "" }))
// Dynamic on purpose: the mock above must be registered before fleet.ts resolves its imports.
const { fleet } = await import("./fleet")

// Caddy's basic auth names the operator in this header on fleet.<apex>, and strips it on every other host.
const operator = { "x-fleet-user": "op" }
// Hetzner: one box, two sub-accounts; writes are recorded and answer a settled action.
const subs = [{ id: 1, name: "ann", username: "u7-sub1", server: "u7-sub1.box", home_directory: "ann" }, { id: 2, name: "x", username: "u7-sub2", server: "u7-sub2.box", home_directory: "t/x" }]
const hz: string[] = []
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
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
  ASSETS: {} as never, APEX: "past.app", HETZNER_TOKEN: "rw",
  AUTHZ: { idFromName: (n: string) => n, get: (h: string) => ({
    usage: async (fresh: boolean) => (fresh ? { ...usage[h as "ann"], at: 2000 } : usage[h as "ann"]) ?? null,
    place: async (p: { url: string; user: string; pass: string }, o: { claim?: string }) => { (dos[h] ??= []).push(`place ${p.url} ${p.user} ${p.pass.length}${o.claim ? " claim" : ""}`) },
    unplace: async () => { (dos[h] ??= []).push("unplace") },
    claim: async () => (h === "ann" ? null : 1234),
    reclaim: async (token: string) => { (dos[h] ??= []).push(`reclaim ${token.length}`); return h !== "ann" },
    takeStatus: async () => null,
  }) } as never,
}
const forgotten: string[] = []
const at = (path: string, init?: RequestInit, e = env) => fleet(new Request(`https://fleet.past.app${path}`, init), e as never, new URL(`https://fleet.past.app${path}`), (h) => forgotten.push(h))

test("the view needs the operator Caddy let in", async () => {
  expect((await at("/api/fleet")).status).toBe(401)
  expect((await at("/", { headers: operator })).status).toBe(200)
  expect((await at("/api/fleet", { headers: operator })).status).toBe(200)
})

test("the view joins Hetzner boxes and sub-accounts with each account's usage; a sub-account whose name is not its home is flagged, not measured", async () => {
  const r = await at("/api/fleet", { headers: operator })
  const f = await r.json() as { boxes: unknown[]; accounts: unknown[] }
  expect(f.boxes).toEqual([{ id: 7, name: "drive", location: "fsn1", server: "u7.box", status: "active", cap: 100, used: 90, snapshots: 1, limit: 100, plan: false, protected: true }])
  expect(f.accounts).toEqual([
    { handle: "ann", box: 7, username: "u7-sub1", account: true, usage: { bytes: 42, objects: 3, at: 1000 }, claim: null, take: null },
    { handle: "x", box: 7, username: "u7-sub2", account: false, usage: null, claim: null, take: null },
  ])
  const fresh = await (await at("/api/fleet?fresh", { headers: operator })).json() as { accounts: { usage: { at: number } }[] }
  expect(fresh.accounts[0]!.usage.at).toBe(2000)
})

test("writes: same-origin behind the operator's door; create = sub-account + placement with a claim, reset re-keys and re-places, remove unplaces then drops the sub-account", async () => {
  const auth = { ...operator, "content-type": "application/json" }
  const same = { ...auth, "sec-fetch-site": "same-origin" }
  expect((await at("/api/accounts", { method: "POST", headers: auth, body: JSON.stringify({ handle: "bob" }) })).status).toBe(403) // a cross-site form riding the browser's basic-auth credentials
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
