import { expect, mock, test } from "bun:test"

mock.module("cloudflare:workers", () => ({ DurableObject: class { constructor(readonly ctx: unknown, readonly env: unknown) {} } }))
mock.module("./fleet.html", () => ({ default: "" }))
mock.module("./signup.html", () => ({ default: "" }))
mock.module("./members.js", () => ({ default: "" }))
mock.module("./wish.html", () => ({ default: "<x>{{site}}</x><t>{{text}}</t><e>{{email}}</e>{{error}}<ol>{{open}}</ol><ol>{{shipped}}</ol>" })) // a wrangler Text rule in prod
// Dynamic on purpose: the mocks above must be registered before the modules resolve their imports.
const worker = (await import("./worker")).default

// The App's key pair: the worker signs with the private half, the fake GitHub checks with the public one.
const pair = await crypto.subtle.generateKey({ name: "RSASSA-PKCS1-v1_5", modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: "SHA-256" }, true, ["sign", "verify"])
const pem = `-----BEGIN PRIVATE KEY-----\n${Buffer.from(await crypto.subtle.exportKey("pkcs8", pair.privateKey)).toString("base64").match(/.{1,64}/g)!.join("\n")}\n-----END PRIVATE KEY-----`

// GitHub: a repo with one shipped idea and one PR; whatever the worker opens joins the list.
type Issue = { number: number; title: string; body: string; state: string; labels: { name: string }[]; milestone: { title: string } | null; html_url: string; created_at: string; pull_request?: unknown }
const issues: Issue[] = [
  { number: 1, title: "Dark mode", body: "**Votes: 3**\n\nplease", state: "closed", labels: [{ name: "idea" }], milestone: null, html_url: "https://github.com/vbrajon/past.app/issues/1", created_at: "2026-01-01T00:00:00Z" },
  { number: 2, title: "Fix dark mode", body: "", state: "open", labels: [{ name: "idea" }], milestone: null, html_url: "https://github.com/vbrajon/past.app/pull/2", created_at: "2026-01-02T00:00:00Z", pull_request: {} },
  { number: 3, title: "Untracked", body: "", state: "open", labels: [], milestone: null, html_url: "https://github.com/vbrajon/past.app/issues/3", created_at: "2026-01-03T00:00:00Z" },
]
const calls: string[] = []
let tokens = 0
const realFetch = globalThis.fetch
globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
  const u = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url)
  const method = init?.method ?? "GET", headers = init?.headers as Record<string, string>
  if (u.hostname === "challenges.cloudflare.com") {
    const form = new URLSearchParams(String(init!.body))
    expect(form.get("secret")).toBe("ts_secret")
    return Response.json({ success: form.get("response") === "human" })
  }
  if (u.hostname !== "api.github.com") return realFetch(input, init)
  expect(headers["user-agent"]).toBe("past.app")
  if (u.pathname === "/app/installations/77/access_tokens") {
    const [h, p, s] = headers.authorization!.slice(7).split(".")
    const ok = await crypto.subtle.verify("RSASSA-PKCS1-v1_5", pair.publicKey, Buffer.from(s!, "base64url"), Buffer.from(`${h}.${p}`))
    const claims = JSON.parse(Buffer.from(p!, "base64url").toString()) as { iss: string; exp: number }
    expect([ok, claims.iss, claims.exp > Date.now() / 1000]).toEqual([true, "12345", true])
    tokens++
    return Response.json({ token: "ghs_x", expires_at: new Date(Date.now() + 3600_000).toISOString() })
  }
  expect(headers.authorization).toBe("Bearer ghs_x")
  const path = u.pathname.replace("/repos/vbrajon/past.app", "")
  if (method !== "GET") calls.push(`${method} ${path} ${String(init!.body)}`)
  if (path === "/issues" && method === "GET") return Response.json(issues.filter((i) => i.state === u.searchParams.get("state") && i.labels.some((l) => l.name === u.searchParams.get("labels"))))
  if (path === "/issues" && method === "POST") {
    const { title, body, labels } = JSON.parse(String(init!.body)) as { title: string; body: string; labels: string[] }
    const number = issues.length + 1
    issues.push({ number, title, body, state: "open", labels: labels.map((name) => ({ name })), milestone: null, html_url: `https://github.com/vbrajon/past.app/issues/${number}`, created_at: new Date(number * 1000).toISOString() })
    return Response.json(issues.at(-1))
  }
  const one = issues.find((i) => `/issues/${i.number}` === path)
  if (one && method === "GET") return Response.json(one)
  if (one && method === "PATCH") { Object.assign(one, JSON.parse(String(init!.body))); return Response.json(one) }
  return new Response("no route", { status: 404 })
}) as typeof fetch

// The Wish DO as a bag of votes.
const votes = new Set<string>()
const env = {
  ASSETS: { fetch: async () => new Response("") } as unknown as Fetcher,
  APEX: "past.app", GITHUB_REPO: "vbrajon/past.app", GITHUB_APP_ID: "12345", GITHUB_APP_KEY: pem, GITHUB_INSTALLATION: "77", TURNSTILE_SITE: "site_x", TURNSTILE_SECRET: "ts_secret",
  AUTHZ: { idFromName: (n: string) => n, get: () => ({ route: async () => null }) } as never,
  WISH: { idFromName: (n: string) => n, get: () => ({
    vote: async (issue: number, email: string) => { const added = !votes.has(`${issue}:${email}`); votes.add(`${issue}:${email}`); return { n: [...votes].filter((k) => k.startsWith(`${issue}:`)).length, added } },
    counts: async () => { const out: Record<number, number> = {}; for (const k of votes) { const i = Number(k.split(":")[0]); out[i] = (out[i] ?? 0) + 1 } return out },
  }) } as never,
}
const go = (path: string, init?: RequestInit) => worker.fetch(new Request(`https://past.app${path}`, { redirect: "manual", ...init }), env as never)
const post = (path: string, form: Record<string, string>, headers: Record<string, string> = {}) => go(path, { method: "POST", body: new URLSearchParams(form), headers: { "content-type": "application/x-www-form-urlencoded", ...headers } })
const human = { "cf-turnstile-response": "human" }

test("board: a line and an email open a labelled issue with its counter, the author votes first, the board paints it most-wanted first; PRs and unlabelled issues stay off", async () => {
  const empty = await (await go("/ideas?text=Share%20an%20album")).text()
  expect(empty).toBe(`<x>site_x</x><t>Share an album</t><e></e><ol><li class="none">Nothing yet. Yours would be first.</li></ol><ol><li id="i1"><form method="post" action="/ideas/1/vote"><input type="hidden" name="email"><input type="hidden" name="cf-turnstile-response"><button class="up" disabled>▲<b>0</b></button></form><div><a href="https://github.com/vbrajon/past.app/issues/1" rel="noopener">Dark mode</a><small>idea · shipped</small></div></li></ol>`)

  expect((await post("/ideas", { text: "Share an album", email: "ann@x.io" })).status).toBe(400) // not a human
  const refused = await post("/ideas", { text: "Share an album", email: "ann", ...human })
  expect([refused.status, (await refused.text()).includes(`<t>Share an album</t><e></e><p class="err">An email, so a vote counts once.</p>`)]).toEqual([400, true])
  expect(await (await post("/ideas", { text: "   ", email: "ann@x.io", ...human })).text()).toContain("Say what you'd like.")
  expect(calls).toEqual([])

  const ok = await post("/ideas", { text: "Share an album <with> my parents\nThey have no account.", email: " Ann@X.io ", kind: "bug", ...human })
  expect([ok.status, ok.headers.get("location"), ok.headers.get("set-cookie")]).toEqual([303, "https://past.app/ideas#i4", "wish=ann%40x.io; Path=/ideas; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax"])
  expect(calls).toEqual([`POST /issues {"title":"Share an album <with> my parents","body":"**Votes: 1**\\n\\nShare an album <with> my parents\\nThey have no account.\\n\\n---\\nFrom past.app/ideas","labels":["bug"]}`])
  const long = "w".repeat(60) + " " + "x".repeat(60)
  await post("/ideas", { text: long, email: "bob@x.io", ...human })
  expect(issues.at(-1)!.title).toBe("w".repeat(60) + "…")

  const board = await (await go("/ideas", { headers: { cookie: "wish=ann%40x.io" } })).text()
  expect(board).toContain(`<e>ann@x.io</e>`)
  expect(board.match(/<li id="i(\d+)">/g)).toEqual([`<li id="i5">`, `<li id="i4">`, `<li id="i1">`]) // one vote each: newest first, then shipped
  expect(board).toContain(`<button class="up">▲<b>1</b></button></form><div><a href="https://github.com/vbrajon/past.app/issues/4" rel="noopener">Share an album &lt;with&gt; my parents</a><small>bug</small>`)
  expect(tokens).toBe(1) // one installation token for every call so far
})

test("vote: once per email, GitHub's counter follows; the cookie is the email; a PR, a closed or an unlabelled issue is not on the board", async () => {
  calls.length = 0
  const v = await post("/ideas/4/vote", { email: "bob@x.io", ...human })
  expect([v.status, v.headers.get("location")]).toEqual([303, "https://past.app/ideas#i4"])
  expect(calls).toEqual([`PATCH /issues/4 {"body":"**Votes: 2**\\n\\nShare an album <with> my parents\\nThey have no account.\\n\\n---\\nFrom past.app/ideas"}`])
  await post("/ideas/4/vote", { email: "BOB@x.io", ...human })
  expect(calls.length).toBe(1) // the same email again: counted once, GitHub untouched
  const cookie = await post("/ideas/4/vote", human, { cookie: "wish=cat%40x.io" })
  expect([cookie.status, calls.length]).toEqual([303, 2])
  expect(issues[3]!.body.startsWith("**Votes: 3**\n\nShare")).toBe(true)
  const board = await (await go("/ideas")).text()
  expect(board.match(/<li id="i(\d+)">/g)!.slice(0, 2)).toEqual([`<li id="i4">`, `<li id="i5">`])

  for (const n of [1, 2, 3, 9]) { const r = await post(`/ideas/${n}/vote`, { email: "bob@x.io", ...human }); expect([n, r.status, (await r.text()).includes("Not on the board.")]).toEqual([n, 400, true]) }
  expect((await go("/ideas/4/vote")).status).toBe(404)
  expect((await post("/ideas/4/nope", { email: "bob@x.io", ...human })).status).toBe(404)
})

test("without its secrets the board says so instead of guessing", async () => {
  expect((await worker.fetch(new Request("https://past.app/ideas"), { ...env, GITHUB_APP_KEY: "" } as never)).status).toBe(503)
  expect((await worker.fetch(new Request("https://past.app/ideas", { method: "POST", body: "text=x" }), { ...env, TURNSTILE_SECRET: "" } as never)).status).toBe(503)
})
