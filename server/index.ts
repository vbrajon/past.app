// Authorizer — Bun process. Prod: server/hosted/ (Durable Object + worker data plane).
import { createAuthz, PAGE } from "./authz"
import { openStore } from "./store"

const PORT = Number(process.env.PORT ?? 8090)
const ORIGINS = (process.env.ORIGINS ?? process.env.ORIGIN ?? `http://localhost:${PORT},https://localhost,https://drive.localhost`).split(",").map((s) => s.trim())
const store = openStore()
const WWW = new URL("../www/", import.meta.url).pathname
const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
  json: "application/json",
  webp: "image/webp",
}

async function serveWww(pathname: string) {
  if (pathname.endsWith("/")) pathname += "index.html" // /design/, /marketing/
  const rel = PAGE[pathname] ? "index.html" : decodeURIComponent(pathname.slice(1))
  if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\0")) return null
  const file = Bun.file(`${WWW}${rel}`)
  if (!(await file.exists())) return null
  const ext = rel.split(".").pop() ?? ""
  return new Response(file, { headers: { "content-type": MIME[ext] ?? "application/octet-stream", "cache-control": "no-cache" } })
}

const { fetch } = await createAuthz({ store, origins: ORIGINS, serveWww })
console.log(`authz listening on :${PORT} (rp=${[...new Set(ORIGINS.map((o) => new URL(o).hostname))].join("|")}, store=${store.kind} ${store.label})`)
Bun.serve({
  port: PORT,
  hostname: "0.0.0.0",
  ...(process.env.TLS_CERT ? { tls: { cert: Bun.file(process.env.TLS_CERT), key: Bun.file(process.env.TLS_KEY!) } } : {}),
  fetch,
})
