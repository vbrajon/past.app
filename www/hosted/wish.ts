// Ideas and bugs without an account. `/ideas` is a board the worker paints from the repo's
// issues; a visitor leaves one line and an email, the worker opens the issue as a GitHub App
// installed on that one repo, and triage happens on GitHub (labels, milestones, PRs, close).
// Votes are the worker's: one per (issue, email) in the Wish DO, mirrored as the first line of
// the issue body so the maintainer sees them. Emails never reach GitHub, and none is sent.
// Turnstile fronts every write; its hostname check is the CSRF guard.
import { DurableObject } from "cloudflare:workers"
import { type Env } from "./account"
import { err, fail, statusOf } from "./fleet"
import html from "./wish.html"

export type WishEnv = Env & {
  WISH: DurableObjectNamespace<Wish>
  GITHUB_REPO?: string // owner/name
  GITHUB_APP_ID?: string
  GITHUB_APP_KEY?: string // the App's private key, PKCS#8 PEM
  GITHUB_INSTALLATION?: string // installation id on that repo
  TURNSTILE_SITE?: string
  TURNSTILE_SECRET?: string
}
type Issue = { number: number; title: string; body: string | null; state: string; labels: { name: string }[]; milestone: { title: string } | null; html_url: string; created_at: string; pull_request?: unknown }
type Kind = "idea" | "bug"
const KINDS: Kind[] = ["idea", "bug"]
const TITLE_MAX = 100
const TEXT_MAX = 2000
const BOARD_MS = 60_000
const COUNTER = /^\*\*Votes: \d+\*\*\n\n/
const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
const COOKIE = /(?:^|;\s*)wish=([^;]+)/

export class Wish extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS votes (issue INTEGER NOT NULL, email TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY (issue, email))")
  }
  // One vote per email per issue; `added` says whether this one counted.
  vote(issue: number, email: string): { n: number; added: boolean } {
    const added = this.ctx.storage.sql.exec("INSERT OR IGNORE INTO votes VALUES (?, ?, ?)", issue, email, Date.now()).rowsWritten > 0
    return { n: Number(this.ctx.storage.sql.exec("SELECT count(*) AS n FROM votes WHERE issue = ?", issue).one().n), added }
  }
  counts(): Record<number, number> {
    return Object.fromEntries([...this.ctx.storage.sql.exec<{ issue: number; n: number }>("SELECT issue, count(*) AS n FROM votes GROUP BY issue")].map((r) => [r.issue, r.n]))
  }
}

// The App signs a JWT with its key, GitHub answers an installation token good for an hour.
const b64 = (s: string | ArrayBuffer) => Buffer.from(s as never).toString("base64url")
// Cached per isolate as a promise, so a burst of calls mints one token, not one each.
let installation: Promise<{ token: string; exp: number }> | null = null
async function appToken(env: WishEnv): Promise<string> {
  const cur = installation && await installation.catch(() => null)
  if (cur && cur.exp - Date.now() > 60_000) return cur.token
  const p = (async () => {
    const pem = env.GITHUB_APP_KEY!.replace(/-----[^-]+-----|\s/g, "")
    const key = await crypto.subtle.importKey("pkcs8", Buffer.from(pem, "base64"), { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"])
    const now = Math.floor(Date.now() / 1000)
    const unsigned = `${b64(JSON.stringify({ alg: "RS256", typ: "JWT" }))}.${b64(JSON.stringify({ iat: now - 60, exp: now + 540, iss: env.GITHUB_APP_ID }))}`
    const jwt = `${unsigned}.${b64(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key, Buffer.from(unsigned)))}`
    const r = await fetch(`https://api.github.com/app/installations/${env.GITHUB_INSTALLATION}/access_tokens`, { method: "POST", headers: { authorization: `Bearer ${jwt}`, accept: "application/vnd.github+json", "user-agent": env.APEX } })
    if (!r.ok) throw err(502, `github app: ${r.status} ${await r.text()}`)
    const { token, expires_at } = await r.json() as { token: string; expires_at: string }
    return { token, exp: Date.parse(expires_at) }
  })()
  installation = p
  p.catch(() => { if (installation === p) installation = null })
  return (await p).token
}
async function github<T>(env: WishEnv, method: string, path: string, body?: unknown): Promise<T> {
  const r = await fetch(`https://api.github.com/repos/${env.GITHUB_REPO}${path}`, {
    method,
    headers: { authorization: `Bearer ${await appToken(env)}`, accept: "application/vnd.github+json", "user-agent": env.APEX, ...(body ? { "content-type": "application/json" } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!r.ok) throw err(502, `github ${method} ${path}: ${r.status} ${await r.text()}`)
  return r.json() as Promise<T>
}
// The board's issues: every open idea and bug, the ten most recently closed. Cached a minute per isolate;
// a new issue drops the cache so its author sees it. The list endpoint also lists PRs: skipped.
let board: { at: number; issues: Promise<Issue[]> } | null = null
function issues(env: WishEnv): Promise<Issue[]> {
  if (board && Date.now() - board.at < BOARD_MS) return board.issues
  const lists = KINDS.flatMap((k) => [`/issues?state=open&labels=${k}&per_page=100`, `/issues?state=closed&labels=${k}&sort=updated&per_page=10`])
  const p = Promise.all(lists.map((q) => github<Issue[]>(env, "GET", q))).then((all) => all.flat().filter((i) => !i.pull_request))
  board = { at: Date.now(), issues: p }
  p.catch(() => { if (board?.issues === p) board = null })
  return p
}

// Turnstile: the token is minted for our hostname only, so a foreign form cannot post here.
async function human(env: WishEnv, req: Request, token: string): Promise<boolean> {
  const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", { method: "POST", body: new URLSearchParams({ secret: env.TURNSTILE_SECRET!, response: token, remoteip: req.headers.get("cf-connecting-ip") ?? "" }) })
  return r.ok && (await r.json() as { success: boolean }).success === true
}
const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!)
const kindOf = (i: Issue): Kind => i.labels.some((l) => l.name === "bug") ? "bug" : "idea"
function row(i: Issue, n: number, open: boolean): string {
  const status = open ? (i.milestone ? `planned · ${esc(i.milestone.title)}` : "") : "shipped"
  return `<li id="i${i.number}"><form method="post" action="/ideas/${i.number}/vote"><input type="hidden" name="email"><input type="hidden" name="cf-turnstile-response"><button class="up"${open ? "" : " disabled"}>▲<b>${n}</b></button></form>` +
    `<div><a href="${esc(i.html_url)}" rel="noopener">${esc(i.title)}</a><small>${i.labels.some((l) => l.name === "bug") ? "bug" : "idea"}${status && ` · ${status}`}</small></div></li>`
}
// The email a previous post or vote left in the cookie; a mangled one is none.
function remembered(req: Request): string {
  try { return decodeURIComponent(req.headers.get("cookie")?.match(COOKIE)?.[1] ?? "") } catch { return "" }
}
async function paint(env: WishEnv, req: Request, text: string, error = ""): Promise<Response> {
  const [all, votes] = await Promise.all([issues(env), env.WISH.get(env.WISH.idFromName("wish")).counts()])
  const n = (i: Issue) => votes[i.number] ?? 0
  const open = all.filter((i) => i.state === "open").sort((a, b) => n(b) - n(a) || b.created_at.localeCompare(a.created_at))
  const shipped = all.filter((i) => i.state === "closed").slice(0, 10)
  const out = html
    .replace("{{site}}", esc(env.TURNSTILE_SITE ?? ""))
    .replace("{{text}}", esc(text.slice(0, TEXT_MAX)))
    .replace("{{email}}", esc(remembered(req)))
    .replace("{{error}}", error ? `<p class="err">${esc(error)}</p>` : "")
    .replace("{{open}}", open.map((i) => row(i, n(i), true)).join("") || "<li class=\"none\">Nothing yet. Yours would be first.</li>")
    .replace("{{shipped}}", shipped.map((i) => row(i, n(i), false)).join("") || "<li class=\"none\">Nothing shipped from here yet.</li>")
  return new Response(out, { status: error ? 400 : 200, headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
}

// `POST /ideas`: one line becomes an issue, its author its first vote.
async function open(env: WishEnv, form: URLSearchParams, email: string): Promise<number> {
  const text = (form.get("text") ?? "").trim().slice(0, TEXT_MAX)
  if (!text) throw err(400, "Say what you'd like.")
  const kind = KINDS.find((k) => k === form.get("kind")) ?? "idea"
  const first = text.split("\n", 1)[0]!.trim()
  const title = first.length > TITLE_MAX ? `${first.slice(0, TITLE_MAX - 1).replace(/\s+\S*$/, "")}…` : first
  const issue = await github<Issue>(env, "POST", "/issues", { title, body: `**Votes: 1**\n\n${text}\n\n---\nFrom past.app/ideas`, labels: [kind] })
  board = null
  await env.WISH.get(env.WISH.idFromName("wish")).vote(issue.number, email)
  return issue.number
}
// `POST /ideas/<n>/vote`: counted once per email; GitHub's copy of the number follows.
async function vote(env: WishEnv, number: number, email: string): Promise<number> {
  const issue = await github<Issue>(env, "GET", `/issues/${number}`).catch((e: unknown) => { throw /: 404 /.test((e as Error).message) ? err(404, "Not on the board.") : e })
  if (issue.pull_request || issue.state !== "open" || !issue.labels.some((l) => KINDS.includes(l.name as Kind))) throw err(404, "Not on the board.")
  const { n, added } = await env.WISH.get(env.WISH.idFromName("wish")).vote(number, email)
  if (added) await github(env, "PATCH", `/issues/${number}`, { body: `**Votes: ${n}**\n\n${(issue.body ?? "").replace(COUNTER, "")}` })
  return number
}

// `/ideas` the board, `POST /ideas` a new one, `POST /ideas/<n>/vote` a vote.
export async function wish(req: Request, env: Env, url: URL): Promise<Response> {
  const we = env as WishEnv // vars and secrets declared in wrangler.jsonc next to this file
  if (!we.GITHUB_REPO || !we.GITHUB_APP_ID || !we.GITHUB_APP_KEY || !we.GITHUB_INSTALLATION) return Response.json({ error: "GITHUB_APP not set" }, { status: 503 })
  const [, , n, action] = url.pathname.split("/")
  const form = req.method === "POST" ? new URLSearchParams(await req.text()) : null
  if ((!form && n) || (form && n && !(action === "vote" && /^\d+$/.test(n)))) return Response.json({ error: "no such route" }, { status: 404 })
  const text = form?.get("text") ?? url.searchParams.get("text") ?? ""
  try {
    if (!form) return await paint(we, req, text)
    if (!we.TURNSTILE_SECRET) throw err(503, "TURNSTILE_SECRET not set")
    if (!(await human(we, req, form.get("cf-turnstile-response") ?? ""))) throw err(403, "Turnstile refused this request. Reload and try again.")
    const email = (form.get("email") || remembered(req)).trim().toLowerCase()
    if (!EMAIL.test(email) || email.length > 254) throw err(400, "An email, so a vote counts once.")
    const at = n ? await vote(we, Number(n), email) : await open(we, form, email)
    // Back to the board at the issue, the email kept for the next vote.
    return new Response(null, { status: 303, headers: { location: `https://${we.APEX}/ideas#i${at}`, "set-cookie": `wish=${encodeURIComponent(email)}; Path=/ideas; Max-Age=31536000; Secure; HttpOnly; SameSite=Lax` } })
  } catch (e) {
    // A refused post paints the board again with the reason and the text kept; anything else is an API error.
    return form && [400, 403, 404].includes(statusOf(e)) ? paint(we, req, text, (e as Error).message) : fail(e)
  }
}
