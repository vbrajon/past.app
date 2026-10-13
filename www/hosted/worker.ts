// Hosted entry. Accounts live at `<APEX>/<handle>/…`: the worker strips the handle and
// serves pages, app files and `/o/` objects itself; only the API reaches that account's
// Durable Object (`x-handle`). It remembers the handle in a cookie so `<APEX>/` opens
// this device's drive. Every other host under the apex is an alias:
// `drive.<APEX>/<h>` → `/<h>`, `photos.<APEX>/<h>` → `/<h>/photos`.
// `fleet.<APEX>` is the operator surface (fleet.ts).
import { checkPath, cors, createObjects, isPage, wellKnown, type Objects } from "../server/authz"
import { webdavStore } from "../server/webdav"
import type { BlobStore } from "../server/store"
import { Authz, handleOf, type Env } from "./account"
import { fleet } from "./fleet"
import members from "./members.js" with { type: "text" }
import { report, Reports } from "./reports"
import { meter, reap, signup } from "./signup"
import { take } from "./take"
import { wish, Wish } from "./wish"

export { Authz, Reports, Wish }

const COOKIE = /(?:^|;\s*)handle=([a-z0-9-]+)/
const SHARE_PAGE = /^\/s\/[0-9a-f]{32}$/
const HOUSEHOLD = /^\/(members|invite|billing)(\/|$)/ // owner routes the worker answers (Stripe, Hetzner), not the DO
const REFRESH_MS = 10_000
const METER_CRON = "0 6 1 * *" // main.ts CRONS: this one meters, the daily one reaps
const VOUCH_MS = 60_000

// Data plane, one entry per handle per isolate, resolved by a single DO call: the
// account's placement and the key that verifies its caps. A cap failing the MAC means
// the account may have moved: resolve again — once per stale entry, and only once the
// entry is REFRESH_MS old — so a burst of forged caps cannot turn the worker into a DO
// request pump. `at` is the entry's creation time and its identity: a caller passing
// the plane it saw only triggers a new RPC if nobody replaced that entry yet.
type Plane = { objects: Objects; store: BlobStore; at: number }
const planes = new Map<string, { at: number; plane: Promise<Plane | null> }>()
function plane(env: Env, handle: string, stale?: Plane): Promise<Plane | null> {
  const cur = planes.get(handle)
  if (cur && cur.at !== stale?.at) return cur.plane
  const at = Date.now()
  const p: Promise<Plane | null> = env.AUTHZ.get(env.AUTHZ.idFromName(handle)).route(handle).then(
    (r) => {
      if (!r) { if (planes.get(handle)?.plane === p) planes.delete(handle); return null }
      const store = webdavStore({ url: r.placement.url, user: r.placement.user, pass: r.placement.pass, info: { kind: "fs" }, parallel: Infinity })
      return { objects: createObjects(store, Buffer.from(r.capKey, "base64url")), store, at }
    },
    (e) => { if (planes.get(handle)?.plane === p) planes.delete(handle); throw e },
  )
  planes.set(handle, { at, plane: p })
  return p
}

async function objectFetch(env: Env, req: Request, handle: string, inner: URL): Promise<Response> {
  if (req.method === "OPTIONS") return cors(new Response(null, { status: 204 }))
  let p = await plane(env, handle)
  if (!p) return Response.json({ error: "no such drive" }, { status: 404 })
  let res = await p.objects.fetch(req, inner)
  if (res.status === 403 && Date.now() - p.at > REFRESH_MS) {
    p = await plane(env, handle, p)
    if (!p) return Response.json({ error: "no such drive" }, { status: 404 })
    res = await p.objects.fetch(req, inner)
  }
  return cors(res)
}

// The API call that repeats without bound: `/sign`, one cap per object in a gallery. One Durable Object request
// each was the whole daily budget. The worker holds the placement and the cap key already (`plane`), so it answers
// signatures itself and asks the DO only to vouch for the bearer: once per token per isolate per VOUCH_MS. Listings
// stay the DO's: a drive's o/, t/ and j/ run to 30 000 files each, and parsing that PROPFIND passes a worker's CPU
// allowance (error 1102, measured on the journal at 32 000). Writes, `Share` tokens and bearers this isolate has
// not seen still go to the DO, so the read-only gate on an ended subscription, share scopes and revocation all
// keep their word within a minute.
const vouched = new Map<string, number>()
type SignItem = { method?: string; path?: string }
async function readOnlySigns(req: Request, url: URL): Promise<SignItem[] | null> {
  const items: SignItem[] | null = req.method === "GET"
    ? [{ method: url.searchParams.get("method") ?? "GET", path: url.searchParams.get("path") ?? "" }]
    : req.method === "POST"
      ? ((await req.json().catch(() => null) as { items?: SignItem[] } | null)?.items ?? null)
      : null
  if (!Array.isArray(items) || !items.length || items.length > 512) return null
  return items.every((it) => (it?.method ?? "GET") === "GET") ? items : null
}
async function readOnlyApi(env: Env, fwd: Request, inner: URL, handle: string, rest: string): Promise<Response> {
  const token = /^Bearer (.+)$/.exec(fwd.headers.get("authorization") ?? "")?.[1]
  const signs = rest === "/sign" ? await readOnlySigns(fwd.clone(), inner) : null
  const mine = token && signs
  const seat = `${handle}\n${token}`
  if (mine && (vouched.get(seat) ?? 0) > Date.now()) {
    const p = await plane(env, handle)
    if (p) {
      try {
        const urls = signs.map((it) => p.objects.mint("GET", checkPath(it.path ?? null).slice(1)))
        return Response.json(fwd.method === "GET" ? { url: urls[0] } : { urls })
      } catch { vouched.delete(seat) } // a bad path: let the DO word the answer
    }
  }
  const res = await env.AUTHZ.get(env.AUTHZ.idFromName(handle)).fetch(fwd)
  if (mine && res.ok) vouched.set(seat, Date.now() + VOUCH_MS)
  return res
}

// The one app page, with its <base> pointing at the account, plus the members module — the
// hosted layer's only addition to the app, registered through `register` in app.js.
async function page(env: Env, origin: string, handle: string): Promise<Response> {
  const r = await env.ASSETS.fetch(new Request(new URL("/index.html", origin)))
  const t = new HTMLRewriter()
    .on("base", { element(e) { e.setAttribute("href", `/${handle}/`) } })
    .on("script[src='app.js']", { element(e) { e.after(`<script type="module" src="members.js"></script><script type="module" src="apps/reporter.js"></script>`, { html: true }) } })
    .transform(r)
  return new Response(t.body, t)
}

// What a visitor may do on the demo: read, unlock with its code, sign GETs.
async function readOnly(req: Request, rest: string): Promise<boolean> {
  const url = new URL(req.url)
  if (req.method === "GET" || req.method === "HEAD" || req.method === "OPTIONS") return rest !== "/sign" || (url.searchParams.get("method") ?? "GET") === "GET"
  if (req.method !== "POST") return false
  if (rest === "/recover") return true
  if (rest !== "/sign") return false
  const body = await req.clone().json().catch(() => null) as { items?: { method?: string }[] } | null
  return !!body?.items && body.items.every((it) => (it?.method ?? "GET") === "GET")
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    if (url.hostname !== env.APEX) {
      const sub = url.hostname.endsWith(`.${env.APEX}`) ? url.hostname.slice(0, -env.APEX.length - 1) : ""
      // Another product (the Clipboard, Pages project `pastx`): this host points here and the request is handed over
      // under pages.dev's own name (pages.dev refuses another Host); its API routes on copy.* are Cloudflare Workers
      // in front of this origin, and win.
      if (sub === "copy") {
        const headers = new Headers(req.headers)
        headers.delete("host")
        return fetch(`https://pastx.pages.dev${url.pathname}${url.search}`, { method: req.method, headers, body: req.body, redirect: "manual" })
      }
      // A re-placed or re-keyed account: this isolate forgets its plane, the others refresh on the first cap that fails the new secret.
      if (sub === "fleet") return fleet(req, env, url, (handle) => planes.delete(handle))
      // drive.<apex>/ and photos.<apex>/ are this device's drive and gallery when the cookie names one,
      // else the public demo's; every other path is an alias of the apex.
      const mine = req.headers.get("cookie")?.match(COOKIE)?.[1]
      if (url.pathname === "/" && (sub === "drive" || sub === "photos")) {
        const who = mine && handleOf(`/${mine}`) ? mine : env.DEMO
        const page = sub === "photos" ? "/photos" : who === env.DEMO ? "/files" : ""
        if (who) return Response.redirect(`https://${env.APEX}/${who}${page}`, 302)
      }
      const h = handleOf(url.pathname)
      const path = sub === "photos" && h ? `/${h}/photos` : url.pathname
      return Response.redirect(`https://${env.APEX}${path}${url.search}`, 308)
    }
    const known = wellKnown(req.method, url.pathname)
    if (known) return known
    // The marketing site lives at the root with its assets (`/site.css`, `/img/…`) mapped onto design/marketing.
    if (url.pathname === "/") return env.ASSETS.fetch(new Request(new URL("/design/marketing/index.html", url.origin)))
    if (/^\/(img|variants)\//.test(url.pathname) || /^\/[^/]+\.\w+$/.test(url.pathname)) {
      return env.ASSETS.fetch(new Request(new URL(`/design/marketing${url.pathname}`, url.origin)))
    }
    // design/: the deck, the boards and the marketing variants, as they are on disk.
    if (url.pathname.startsWith("/design/")) {
      return env.ASSETS.fetch(new Request(new URL(url.pathname.endsWith("/") ? `${url.pathname}index.html` : url.pathname, url.origin)))
    }
    // Signup: a paid Checkout session or a payer's invitation becomes an account here.
    if (/^\/(welcome|join|stripe)(\/|$)/.test(url.pathname)) return signup(req, env, url, (handle) => planes.delete(handle))
    // Ideas and bugs, no account: the board over the repo's issues (wish.ts).
    if (/^\/ideas(\/|$)/.test(url.pathname)) return wish(req, env, url)
    const handle = handleOf(url.pathname)
    if (!handle) return Response.json({ error: "no such drive" }, { status: 404 })
    const rest = url.pathname.slice(handle.length + 1) || "/"
    // Crash reports, the demo's too: the reporter.js module posts here (reports.ts).
    if (rest === "/report" && req.method === "POST") return (await plane(env, handle)) ? report(req, env, handle) : Response.json({ error: "no such drive" }, { status: 404 })
    if (env.DEMO && handle === env.DEMO) {
      // Public demo: its recovery code rides the page URL, and nothing on it can be written, household routes included.
      // A deck scene (`?scene=lock` on the marketing page) drives its own unlock state: no code appended. The rest of the
      // query rides along (a memory's `?q=`).
      if (isPage(rest) && !HOUSEHOLD.test(rest) && env.DEMO_CODE && !url.searchParams.has("code") && !url.searchParams.has("scene")) {
        const to = new URL(`https://${env.APEX}/${handle}${rest === "/" ? "" : rest}${url.search}`)
        to.searchParams.set("code", env.DEMO_CODE)
        return Response.redirect(to.href, 302)
      }
      if (!(await readOnly(req, rest))) return Response.json({ error: "the demo is read-only" }, { status: 403 })
    }
    if (rest === "/members.js") return new Response(members, { headers: { "content-type": "text/javascript; charset=utf-8" } })
    if (HOUSEHOLD.test(rest)) return signup(req, env, url, (h) => planes.delete(h), handle, rest) // the worker's own names, before a page's
    if (rest === "/take" && (req.method === "POST" || req.method === "GET")) return take(req, env, handle) // a take: records, headers, its state (take.ts)
    // App files (app.js, drive.js, app.css, apps/*.js, icon.svg, vendor/…) are the same for every account: straight from assets.
    if (!isPage(rest) && !rest.startsWith("/o/") && /\.\w+$/.test(rest)) return env.ASSETS.fetch(new Request(new URL(rest, url.origin)))
    const inner = new URL(rest + url.search, url.origin)
    if (rest.startsWith("/o/")) return objectFetch(env, req, handle, inner)
    // Pages never touch the DO, except the claim link, which sets its cookie there.
    if ((isPage(rest) && !url.searchParams.has("claim")) || SHARE_PAGE.test(rest)) {
      if (!(await plane(env, handle))) return Response.json({ error: "no such drive" }, { status: 404 })
      const out = await page(env, url.origin, handle)
      // The demo never becomes a device's drive, and a share opened from another drive must not replace it.
      if (handle !== env.DEMO && !SHARE_PAGE.test(rest)) out.headers.append("set-cookie", `handle=${handle}; Domain=${env.APEX}; Path=/; Max-Age=31536000; Secure; SameSite=Lax`)
      return out
    }
    const fwd = new Request(inner, req)
    fwd.headers.set("x-handle", handle)
    if (rest === "/sign" || rest === "/ls") return readOnlyApi(env, fwd, inner, handle, rest)
    return env.AUTHZ.get(env.AUTHZ.idFromName(handle)).fetch(fwd)
  },
  // Daily: households whose subscription ended a fortnight ago go. First of the month: terabytes beyond the first, per household, to Stripe.
  async scheduled(cron: string, env: Env): Promise<void> {
    await (cron === METER_CRON ? meter(env) : reap(env))
  },
}
