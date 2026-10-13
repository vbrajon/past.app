import { expect, mock, test } from "bun:test"

mock.module("./fleet.html", () => ({ default: "" }))
mock.module("./signup.html", () => ({ default: "<title>{{title}}</title><h1>{{title}}</h1>{{body}}" })) // a text import in prod
mock.module("./members.js", () => ({ default: "// members" }))
mock.module("./wish.html", () => ({ default: "" }))
// Dynamic on purpose: the mocks above must be registered before the modules resolve their imports.
const { meter, reap, signup } = await import("./signup")
const worker = (await import("./worker")).default

// Stripe: one paid session on a yearly subscription, one incomplete; a metered yearly price. Hetzner: one box.
const sub = { id: "sub_1", status: "trialing", customer: "cus_1", ended_at: null as number | null, metadata: {} as Record<string, string>, items: { data: [{ price: { id: "price_year", recurring: { interval: "year", usage_type: "licensed" } } }] } }
const stripe: string[] = []
const canceled: (typeof sub)[] = []
const hz: string[] = []
let subs = [{ id: 1, name: "ann", username: "u7-sub1", server: "u7-sub1.box", home_directory: "ann" }]
let locked = 0 // the box's next writes answer 423: another action still runs on it
let down = false // Hetzner refuses every write
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
  const method = init?.method ?? "GET", path = u.pathname.slice(3)
  if (u.hostname === "api.stripe.com") {
    const form = init?.body ? Object.fromEntries(new URLSearchParams(String(init.body))) : null
    if (method !== "GET") stripe.push(`${method} ${path} ${JSON.stringify(form)}`)
    expect(init?.headers).toMatchObject({ authorization: `Basic ${btoa("sk_test_x:")}` })
    if (path === "/checkout/sessions/cs_paid") return Response.json({ id: "cs_paid", status: "complete", subscription: sub })
    if (path === "/checkout/sessions/cs_open") return Response.json({ id: "cs_open", status: "open", subscription: null })
    if (path === "/checkout/sessions/cs_gone") return new Response(`{"error":{"message":"No such checkout.session"}}`, { status: 404 })
    if (path === "/subscriptions/sub_1") { Object.assign(sub.metadata, { handle: form!["metadata[handle]"] }); return Response.json(sub) }
    if (path === "/prices") return Response.json({ data: u.searchParams.get("lookup_keys[]") === "storage-tb-year" ? [{ id: "price_tb_year", recurring: { interval: "year", usage_type: "metered" } }] : [] })
    if (path === "/subscription_items") return Response.json({ id: "si_1" })
    if (path === "/billing_portal/sessions") return Response.json({ url: `https://billing.stripe.com/p/session/x?back=${encodeURIComponent(form!.return_url!)}` })
    if (path === "/subscriptions" && u.searchParams.get("status") === "canceled") return Response.json({ data: canceled, has_more: false })
    if (path === "/subscriptions") return Response.json({ data: [sub, { id: "sub_other", status: "active", customer: "cus_2", metadata: {}, items: { data: [] } }, { ...sub, id: "sub_dead", status: "canceled" }], has_more: false })
    if (path === "/billing/meter_events") return Response.json({ identifier: form!.identifier })
    return new Response("no route", { status: 404 })
  }
  if (u.hostname !== "api.hetzner.com") return realFetch(input, init)
  if (method !== "GET") hz.push(`${method} ${path} ${init?.body ? JSON.stringify(JSON.parse(String(init.body))) : ""}`.trim())
  if (method !== "GET" && locked > 0) { locked--; return new Response(`{"error":{"code":"locked","message":"action is locked"}}`, { status: 423 }) }
  if (method !== "GET" && down) return new Response(`{"error":{"code":"unavailable"}}`, { status: 503 })
  if (path === "/storage_boxes") return Response.json({ storage_boxes: [{ id: 7, name: "drive", server: "u7.box", status: "active", location: { name: "fsn1" }, storage_box_type: { size: 100, subaccounts_limit: 100 }, stats: { size_data: 90, size_snapshots: 1 }, snapshot_plan: null, protection: { delete: true } }] })
  if (path === "/storage_boxes/7/subaccounts" && method === "GET") return Response.json({ subaccounts: subs })
  if (path === "/storage_boxes/7/subaccounts" && method === "POST") {
    const { name } = JSON.parse(String(init!.body)) as { name: string }
    const id = subs.length + 1
    subs.push({ id, name, username: `u7-sub${id}`, server: `u7-sub${id}.box`, home_directory: name })
    return Response.json({ subaccount: { id }, action: { id: 9, status: "running" } })
  }
  const one = path.match(/^\/storage_boxes\/7\/subaccounts\/(\d+)$/)
  if (one && method === "GET") return Response.json({ subaccount: subs.find((s) => s.id === Number(one[1])) })
  if (one && method === "DELETE") { subs = subs.filter((s) => s.id !== Number(one[1])); return Response.json({ action: { id: 9, status: "running" } }) }
  if (path.startsWith("/storage_boxes/actions/")) return Response.json({ action: { id: 9, status: "success" } })
  return new Response("no route", { status: 404 })
}) as typeof fetch

// Durable Objects as bags of state: what the worker tells them, and what they answer.
type Fake = { placed: boolean; claim: boolean; owner: boolean; plan: unknown; payer: string | null; members: string[]; invites: Record<string, { at: number; handle?: string }>; usage: number; ended: number | null }
const dos: Record<string, Fake> = {}
const takes: Record<string, object> = {}
const at = (h: string): Fake => (dos[h] ??= { placed: false, claim: false, owner: false, plan: null, payer: null, members: [], invites: {}, usage: 0, ended: null })
const env = {
  ASSETS: { fetch: async () => new Response(`<html><head><base href="/"></head><body><script type="module" src="app.js"></script></body></html>`, { headers: { "content-type": "text/html" } }) } as never,
  APEX: "past.app", DEMO: "demo", HETZNER_TOKEN: "rw", STRIPE_KEY: "sk_test_x", STRIPE_WEBHOOK_SECRET: "whsec_x",
  AUTHZ: { idFromName: (n: string) => n, get: (h: string) => ({
    place: async (_p: unknown, o: { claim?: string }) => { Object.assign(at(h), { placed: true, claim: !!o.claim }) },
    unplace: async () => { dos[h] = { ...at(h), placed: false, claim: false, plan: null, payer: null, members: [], invites: {}, ended: null } },
    end: async (t: number) => { at(h).ended = t },
    reclaim: async () => at(h).claim,
    claim: async () => (at(h).claim ? 1 : null),
    owner: async (auth: string) => at(h).owner && auth === "Bearer ok",
    household: async () => ({ plan: at(h).plan, payer: at(h).payer, members: at(h).members, invites: at(h).invites, ended: at(h).ended }),
    setPlan: async (p: unknown) => { at(h).plan = p },
    invite: async (t: string) => { if (at(h).members.length >= 9) return false; at(h).invites[t] = { at: Date.now() }; return true },
    adopt: async (p: string) => { at(h).payer = p },
    joined: async (t: string, m: string) => { at(h).invites[t] = { at: at(h).invites[t]?.at ?? Date.now(), handle: m }; at(h).members.push(m) },
    drop: async (m: string) => { at(h).members = at(h).members.filter((x) => x !== m); for (const [t, i] of Object.entries(at(h).invites)) if (i.handle === m) delete at(h).invites[t] },
    usage: async () => ({ bytes: at(h).usage, objects: 1, at: 1, parts: { big: 7 } }),
    route: async () => (at(h).placed ? { placement: { url: "https://x", user: "u", pass: "p" }, capKey: "AA" } : null),
    takeStatus: async () => takes[h] ?? null,
  }) } as never,
}
const go = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://past.app${path}`, { redirect: "manual", ...init }), env as never)
const post = (path: string, form: Record<string, string>, headers: Record<string, string> = {}) => go(path, { method: "POST", body: new URLSearchParams(form), headers: { "content-type": "application/x-www-form-urlencoded", ...headers } })
const owner = { authorization: "Bearer ok" }

test("welcome: the paid session is the ticket; the handle is checked where Hetzner knows; success is a redirect into the claim link; a reload finds the account again", async () => {
  expect((await go("/welcome")).status).toBe(400)
  expect((await go("/welcome?session_id=cs_open")).status).toBe(402)
  expect((await go("/welcome?session_id=cs_gone")).status).toBe(502)
  const form = await go("/welcome?session_id=cs_paid")
  const formHtml = await form.text()
  expect([form.status, formHtml.includes(`name="session_id" value="cs_paid"`), formHtml.includes("{{")]).toEqual([200, true, false])
  const bad = await post("/welcome", { session_id: "cs_paid", handle: "Bad Name" })
  expect([bad.status, (await bad.text()).includes(`value="bad name"`)]).toEqual([400, true]) // what was typed stays, to be fixed
  expect(await (await post("/welcome", { session_id: "cs_paid", handle: "" })).text()).toContain("Pick an address")
  const taken = await post("/welcome", { session_id: "cs_paid", handle: "ann" })
  expect([taken.status, (await taken.text()).includes("past.app/ann is taken")]).toEqual([409, true])
  expect(hz).toEqual([])
  down = true
  const failed = await post("/welcome", { session_id: "cs_paid", handle: "pam" })
  const failedHtml = await failed.text()
  expect([failed.status, failedHtml.includes(`value="pam"`), failedHtml.includes("could not be made just now")]).toEqual([502, true, true]) // the form again, not a JSON dead end
  down = false
  hz.length = 0

  const ok = await post("/welcome", { session_id: "cs_paid", handle: " Pam " })
  expect([ok.status, ok.headers.get("location")]).toEqual([303, expect.stringMatching(/^https:\/\/past\.app\/pam\/\?claim=[\w-]{32}$/)])
  expect(hz).toEqual([expect.stringMatching(/^POST \/storage_boxes\/7\/subaccounts \{"home_directory":"pam","name":"pam"/)])
  expect(dos.pam).toMatchObject({ placed: true, claim: true, plan: { sub: "sub_1", customer: "cus_1" } })
  expect(stripe).toEqual([`POST /subscriptions/sub_1 {"metadata[handle]":"pam"}`, `POST /subscription_items {"subscription":"sub_1","price":"price_tb_year"}`])

  // Back on the page: the subscription names the account; unclaimed → a fresh claim link, claimed → the door.
  const again = await go("/welcome?session_id=cs_paid")
  expect([again.status, again.headers.get("location")]).toEqual([303, expect.stringMatching(/^https:\/\/past\.app\/pam\/\?claim=/)])
  dos.pam!.claim = false
  const set = await go("/welcome?session_id=cs_paid")
  expect([set.status, (await set.text()).includes(`href="https://past.app/pam/"`)]).toEqual([200, true])
  expect(hz.length).toBe(1) // no second account
})

test("household: the owner invites, a link makes one member with its own drive and remembers who pays, remove drops both; members cannot invite", async () => {
  expect((await go("/pam/members")).status).toBe(401)
  dos.pam!.owner = true
  expect(await (await go("/pam/members", { headers: owner })).json()).toEqual({ plan: true, ended: null, members: [{ handle: "pam", usage: { bytes: 0, objects: 1, at: 1, parts: { big: 7 } }, claimed: true, invites: [], take: null }], invites: [] })
  const inv = await (await go("/pam/invite", { method: "POST", headers: owner })).json() as { url: string }
  expect(inv.url).toMatch(/^https:\/\/past\.app\/join\/pam\?invite=[\w-]{32}$/)
  expect((await (await go("/pam/members", { headers: owner })).json() as { invites: unknown[] }).invites).toEqual([{ url: inv.url, at: expect.any(Number) }])

  expect((await go("/join/pam?invite=nope")).status).toBe(401)
  expect((await go("/join/nobody?invite=" + inv.url.split("=")[1])).status).toBe(401)
  const form = await go(new URL(inv.url).pathname + new URL(inv.url).search)
  expect([form.status, (await form.text()).includes(`name="invite"`)]).toEqual([200, true])
  const token = inv.url.split("=")[1]!
  const kid = await post("/join/pam", { invite: token, handle: "kid" })
  expect([kid.status, kid.headers.get("location")]).toEqual([303, expect.stringMatching(/^https:\/\/past\.app\/kid\/\?claim=/)])
  expect([dos.kid!.payer, dos.pam!.members, dos.pam!.invites[token]!.handle]).toEqual(["pam", ["kid"], "kid"])
  // What pam gave kid with the invitation, on its way: the household sees how far, and which invitation it came with.
  takes.kid = { from: "pam", sid: "s".repeat(32), total: 10, queued: 10, moved: 4, missing: 1, batches: 1, at: 1, error: "box MOVE: 500" }
  expect(await (await go("/pam/members", { headers: owner })).json()).toEqual({ plan: true, ended: null, members: [{ handle: "pam", usage: { bytes: 0, objects: 1, at: 1, parts: { big: 7 } }, claimed: true, invites: [], take: null }, { handle: "kid", usage: { bytes: 0, objects: 1, at: 1 }, claimed: false, invites: [token], take: { sid: "s".repeat(32), total: 10, moved: 4, missing: 1, taken: null, error: "box MOVE: 500" } }], invites: [] }) // another drive's parts stay with it
  takes.kid = { ...takes.kid, from: "ann" } // someone else's give is not pam's to see
  expect((await (await go("/pam/members", { headers: owner })).json() as { members: { take: unknown }[] }).members[1]!.take).toBeNull()
  delete takes.kid
  expect((await post("/join/pam", { invite: token, handle: "other" })).headers.get("location")).toMatch(/^https:\/\/past\.app\/kid\/\?claim=/) // a taken link reopens its account
  const old = "o".repeat(32)
  dos.pam!.invites[old] = { at: Date.now() - 8 * 86400_000 }
  expect((await go(`/join/pam?invite=${old}`)).status).toBe(410)
  expect((await go("/join/pam?invite=short")).status).toBe(401)

  // The member's side: who pays and how full the household is, no inviting from there.
  dos.kid!.owner = true
  expect(await (await go("/kid/members", { headers: owner })).json()).toEqual({ payer: "pam", usage: { bytes: 0, objects: 1, at: 1, parts: { big: 7 } } })
  expect((await go("/kid/invite", { method: "POST", headers: owner })).status).toBe(403)
  expect((await go("/kid/billing", { method: "POST", headers: owner })).status).toBe(403)

  // Billing lives with the payer; a removed member's drive stops, its sub-account goes.
  expect(await (await go("/pam/billing", { method: "POST", headers: owner })).json()).toEqual({ url: "https://billing.stripe.com/p/session/x?back=https%3A%2F%2Fpast.app%2Fpam%2F" })
  expect((await go("/pam/members/nobody", { method: "DELETE", headers: owner })).status).toBe(404)
  locked = 1
  expect((await go("/pam/members/kid", { method: "DELETE", headers: owner })).status).toBe(200) // the box was busy: waited, then deleted
  expect([dos.kid!.placed, dos.pam!.members, Object.keys(dos.pam!.invites), hz.slice(-2)]).toEqual([false, [], [old], ["DELETE /storage_boxes/7/subaccounts/3", "DELETE /storage_boxes/7/subaccounts/3"]])
  // A remove that stopped half way (drive unplaced, sub-account gone, still listed): the next one finishes it.
  dos.pam!.members.push("gone")
  expect((await go("/pam/members/gone", { method: "DELETE", headers: owner })).status).toBe(200)
  expect(dos.pam!.members).toEqual([])
  for (let i = 0; i < 9; i++) dos.pam!.members.push(`m${i}`)
  expect((await go("/pam/invite", { method: "POST", headers: owner })).status).toBe(409)
  dos.pam!.members = []
})

// The demo's session is public (its code rides the page URL): the household is read-only there like everything else.
test("demo: household writes are refused, the household view still answers", async () => {
  at("demo").owner = true
  at("demo").placed = true
  const refused = [
    await go("/demo/invite", { method: "POST", headers: owner }),
    await go("/demo/members/kid", { method: "DELETE", headers: owner }),
    await go("/demo/billing", { method: "POST", headers: owner }),
  ]
  expect(await Promise.all(refused.map(async (r) => [r.status, await r.json()]))).toEqual(Array(3).fill([403, { error: "the demo is read-only" }]))
  expect(Object.keys(dos.demo!.invites)).toEqual([])
  expect((await go("/demo/members", { headers: owner })).status).toBe(200)
})

test("the app page carries the members module and remembers the drive in a cookie; a share page sets no cookie", async () => {
  const page = await go("/pam/")
  expect(await page.text()).toContain(`<script type="module" src="app.js"></script><script type="module" src="members.js"></script><script type="module" src="apps/reporter.js"></script>`)
  expect(page.headers.get("set-cookie")).toBe("handle=pam; Domain=past.app; Path=/; Max-Age=31536000; Secure; SameSite=Lax")
  const share = await go(`/pam/s/${"a".repeat(32)}`)
  expect([share.status, share.headers.get("set-cookie"), (await share.text()).includes(`src="app.js"`)]).toEqual([200, null, true])
  const js = await go("/pam/members.js")
  expect([js.headers.get("content-type"), await js.text()]).toEqual(["text/javascript; charset=utf-8", "// members"])
})

async function signedHook(body: string, secret = "whsec_x", t = Math.floor(Date.now() / 1000)) {
  const key = await crypto.subtle.importKey("raw", Buffer.from(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"])
  const mac = Buffer.from(await crypto.subtle.sign("HMAC", key, Buffer.from(`${t}.${body}`))).toString("hex")
  return go("/stripe", { method: "POST", body, headers: { "stripe-signature": `t=${t},v1=${mac}` } })
}

test("webhook: Stripe's signature or nothing; a deleted subscription turns the household read-only; reap drops it once the grace is over", async () => {
  const endedAt = Math.floor(Date.now() / 1000) - 3600
  const ended = JSON.stringify({ type: "customer.subscription.deleted", data: { object: { ...sub, status: "canceled", ended_at: endedAt, metadata: { handle: "pam" } } } })
  expect((await go("/stripe", { method: "POST", body: ended })).status).toBe(401)
  expect((await signedHook(ended, "whsec_wrong")).status).toBe(401)
  expect((await signedHook(ended, "whsec_x", Math.floor(Date.now() / 1000) - 600)).status).toBe(401) // replayed
  expect((await signedHook(JSON.stringify({ type: "invoice.paid", data: { object: { metadata: { handle: "pam" } } } }))).status).toBe(200)
  expect(dos.pam!.placed).toBe(true)

  const inv = await (await go("/pam/invite", { method: "POST", headers: owner })).json() as { url: string }
  await post("/join/pam", { invite: inv.url.split("=")[1]!, handle: "kid2" })
  expect(dos.pam!.members).toEqual(["kid2"])
  hz.length = 0
  expect((await signedHook(ended)).status).toBe(200)
  expect([dos.pam!.ended, dos.kid2!.ended, dos.pam!.placed, hz]).toEqual([endedAt * 1000, endedAt * 1000, true, []]) // read-only, nothing dropped yet
  expect((await (await go("/pam/members", { headers: owner })).json() as { ended: number }).ended).toBe(endedAt * 1000)

  canceled.push({ ...sub, status: "canceled", ended_at: endedAt, metadata: { handle: "pam" } })
  await reap(env as never)
  expect([dos.pam!.placed, hz]).toEqual([true, []]) // an hour in: too soon
  canceled[0]!.ended_at = endedAt - 14 * 86400
  await reap(env as never)
  expect([dos.kid2!.placed, dos.pam!.placed, hz.length, subs.map((s) => s.name)]).toEqual([false, false, 2, ["ann"]]) // members first, then the payer
  hz.length = 0
  await reap(env as never)
  expect(hz).toEqual([]) // gone already: no Hetzner call
})

test("meter: whole terabytes beyond the first, payer and members together, one event per live household", async () => {
  stripe.length = 0
  dos.pam = { ...at("pam"), usage: 1.2 * 2 ** 40, members: ["kid3"] }
  dos.kid3 = { ...at("kid3"), usage: 1.1 * 2 ** 40 }
  await meter(env as never)
  expect(stripe).toEqual([`POST /billing/meter_events {"event_name":"storage_tb_months","identifier":"cus_1-${new Date().toISOString().slice(0, 7)}","payload[stripe_customer_id]":"cus_1","payload[value]":"2"}`])
  stripe.length = 0
  dos.pam!.usage = 2 ** 39
  dos.kid3!.usage = 0
  await meter(env as never)
  expect(stripe).toEqual([]) // inside the terabyte: nothing to bill
})

test("signup without its secrets says so instead of guessing", async () => {
  expect((await signup(new Request("https://past.app/welcome?session_id=cs_paid"), { ...env, STRIPE_KEY: "" } as never, new URL("https://past.app/welcome?session_id=cs_paid"), () => {})).status).toBe(503)
  expect((await signup(new Request("https://past.app/welcome"), { ...env, HETZNER_TOKEN: "" } as never, new URL("https://past.app/welcome"), () => {})).status).toBe(503)
})
