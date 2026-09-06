// Hosted entry. Accounts live at `<APEX>/<handle>/…`: the worker strips the handle and
// serves pages, app files and `/o/` objects itself; only the API reaches that account's
// Durable Object (`x-handle`). It remembers the handle in a cookie so `<APEX>/` opens
// this device's drive. Every other host under the apex is an alias:
// `drive.<APEX>/<h>` → `/<h>`, `photos.<APEX>/<h>` → `/<h>/photos`.
// `POST /_admin/place` is the operator surface (tools/box.ts): one bearer, one mechanism.
import { cors, createObjects, PAGE, wellKnown, type Objects } from "../authz"
import { webdavStore } from "../webdav"
import { Authz, handleOf, same, type Env } from "./account"

export { Authz }

const COOKIE = /(?:^|;\s*)handle=([a-z0-9-]+)/
const SHARE_PAGE = /^\/s\/[0-9a-f]{32}$/
const REFRESH_MS = 10_000

// Data plane, one entry per handle per isolate, resolved by a single DO call: the
// account's placement and the key that verifies its caps. A cap failing the MAC means
// the account may have moved: resolve again — once per stale entry, and only once the
// entry is REFRESH_MS old — so a burst of forged caps cannot turn the worker into a DO
// request pump. `at` is the entry's creation time and its identity: a caller passing
// the plane it saw only triggers a new RPC if nobody replaced that entry yet.
type Plane = { objects: Objects; at: number }
const planes = new Map<string, { at: number; plane: Promise<Plane | null> }>()
function plane(env: Env, handle: string, stale?: Plane): Promise<Plane | null> {
  const cur = planes.get(handle)
  if (cur && cur.at !== stale?.at) return cur.plane
  const at = Date.now()
  const p: Promise<Plane | null> = env.AUTHZ.get(env.AUTHZ.idFromName(handle)).route(handle).then(
    (r) => {
      if (!r) { if (planes.get(handle)?.plane === p) planes.delete(handle); return null }
      const store = webdavStore({ url: r.placement.url, user: r.placement.user, pass: r.placement.pass, info: { kind: "fs" }, parallel: Infinity })
      return { objects: createObjects(store, Buffer.from(r.capKey, "base64url")), at }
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

// The one app page, with its <base> pointing at the account.
async function page(env: Env, origin: string, handle: string): Promise<Response> {
  const r = await env.ASSETS.fetch(new Request(new URL("/index.html", origin)))
  const t = new HTMLRewriter().on("base", { element(e) { e.setAttribute("href", `/${handle}/`) } }).transform(r)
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

// fleet.<apex>: the operator surface (tools/box.ts), one bearer. `PUT /api/accounts/<h>` puts an
// account on a Storage Box sub-account, `DELETE` removes it. This isolate forgets its plane; the
// others refresh on the first cap that fails the new key.
async function admin(req: Request, env: Env, url: URL): Promise<Response> {
  const token = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? ""
  if (!env.ADMIN_TOKEN || !same(token, env.ADMIN_TOKEN)) return Response.json({ error: "admin token required" }, { status: 401 })
  const handle = url.pathname.startsWith("/api/accounts/") ? handleOf(url.pathname.slice("/api/accounts".length)) : null
  if (!handle) return Response.json({ error: "no such route" }, { status: 404 })
  const authz = env.AUTHZ.get(env.AUTHZ.idFromName(handle))
  if (req.method === "PUT") {
    const body = await req.json() as { url?: string; user?: string; pass?: string; claim?: string }
    if (!body.url || !body.user || !body.pass) return Response.json({ error: "url, user, pass required" }, { status: 400 })
    await authz.place({ url: body.url, user: body.user, pass: body.pass }, { handle, claim: body.claim })
  } else if (req.method === "DELETE") await authz.unplace()
  else return Response.json({ error: "no such route" }, { status: 404 })
  planes.delete(handle)
  return Response.json({ ok: true })
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    if (url.hostname !== env.APEX) {
      const sub = url.hostname.endsWith(`.${env.APEX}`) ? url.hostname.slice(0, -env.APEX.length - 1) : ""
      // Another product (the Clipboard, Pages project `pastx`): this worker owns the hostname's DNS
      // as a custom domain and hands the request over; its own API routes on copy.* are more specific and win.
      if (sub === "copy") return fetch(new Request(`https://pastx.pages.dev${url.pathname}${url.search}`, req))
      if (sub === "fleet") return admin(req, env, url)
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
    // The marketing site lives at the root with its assets (`/site.css`, `/img/…`) mapped onto www/marketing.
    if (url.pathname === "/") return env.ASSETS.fetch(new Request(new URL("/marketing/index.html", url.origin)))
    if (/^\/(img|variants)\//.test(url.pathname) || /^\/[^/]+\.\w+$/.test(url.pathname)) {
      return env.ASSETS.fetch(new Request(new URL(`/marketing${url.pathname}`, url.origin)))
    }
    if (/^\/(marketing|board|design)\//.test(url.pathname)) {
      return env.ASSETS.fetch(new Request(new URL(url.pathname.endsWith("/") ? `${url.pathname}index.html` : url.pathname, url.origin)))
    }
    const handle = handleOf(url.pathname)
    if (!handle) return Response.json({ error: "no such drive" }, { status: 404 })
    const rest = url.pathname.slice(handle.length + 1) || "/"
    // App files (app.js, drive.js, app.css, seek.js, icon.svg, vendor/…) are the same for every account: straight from assets.
    if (!PAGE[rest] && !rest.startsWith("/o/") && /\.\w+$/.test(rest)) return env.ASSETS.fetch(new Request(new URL(rest, url.origin)))
    if (env.DEMO && handle === env.DEMO) {
      // Public demo: its recovery code rides the page URL, and nothing on it can be written.
      // A deck scene (`?scene=lock` on the marketing page) drives its own unlock state: no code appended.
      if (PAGE[rest] && env.DEMO_CODE && !url.searchParams.has("code") && !url.searchParams.has("scene")) return Response.redirect(`https://${env.APEX}/${handle}${rest === "/" ? "" : rest}?code=${env.DEMO_CODE}`, 302)
      if (!(await readOnly(req, rest))) return Response.json({ error: "the demo is read-only" }, { status: 403 })
    }
    const inner = new URL(rest + url.search, url.origin)
    if (rest.startsWith("/o/")) return objectFetch(env, req, handle, inner)
    // Pages never touch the DO, except the claim link, which sets its cookie there.
    if ((PAGE[rest] && !url.searchParams.has("claim")) || SHARE_PAGE.test(rest)) {
      if (!(await plane(env, handle))) return Response.json({ error: "no such drive" }, { status: 404 })
      const out = await page(env, url.origin, handle)
      if (handle !== env.DEMO) out.headers.append("set-cookie", `handle=${handle}; Domain=${env.APEX}; Path=/; Max-Age=31536000; Secure; SameSite=Lax`) // the demo never becomes a device's drive
      return out
    }
    const fwd = new Request(inner, req)
    fwd.headers.set("x-handle", handle)
    return env.AUTHZ.get(env.AUTHZ.idFromName(handle)).fetch(fwd)
  },
}
