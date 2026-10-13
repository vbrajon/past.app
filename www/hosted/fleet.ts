// fleet.<apex>: the operator surface, one door: Cloudflare Access. The edge signs a JWT
// we verify (team certs, our AUD); behind it, a person sees the boxes and sub-accounts
// (Hetzner API, HETZNER_TOKEN), each account's bytes (its own DO), and may create,
// re-key or remove an account. A sub-account password is born here and goes to the DO;
// nobody else ever holds it, `reset` mints another — so HETZNER_TOKEN can open any home
// already. The main-account password (`BOX_MAIN`) is not used here: only take.ts holds it, to
// move a given file from one home to another on the same box without copying its bytes.
import { err, fail } from "../server/authz"
import { handleOf, type Env } from "./account"
import html from "./fleet.html"
import { reportsPage } from "./reports"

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
// The issuer in the token is the source of keys — a team rename must not refuse a just-minted OTP.
const keys = new Map<string, Promise<CryptoKey | null>>()
function accessKey(iss: string, kid: string): Promise<CryptoKey | null> {
  const cache = `${iss}\n${kid}`
  let k = keys.get(cache)
  if (!k) {
    k = fetch(`${iss}/cdn-cgi/access/certs`)
      .then((r) => r.json() as Promise<{ keys: (JsonWebKey & { kid: string })[] }>)
      .then((j) => {
        const jwk = j.keys.find((x) => x.kid === kid)
        // Workers reject JWKs with Access's extra fields (`use`, `kid`); keep the RSA material only.
        return jwk ? crypto.subtle.importKey("jwk", { kty: "RSA", n: jwk.n, e: jwk.e }, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["verify"]) : null
      })
    keys.set(cache, k)
    k.then((v) => { if (!v) keys.delete(cache) }, () => keys.delete(cache))
  }
  return k
}
// The email Access vouches for, or null. Fail closed: no team or AUD, no JWT, another team, bad signature, wrong
// audience, expired. The AUD tag is public (wrangler.jsonc): keys come from the issuer, so the issuer must be ours.
async function person(req: Request, env: FleetEnv): Promise<string | null> {
  if (!env.ACCESS_TEAM || !env.ACCESS_AUD) return null
  const raw = req.headers.get("cf-access-jwt-assertion") ?? req.headers.get("cookie")?.match(/(?:^|;\s*)CF_Authorization=([^;]+)/)?.[1]
  const jwt = raw ? decodeURIComponent(raw) : ""
  const [h, p, s] = jwt.split(".")
  if (!h || !p || !s) return null
  try {
    const header = JSON.parse(Buffer.from(h, "base64url").toString()) as { alg?: string; kid?: string }
    const claims = JSON.parse(Buffer.from(p, "base64url").toString()) as { aud?: string | string[]; exp?: number; iss?: string; email?: string }
    if (header.alg !== "RS256" || !header.kid) return null
    const iss = `https://${env.ACCESS_TEAM}.cloudflareaccess.com`
    if (claims.iss?.replace(/\/$/, "") !== iss) return null
    const key = await accessKey(iss, header.kid)
    if (!key || !(await crypto.subtle.verify("RSASSA-PKCS1-v1_5", key, Buffer.from(s, "base64url"), Buffer.from(`${h}.${p}`)))) return null
    if (![claims.aud].flat().includes(env.ACCESS_AUD)) return null
    if (!claims.exp || claims.exp * 1000 < Date.now()) return null
    return claims.email ?? "someone"
  } catch { return null }
}

type ActionJson = { action: { id: number; status: "running" | "success" | "error"; error?: { message: string } | null } }
export const rand = (n: number) => Buffer.from(crypto.getRandomValues(new Uint8Array(n))).toString("base64url")
export type Created = { handle: string; box: string; username: string; url: string }

export type Hetzner = {
  boxes(): Promise<StorageBoxJson[]>
  subaccounts(box: number): Promise<SubaccountJson[]>
  create(box: number, handle: string, password: string): Promise<SubaccountJson>
  resetPassword(box: number, sub: number, password: string): Promise<void>
  delete(box: number, sub: number): Promise<void>
}
export function hetzner(token: string): Hetzner {
  const pause = () => { const { promise, resolve } = Promise.withResolvers<void>(); setTimeout(resolve, 1000); return promise }
  async function api<T>(method: string, path: string, body?: unknown): Promise<T> {
    for (let i = 0; ; i++) {
      const r = await fetch(`https://api.hetzner.com/v1${path}`, {
        method,
        headers: { authorization: `Bearer ${token}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      })
      // 423: another action still runs on the box (a sub-account being made or dropped) — wait it out, a minute at most.
      if (r.status === 423 && i < 60) { await pause(); continue }
      if (!r.ok) throw err(502, `hetzner ${method} ${path}: ${r.status} ${await r.text()}`)
      return r.status === 204 ? (undefined as T) : (r.json() as Promise<T>)
    }
  }
  // Sub-account changes are actions: poll until settled, a minute at most.
  async function settle(id: number): Promise<void> {
    for (let i = 0; i < 60; i++) {
      const { action } = await api<ActionJson>("GET", `/storage_boxes/actions/${id}`)
      if (action.status === "success") return
      if (action.status === "error") throw err(502, `hetzner action ${id}: ${action.error?.message}`)
      await pause()
    }
    throw err(504, `hetzner action ${id}: still running`)
  }
  return {
    boxes: async () => (await api<{ storage_boxes: StorageBoxJson[] }>("GET", "/storage_boxes?per_page=50")).storage_boxes,
    subaccounts: async (box: number) => (await api<{ subaccounts: SubaccountJson[] }>("GET", `/storage_boxes/${box}/subaccounts`)).subaccounts,
    // WebDAV only, reachable from the Worker; the home directory is created with the sub-account.
    async create(box: number, handle: string, password: string): Promise<SubaccountJson> {
      const r = await api<{ subaccount: { id: number } } & ActionJson>("POST", `/storage_boxes/${box}/subaccounts`, {
        home_directory: handle, name: handle, password,
        access_settings: { reachable_externally: true, webdav_enabled: true, samba_enabled: false, ssh_enabled: false, readonly: false },
      })
      await settle(r.action.id)
      return (await api<{ subaccount: SubaccountJson }>("GET", `/storage_boxes/${box}/subaccounts/${r.subaccount.id}`)).subaccount
    },
    async resetPassword(box: number, sub: number, password: string): Promise<void> {
      await settle((await api<ActionJson>("POST", `/storage_boxes/${box}/subaccounts/${sub}/actions/reset_subaccount_password`, { password })).action.id)
    },
    async delete(box: number, sub: number): Promise<void> {
      await settle((await api<ActionJson>("DELETE", `/storage_boxes/${box}/subaccounts/${sub}`)).action.id)
    },
  }
}

async function view(env: FleetEnv, hz: Hetzner, fresh: boolean): Promise<Response> {
  const storage_boxes = await hz.boxes()
  const boxes = storage_boxes.map((b) => ({
    id: b.id, name: b.name, location: b.location.name, server: b.server, status: b.status,
    cap: b.storage_box_type.size, used: b.stats.size_data, snapshots: b.stats.size_snapshots, limit: b.storage_box_type.subaccounts_limit,
    plan: !!b.snapshot_plan, protected: b.protection.delete,
  }))
  const accounts = (await Promise.all(storage_boxes.map(async (b) => {
    return Promise.all((await hz.subaccounts(b.id)).map(async (s) => {
      const account = s.name === s.home_directory
      const authz = account ? env.AUTHZ.get(env.AUTHZ.idFromName(s.name)) : null
      return {
        handle: s.name, box: b.id, username: s.username, account,
        usage: authz ? await authz.usage(fresh).catch(() => null) : null, // a fresh sub-account's host resolves minutes later
        claim: authz ? await authz.claim() : null, // `at` while nobody has enrolled the first passkey
      }
    }))
  }))).flat()
  return Response.json({ boxes, accounts, at: Date.now() })
}

// The account named by `/api/accounts/<h>` (or paying for a `/join`): its sub-account, found by name = home on some box.
export async function locate(hz: Hetzner, handle: string): Promise<{ box: StorageBoxJson; sub: SubaccountJson }> {
  for (const box of await hz.boxes()) {
    const sub = (await hz.subaccounts(box.id)).find((s) => s.name === handle && s.home_directory === handle)
    if (sub) return { box, sub }
  }
  throw err(404, `${handle}: no such account`)
}

// New account: the box with the most free bytes that still has sub-accounts to give, unless one is named — by id, or
// by an account living there (a household shares its payer's box) — from the one listing this already makes.
// The sub-account password is born here and goes to the DO with a claim; the link is the only way in.
export async function createAccount(env: Env, hz: Hetzner, handle: string, pick?: number | string): Promise<Created> {
  const boxes = await hz.boxes()
  const subs = Object.fromEntries(await Promise.all(boxes.map(async (b) => [b.id, await hz.subaccounts(b.id)] as const)))
  if (Object.values(subs).flat().some((s) => s.name === handle)) throw err(409, "handle taken")
  const box = typeof pick === "string"
    ? boxes.find((b) => subs[b.id]!.some((s) => s.name === pick && s.home_directory === pick))
    : pick
    ? boxes.find((b) => b.id === pick)
    : boxes.filter((b) => subs[b.id]!.length < b.storage_box_type.subaccounts_limit).sort((x, y) => (y.storage_box_type.size - y.stats.size_data) - (x.storage_box_type.size - x.stats.size_data))[0]
  if (!box) throw err(pick ? 404 : 507, pick ? `no such ${typeof pick === "string" ? "account" : "box"}` : "no box with room")
  const pass = rand(24) + "!"
  const sub = await hz.create(box.id, handle, pass)
  const claim = rand(24)
  try { await env.AUTHZ.get(env.AUTHZ.idFromName(handle)).place({ url: `https://${sub.server}`, user: sub.username, pass }, { handle, claim }) }
  catch (e) { await hz.delete(box.id, sub.id); throw e }
  return { handle, box: box.name, username: sub.username, url: `https://${env.APEX}/${handle}/?claim=${claim}` }
}

// The drive answers 404 first, then the sub-account goes. Its home stays on the box for the main account to drop.
export async function removeAccount(env: Env, hz: Hetzner, handle: string, forget: (handle: string) => void): Promise<{ handle: string; home: string }> {
  const { box, sub } = await locate(hz, handle)
  await env.AUTHZ.get(env.AUTHZ.idFromName(handle)).unplace()
  forget(handle)
  await hz.delete(box.id, sub.id)
  return { handle, home: `${box.server}/${handle}` }
}

async function write(req: Request, env: FleetEnv, hz: Hetzner, url: URL, forget: (handle: string) => void): Promise<Response> {
  const [, , , seg, action] = url.pathname.split("/") // /api/accounts[/<h>[/reset]]
  if (req.method === "POST" && !seg) {
    const body = await req.json() as { handle?: string; box?: number }
    const handle = handleOf(`/${body.handle ?? ""}`)
    if (!handle) throw err(400, "bad handle")
    return Response.json(await createAccount(env, hz, handle, body.box))
  }
  const handle = handleOf(`/${seg ?? ""}`)
  if (!handle) throw err(404, "no such route")
  const authz = env.AUTHZ.get(env.AUTHZ.idFromName(handle))
  if (req.method === "POST" && action === "reset") {
    // Re-key: the DO follows; the creds are shown once, for a tool that must speak WebDAV itself (demo-push.ts).
    const { box, sub } = await locate(hz, handle)
    const pass = rand(24) + "!"
    await hz.resetPassword(box.id, sub.id, pass)
    await authz.place({ url: `https://${sub.server}`, user: sub.username, pass }, { handle })
    forget(handle)
    return Response.json({ handle, url: `https://${sub.server}`, user: sub.username, pass })
  }
  if (req.method === "POST" && action === "claim") {
    // Nobody took the first link in time: another one. Refused once a passkey owns the account.
    const claim = rand(24)
    if (!(await authz.reclaim(claim))) throw err(409, "already claimed")
    return Response.json({ handle, url: `https://${env.APEX}/${handle}/?claim=${claim}` })
  }
  if (req.method === "DELETE" && !action) return Response.json(await removeAccount(env, hz, handle, forget))
  throw err(404, "no such route")
}

export async function fleet(req: Request, env: Env, url: URL, forget: (handle: string) => void): Promise<Response> {
  const fe = env as FleetEnv // vars and secrets declared in wrangler.jsonc next to this file
  if (!(await person(req, fe))) return Response.json({ error: "access required" }, { status: 401 })
  if (req.method === "GET" && url.pathname === "/") return new Response(html, { headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" } })
  if (req.method === "GET" && /^\/reports(\/|$)/.test(url.pathname)) return reportsPage(env, url)
  if (!fe.HETZNER_TOKEN) return Response.json({ error: "HETZNER_TOKEN not set" }, { status: 503 })
  const hz = hetzner(fe.HETZNER_TOKEN)
  try {
    if (req.method === "GET" && url.pathname === "/api/fleet") return await view(fe, hz, url.searchParams.has("fresh"))
    // Writes: same-origin only. The Access cookie would ride a cross-site form; the browser's own header says where the request came from.
    if (url.pathname.startsWith("/api/accounts") && req.method !== "GET") {
      if (req.headers.get("sec-fetch-site") !== "same-origin") throw err(403, "same-origin only")
      return await write(req, fe, hz, url, forget)
    }
    throw err(404, "no such route")
  } catch (e) { return fail(e) }
}
