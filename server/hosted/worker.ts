// Hosted entry: `<handle>.<APEX>` → that account's Durable Object; the apex serves
// the marketing site and whatever layers register (fleet.ts: /_admin). Drop the
// `export * from "./fleet"` line and the FLEET binding for a one-drive worker.
import hostJs from "./host.js"
import { Authz, handleOf, layers, type Env } from "./account"

export { Authz }
export * from "./fleet"

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    const url = new URL(req.url)
    if (url.hostname === `box.${env.APEX}`) return Response.redirect(`https://drive.${env.APEX}${url.pathname}${url.search}`, 308)
    for (const l of layers) {
      const r = await l.route?.(req, env, url)
      if (r) return r
    }
    if (url.hostname === env.APEX || url.hostname === `www.${env.APEX}`) {
      if (url.pathname === "/") return Response.redirect(`https://${env.APEX}/marketing/`, 302)
      if (/^\/(marketing|board)\//.test(url.pathname)) return env.ASSETS.fetch(new Request(new URL(url.pathname.endsWith("/") ? `${url.pathname}index.html` : url.pathname, `https://${env.APEX}`)))
      return Response.json({ error: "no such route" }, { status: 404 })
    }
    const handle = handleOf(url.hostname, env.APEX)
    if (!handle) return Response.json({ error: "no such drive" }, { status: 404 })
    if (url.pathname === "/host.js") return new Response(hostJs, { headers: { "content-type": "text/javascript; charset=utf-8", "cache-control": "no-cache" } })
    return env.AUTHZ.get(env.AUTHZ.idFromName(handle)).fetch(req)
  },
}
