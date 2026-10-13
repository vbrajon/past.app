// The hosted layer on its own machine: worker.ts's handlers behind Caddy (deploy/Caddyfile), its Durable Objects in
// one SQLite file (durable.ts, replicated by Litestream), www/ as the static assets. It listens on loopback only:
// Caddy terminates TLS and sets X-Forwarded-For and, on fleet.<apex>, X-Fleet-User. Secrets come from the
// environment (/etc/past/env, systemd); the rest of the configuration is here.
import { readFileSync } from "node:fs"
import { join, normalize, resolve } from "node:path"
import type { Env } from "./account"
import { namespace, open } from "./durable"
import worker, { Authz, Reports, Wish } from "./worker"

const VARS = {
  APEX: "past.app",
  DEMO: "demo",
  DEMO_CODE: "0123-4567-89ab-cdef-0123-4567-89ab-cdef", // public: the demo's recovery code rides its page URL
  GITHUB_REPO: "vbrajon/past.app", // the ideas board (wish.ts)
  TURNSTILE_SITE: "0x4AAAAAAEuHlZUG9wt08hIN",
}
const SECRETS = ["HETZNER_TOKEN", "BOX_MAIN", "STRIPE_KEY", "STRIPE_WEBHOOK_SECRET", "GITHUB_APP_ID", "GITHUB_APP_KEY", "GITHUB_INSTALLATION", "TURNSTILE_SECRET"]
// First of the month, 06:00 UTC: terabytes beyond the first per household → Stripe meter (signup.ts `meter`).
// Daily 07:00 UTC: households whose subscription ended 14 days ago are dropped (signup.ts `reap`).
const CRONS = ["0 6 1 * *", "0 7 * * *"]
const WWW = resolve(import.meta.dir, "..")

// www/ minus what .assetsignore names: `dir/` prefixes, `*.ext` and bare names anywhere. A path is served as is —
// no index, no extension added — and never above www/.
const ignored = readFileSync(join(WWW, ".assetsignore"), "utf8").split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("#"))
async function asset(req: Request): Promise<Response> {
  const path = normalize(decodeURIComponent(new URL(req.url).pathname)).replace(/^\/+/, "")
  const name = path.split("/").at(-1) ?? ""
  const hidden = path.startsWith("..") || path.split("/").some((s) => s.startsWith(".")) || ignored.some((p) => (p.endsWith("/") ? path.startsWith(p) : p.startsWith("*") ? name.endsWith(p.slice(1)) : name === p))
  const file = Bun.file(join(WWW, path))
  if (hidden || !path || !(await file.exists())) return new Response("Not Found", { status: 404 })
  return new Response(req.method === "HEAD" ? null : file, { headers: { "content-type": file.type, "cache-control": "public, max-age=0, must-revalidate" } })
}

const db = open(process.env.PAST_DB ?? join(WWW, "../data/past.db"))
const env = { ...VARS, ...Object.fromEntries(SECRETS.flatMap((k) => (process.env[k] ? [[k, process.env[k]]] : []))), ASSETS: { fetch: asset } } as Env & Record<string, unknown>
const namespaces = { AUTHZ: namespace(db, "Authz", (s) => new Authz(s, env)), WISH: namespace(db, "Wish", (s) => new Wish(s, env)), REPORTS: namespace(db, "Reports", (s) => new Reports(s, env)) }
Object.assign(env, namespaces)
for (const ns of Object.values(namespaces)) ns.restore()

// Five fields, UTC, numbers or `*` — what CRONS uses, nothing more.
const due = (cron: string, d: Date) => cron.split(" ").every((f, i) => f === "*" || Number(f) === [d.getUTCMinutes(), d.getUTCHours(), d.getUTCDate(), d.getUTCMonth() + 1, d.getUTCDay()][i])
function tick(): void {
  const now = new Date()
  for (const cron of CRONS) if (due(cron, now)) worker.scheduled(cron, env).catch((e) => console.error(`cron ${cron}: ${e instanceof Error ? e.message : e}`))
  setTimeout(tick, 60_000 - (Date.now() % 60_000) + 50)
}
setTimeout(tick, 60_000 - (Date.now() % 60_000) + 50)

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: Number(process.env.PORT ?? 8787),
  idleTimeout: 0, // a take or an upload part outlasts Bun's 10 s default
  maxRequestBodySize: 1 << 30,
  // The URL the worker reasons about is the public one: Caddy's Host, always https.
  fetch(req) {
    const u = new URL(req.url)
    return worker.fetch(new Request(`https://${req.headers.get("host") ?? u.host}${u.pathname}${u.search}`, req), env)
  },
})
console.log(`past: ${server.url} · ${process.env.PAST_DB ?? "data/past.db"} · secrets ${SECRETS.filter((k) => env[k]).length}/${SECRETS.length}`)
