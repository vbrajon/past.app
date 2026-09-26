// A `fetch(Request) → Response` handler on node:http (https with a cert): what `past serve` and `past mount` listen
// with, under Node and Bun alike. The request body streams in (`duplex: "half"`), the response body streams out;
// set-cookie keeps every value; HEAD and the bodiless statuses send none.
import { readFileSync } from "node:fs"
import { createServer as httpServer, type IncomingMessage, type ServerResponse } from "node:http"
import { createServer as httpsServer } from "node:https"
import { Readable } from "node:stream"

export type Server = { port: number; stop(): void }
type Options = { port: number; hostname: string; tls?: { cert: string; key: string }; idleTimeout?: number; fetch(req: Request): Promise<Response> | Response }

export function serve({ port, hostname, tls, idleTimeout, fetch }: Options): Promise<Server> {
  const handler = async (req: IncomingMessage, res: ServerResponse) => {
    let r: Response
    try {
      const method = req.method ?? "GET"
      const headers = new Headers()
      for (const [k, v] of Object.entries(req.headers)) { if (Array.isArray(v)) for (const x of v) headers.append(k, x); else if (v != null) headers.set(k, v) }
      const init: RequestInit & { duplex: "half" } = { method, headers, body: method === "GET" || method === "HEAD" ? null : Readable.toWeb(req), duplex: "half" }
      r = await fetch(new Request(`${tls ? "https" : "http"}://${req.headers.host ?? hostname}${req.url}`, init))
    } catch (e) {
      r = new Response(JSON.stringify({ error: e instanceof Error ? e.message : String(e) }), { status: 500, headers: { "content-type": "application/json" } })
    }
    const out: [string, string][] = [...r.headers].filter(([k]) => k !== "set-cookie")
    for (const c of r.headers.getSetCookie()) out.push(["set-cookie", c])
    res.writeHead(r.status, out)
    if (!r.body || req.method === "HEAD" || r.status === 204 || r.status === 304) { res.end(); return }
    Readable.fromWeb(r.body).pipe(res)
  }
  const s = tls ? httpsServer({ cert: readFileSync(tls.cert), key: readFileSync(tls.key) }, handler) : httpServer(handler)
  if (idleTimeout != null) s.keepAliveTimeout = idleTimeout * 1000
  const { promise, resolve, reject } = Promise.withResolvers<Server>()
  s.once("error", reject)
  s.listen(port, hostname, () => {
    const addr = s.address()
    resolve({ port: addr && typeof addr === "object" ? addr.port : port, stop: () => s.close() })
  })
  return promise
}
