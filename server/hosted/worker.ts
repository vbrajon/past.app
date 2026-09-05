// Hosted entry. Accounts live at `<APEX>/<handle>/…`: the worker strips the handle,
// forwards to that account's Durable Object with `x-handle`, and remembers the handle
// in a cookie so `<APEX>/` opens this device's drive. Every other host under the apex
// is an alias: `drive.<APEX>/<h>` → `/<h>`, `photos.<APEX>/<h>` → `/<h>/photos`.
// Drop `export * from "./fleet"` and the FLEET binding for a one-drive worker.
import hostJs from "./host.js"
import { PAGE, wellKnown } from "../authz"
import { Authz, handleOf, layers, type Env } from "./account"

export { Authz }
export * from "./fleet"

const COOKIE = /(?:^|;\s*)handle=([a-z0-9-]+)/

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
      // Another product (the Clipboard, Pages project `pastx`): this worker owns the hostname's DNS
      // as a custom domain and hands the request over; its own API routes on copy.* are more specific and win.
      if (sub === "copy") return fetch(new Request(`https://pastx.pages.dev${url.pathname}${url.search}`, req))
      // drive.<apex>/ is this device's drive when the cookie names one, else the public demo (photos.<apex>/: its gallery);
      // every other path is an alias of the apex.
      const mine = req.headers.get("cookie")?.match(COOKIE)?.[1]
      if (url.pathname === "/" && (sub === "drive" || sub === "photos")) {
        if (sub === "drive" && mine && handleOf(`/${mine}`)) return Response.redirect(`https://${env.APEX}/${mine}`, 302)
        if (env.DEMO) return Response.redirect(`https://${env.APEX}/${env.DEMO}/${sub === "photos" ? "photos" : "files"}`, 302)
      }
      const h = handleOf(url.pathname)
      const path = sub === "photos" && h ? `/${h}/photos` : url.pathname
      return Response.redirect(`https://${env.APEX}${path}${url.search}`, 308)
    }
    for (const l of layers) {
      const r = await l.route?.(req, env, url)
      if (r) return r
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
    if (rest === "/host.js") return new Response(hostJs, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } })
    // App files (app.js, drive.js, app.css, seek.js, icon.svg, vendor/…) are the same for every account:
    // straight from assets. Only pages (they get their <base>) and the API reach the Durable Object.
    if (!PAGE[rest] && !rest.startsWith("/o/") && /\.\w+$/.test(rest)) return env.ASSETS.fetch(new Request(new URL(rest, url.origin)))
    if (env.DEMO && handle === env.DEMO) {
      // Public demo: its recovery code rides the page URL, and nothing on it can be written.
      if (PAGE[rest] && env.DEMO_CODE && !url.searchParams.has("code")) return Response.redirect(`https://${env.APEX}/${handle}${rest === "/" ? "" : rest}?code=${env.DEMO_CODE}`, 302)
      if (!(await readOnly(req, rest))) return Response.json({ error: "the demo is read-only" }, { status: 403 })
    }
    const inner = new Request(new URL(rest + url.search, url.origin), req)
    inner.headers.set("x-handle", handle)
    const res = await env.AUTHZ.get(env.AUTHZ.idFromName(handle)).fetch(inner)
    if (handle === env.DEMO) return res // the demo never becomes a device's drive
    if (!PAGE[rest] || !res.ok) return res
    const out = new Response(res.body, res)
    out.headers.append("set-cookie", `handle=${handle}; Domain=${env.APEX}; Path=/; Max-Age=31536000; Secure; SameSite=Lax`)
    return out
  },
}
