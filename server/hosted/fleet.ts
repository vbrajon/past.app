// fleet.<apex>: the operator surface. Two doors. A person, in a browser, comes through
// Cloudflare Access: the edge signs a JWT we verify (team certs, our AUD), and sees the
// read-only view — boxes and sub-accounts from the Hetzner API with a read-only token,
// bytes from each account's own DO. The CLI (tools/box.ts) comes with one bearer and may
// PUT or DELETE a placement, the only writes. No main-account credential lives here.
import { handleOf, same, type Env } from "./account"
import html from "./fleet.html"

type FleetEnv = Env & { HETZNER_TOKEN?: string; ACCESS_TEAM?: string; ACCESS_AUD?: string }
type StorageBoxJson = {
  id: number; name: string; server: string; status: string
  location: { name: string }
  storage_box_type: { size: number; subaccounts_limit: number }
  stats: { size_data: number; size_snapshots: number }
  snapshot_plan: unknown
  protection: { delete: boolean }
}
type SubaccountJson = { id: number; name: string; username: string; server: string; home_directory: string }

// Access publishes its signing keys per team; keys rotate, so a kid we do not know is fetched once more.
const keys = new Map<string, Promise<CryptoKey | null>>()
function accessKey(team: string, kid: string): Promise<CryptoKey | null> {
  let k = keys.get(kid)
  if (!k) {
    k = fetch(`https://${team}.cloudflareaccess.com/cdn-cgi/access/certs`)
      .then((r) => r.json() as Promise<{ keys: (JsonWebKey & { kid: string })[] }>)
      .then((j) => {
        const jwk = j.keys.find((x) => x.kid === kid)
        return jwk ? crypto.subtle.importKey("jwk", jwk, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]) : null
      })
    keys.set(kid, k)
    k.then((v) => { if (!v) keys.delete(kid) }, () => keys.delete(kid))
  }
  return k
}
// The email Access vouches for, or null. Fail closed: no team, no AUD, no JWT, bad signature, wrong audience, expired.
async function person(req: Request, env: FleetEnv): Promise<string | null> {
  if (!env.ACCESS_TEAM || !env.ACCESS_AUD) return null
  const jwt = req.headers.get("cf-access-jwt-assertion") ?? req.headers.get("cookie")?.match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1]
  const [h, p, s] = jwt?.split(".") ?? []
  if (!h || !p || !s) return null
  try {
    const header = JSON.parse(Buffer.from(h, "base64url").toString()) as { alg?: string; kid?: string }
    if (header.alg !== "RS256" || !header.kid) return null
    const key = await accessKey(env.ACCESS_TEAM, header.kid)
    if (!key || !(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, Buffer.from(s, "base64url"), Buffer.from(`${h}.${p}`)))) return null
    const claims = JSON.parse(Buffer.from(p, "base64url").toString()) as { aud?: string | string[]; exp?: number; iss?: string; email?: string }
    if (![claims.aud].flat().includes(env.ACCESS_AUD)) return null
    if (!claims.exp || claims.exp * 1000 < Date.now()) return null
    if (claims.iss !== `https://${env.ACCESS_TEAM}.cloudflareaccess.com`) return null
    return claims.email ?? "someone"
  } catch { return null }
}

async function view(env: FleetEnv, fresh: boolean): Promise<Response> {
  if (!env.HETZNER_TOKEN) return Response.json({ error: "HETZNER_TOKEN not set" }, { status: 503 })
  const hz = async <T>(path: string): Promise<T> => {
    const r = await fetch(`https://api.hetzner.com/v1${path}`, { headers: { authorization: `Bearer ${env.HETZNER_TOKEN}` } })
    if (!r.ok) throw Object.assign(new Error(`hetzner ${path}: ${r.status}`), { status: 502 })
    return r.json() as Promise<T>
  }
  const { storage_boxes } = await hz<{ storage_boxes: StorageBoxJson[] }>("/storage_boxes?per_page=50")
  const boxes = storage_boxes.map((b) => ({
    id: b.id, name: b.name, location: b.location.name, server: b.server, status: b.status,
    cap: b.storage_box_type.size, used: b.stats.size_data, snapshots: b.stats.size_snapshots, limit: b.storage_box_type.subaccounts_limit,
    plan: !!b.snapshot_plan, protected: b.protection.delete,
  }))
  const accounts = (await Promise.all(storage_boxes.map(async (b) => {
    const { subaccounts } = await hz<{ subaccounts: SubaccountJson[] }>(`/storage_boxes/${b.id}/subaccounts`)
    return Promise.all(subaccounts.map(async (s) => ({
      handle: s.name, box: b.id, username: s.username, account: s.name === s.home_directory,
      usage: s.name === s.home_directory ? await env.AUTHZ.get(env.AUTHZ.idFromName(s.name)).usage(fresh) : null,
    })))
  }))).flat()
  return Response.json({ boxes, accounts, at: Date.now() })
}

// PUT /api/accounts/<h> puts an account on a Storage Box sub-account, DELETE takes it off.
async function place(req: Request, env: FleetEnv, url: URL, forget: (handle: string) => void): Promise<Response> {
  const token = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? ""
  if (!env.ADMIN_TOKEN || !same(token, env.ADMIN_TOKEN)) return Response.json({ error: "admin token required" }, { status: 401 })
  const handle = handleOf(url.pathname.slice("/api/accounts".length))
  if (!handle) return Response.json({ error: "no such route" }, { status: 404 })
  const authz = env.AUTHZ.get(env.AUTHZ.idFromName(handle))
  if (req.method === "PUT") {
    const body = await req.json() as { url?: string; user?: string; pass?: string; claim?: string }
    if (!body.url || !body.user || !body.pass) return Response.json({ error: "url, user, pass required" }, { status: 400 })
    await authz.place({ url: body.url, user: body.user, pass: body.pass }, { handle, claim: body.claim })
  } else if (req.method === "DELETE") await authz.unplace()
  else return Response.json({ error: "no such route" }, { status: 404 })
  forget(handle)
  return Response.json({ ok: true })
}

export async function fleet(req: Request, env: Env, url: URL, forget: (handle: string) => void): Promise<Response> {
  const fe = env as FleetEnv // vars and secrets declared in wrangler.jsonc next to this file
  if (url.pathname.startsWith("/api/accounts/")) return place(req, fe, url, forget)
  if (!(await person(req, fe))) return Response.json({ error: "access required" }, { status: 401 })
  if (req.method !== "GET") return Response.json({ error: "no such route" }, { status: 404 })
  if (url.pathname === "/") return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
  if (url.pathname === "/api/fleet") {
    try { return await view(fe, url.searchParams.has("fresh")) }
    catch (e) { return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: 502 }) }
  }
  return Response.json({ error: "no such route" }, { status: 404 })
}
