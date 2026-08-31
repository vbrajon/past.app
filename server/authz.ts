// Authorizer core. Bun (index.ts) and the Cloudflare Durable Object (worker.ts)
// both call createAuthz. capSecret + single-use challenges persist via kv
// (DO storage in prod; memory locally). Sessions are HMAC-signed — no map.
import { timingSafeEqual, createHmac, randomBytes } from "node:crypto"
import type { BlobStore, Method } from "./store"

export const PAGE: Record<string, true> = { "/": true, "/drive": true, "/drive/": true, "/photos": true, "/photos/": true }

export type AuthzKv = {
  get<T>(key: string): Promise<T | undefined>
  put(key: string, value: unknown): Promise<void>
  delete(key: string): Promise<void>
  take<T>(key: string): Promise<T | undefined>
  list(prefix: string, limit?: number): Promise<string[]>
}

export function memoryKv(): AuthzKv {
  const mem = new Map<string, unknown>()
  return {
    async get(key) { return mem.get(key) as never },
    async put(key, value) { mem.set(key, value) },
    async delete(key) { mem.delete(key) },
    async take(key) {
      const v = mem.get(key)
      mem.delete(key)
      return v as never
    },
    async list(prefix, limit = 64) {
      const keys: string[] = []
      for (const k of mem.keys()) {
        if (!k.startsWith(prefix)) continue
        keys.push(k)
        if (keys.length >= limit) break
      }
      return keys
    },
  }
}

export async function pruneExpired(kv: AuthzKv, now = Date.now()) {
  const minute = Math.floor(now / 60_000)
  for (const k of await kv.list("ch:", 64)) {
    const v = await kv.get<{ exp: number }>(k)
    if (!v || v.exp < now) await kv.delete(k)
  }
  for (const k of await kv.list("rl:", 64)) {
    const slot = Number(k.slice(k.lastIndexOf(":") + 1))
    if (slot < minute - 2) await kv.delete(k)
  }
}

export type AuthzOpts = {
  store: BlobStore
  origins: string[]
  serveWww: (pathname: string) => Promise<Response | null>
  kv?: AuthzKv
}

const te = new TextEncoder()
function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}
const b64u = {
  enc: (b: Uint8Array) => Buffer.from(b).toString("base64url"),
  dec: (s: string) => new Uint8Array(Buffer.from(s, "base64url")),
}
const sha256 = async (b: Uint8Array) => new Uint8Array(await crypto.subtle.digest("SHA-256", b))
const rand = (n: number) => crypto.getRandomValues(new Uint8Array(n))

function cbor(u8: Uint8Array, off = 0): [unknown, number] {
  const b = u8[off++]
  const mt = b >> 5
  const ai = b & 31
  let n = ai
  if (ai === 24) n = u8[off++]
  else if (ai === 25) { n = (u8[off] << 8) | u8[off + 1]; off += 2 }
  else if (ai === 26) { n = ((u8[off] << 24) | (u8[off + 1] << 16) | (u8[off + 2] << 8) | u8[off + 3]) >>> 0; off += 4 }
  else if (ai > 26) throw new Error("cbor length")
  switch (mt) {
    case 0: return [n, off]
    case 1: return [-1 - n, off]
    case 2: return [u8.slice(off, off + n), off + n]
    case 3: return [new TextDecoder().decode(u8.slice(off, off + n)), off + n]
    case 4: { const a = []; for (let i = 0; i < n; i++) { const [v, o] = cbor(u8, off); a.push(v); off = o } return [a, off] }
    case 5: { const m = new Map(); for (let i = 0; i < n; i++) { const [k, o1] = cbor(u8, off); const [v, o2] = cbor(u8, o1); m.set(k, v); off = o2 } return [m, off] }
    default: throw new Error(`cbor major ${mt}`)
  }
}

function derToRaw(der: Uint8Array): Uint8Array {
  let o = 2
  if (der[1] & 0x80) o += der[1] & 0x7f
  const pad = (b: Uint8Array) => {
    while (b.length > 32 && b[0] === 0) b = b.slice(1)
    const out = new Uint8Array(32)
    out.set(b, 32 - b.length)
    return out
  }
  const rl = der[o + 1]
  const r = der.slice(o + 2, o + 2 + rl)
  o += 2 + rl
  const sl = der[o + 1]
  return concat(pad(r), pad(der.slice(o + 2, o + 2 + sl)))
}

function parseAuthData(ad: Uint8Array) {
  const view = new DataView(ad.buffer, ad.byteOffset)
  const out: { rpIdHash: Uint8Array; flags: number; counter: number; credId?: Uint8Array; pub?: Uint8Array } = {
    rpIdHash: ad.slice(0, 32), flags: ad[32], counter: view.getUint32(33),
  }
  if (out.flags & 0x40) {
    const idLen = (ad[53] << 8) | ad[54]
    out.credId = ad.slice(55, 55 + idLen)
    const [cose] = cbor(ad, 55 + idLen) as [Map<number, unknown>, number]
    if (cose.get(1) !== 2 || cose.get(3) !== -7 || cose.get(-1) !== 1) throw err(400, "only ES256/P-256")
    out.pub = concat(new Uint8Array([4]), cose.get(-2) as Uint8Array, cose.get(-3) as Uint8Array)
  }
  return out
}

function err(status: number, message: string) {
  return Object.assign(new Error(message), { status })
}

type Cred = { pub: string; envelope?: string; label: string; counter: number; at: number; proof?: string }
const STATE_PATH = ".auth/state.json"
const USER_ID = b64u.enc(te.encode("drive-owner"))

export async function createAuthz(opts: AuthzOpts): Promise<(req: Request) => Promise<Response>> {
  const { store, origins, serveWww } = opts
  const kv: AuthzKv = opts.kv ?? memoryKv()
  const rpIds = [...new Set(origins.map((o) => new URL(o).hostname))]
  const rpHashes = await Promise.all(rpIds.map((r) => sha256(te.encode(r))))
  let capRaw = await kv.get<ArrayBuffer | Uint8Array>("capSecret")
  if (!capRaw) {
    const s = randomBytes(32)
    await kv.put("capSecret", s)
    capRaw = s
  }
  const capSecret = Buffer.from(capRaw instanceof ArrayBuffer ? new Uint8Array(capRaw) : capRaw)
  let creds: Record<string, Cred> | null = null
  let credsTail: Promise<unknown> = Promise.resolve()

  function mintCap(method: Method, key: string): string {
    const e = String(Date.now() + 300_000)
    const s = createHmac("sha256", capSecret).update(`${method}\n${key}\n${e}`).digest("base64url")
    return `/o/${key.split("/").map(encodeURIComponent).join("/")}?m=${method}&e=${e}&s=${s}`
  }
  function checkCap(method: string, key: string, e: string | null, s: string | null) {
    if (!e || !s || Number(e) < Date.now()) throw err(401, "expired")
    const want = createHmac("sha256", capSecret).update(`${method}\n${key}\n${e}`).digest("base64url")
    const a = Buffer.from(want), b = Buffer.from(s)
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw err(403, "bad cap")
  }

  async function loadCreds(): Promise<Record<string, Cred>> {
    if (creds) return creds
    const r = await store.get(STATE_PATH)
    if (r.status === 404) { creds = {}; return creds }
    if (!r.ok) throw err(r.status, `state ${r.status}`)
    creds = await r.json() as Record<string, Cred>
    return creds
  }
  function withCreds<T>(fn: () => Promise<T>): Promise<T> {
    const run = credsTail.then(fn, fn)
    credsTail = run.then(() => {}, () => {})
    return run
  }
  async function saveCreds(): Promise<void> {
    await store.put(STATE_PATH, te.encode(JSON.stringify(creds)))
  }

  // 1h. Devices mint fresh tokens from their biometry-gated device code (POST /recover).
  function newSession(cred: string): string {
    const payload = `${cred}\n${Date.now() + 3600_000}`
    const mac = createHmac("sha256", capSecret).update(payload).digest("base64url")
    return `${b64u.enc(te.encode(payload))}.${mac}`
  }
  function session(req: Request): { cred: string } {
    const token = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? ""
    const dot = token.lastIndexOf(".")
    if (dot < 1) throw err(401, "session required")
    const payload = new TextDecoder().decode(b64u.dec(token.slice(0, dot)))
    const mac = token.slice(dot + 1)
    const want = createHmac("sha256", capSecret).update(payload).digest("base64url")
    const a = Buffer.from(mac), b = Buffer.from(want)
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw err(401, "session required")
    const nl = payload.lastIndexOf("\n")
    const cred = payload.slice(0, nl)
    const exp = Number(payload.slice(nl + 1))
    if (!cred || !(exp > Date.now())) throw err(401, "session required")
    return { cred }
  }
  function checkPath(p: string | null): string {
    if (!p || !p.startsWith("/")) throw err(400, "path must start with /")
    const segs = p.split("/").slice(1)
    if (segs.some((s) => s === "" || s === "." || s === "..")) throw err(403, "invalid path")
    if (segs[0] === ".auth") throw err(403, "reserved")
    return p
  }
  async function checkClientData(raw: Uint8Array, type: string, wantChallenge: string): Promise<Uint8Array> {
    const cd = JSON.parse(new TextDecoder().decode(raw))
    const known = await kv.take<{ type: string; exp: number }>(`ch:${cd.challenge}`)
    if (cd.type !== type) throw err(400, `type ${cd.type}`)
    if (!known || known.type !== wantChallenge || known.exp < Date.now()) throw err(400, "unknown challenge")
    if (!origins.includes(cd.origin)) throw err(400, `origin ${cd.origin}`)
    return sha256(raw)
  }
  function checkAuthData(ad: { rpIdHash: Uint8Array; flags: number }): void {
    if (!rpHashes.some((h) => !Buffer.compare(ad.rpIdHash, h))) throw err(400, "rpId mismatch")
    if ((ad.flags & 0x05) !== 0x05) throw err(400, "UP+UV required")
  }
  async function register(body: { credId: string; clientDataJSON: string; attestationObject: string; label?: string; envelope?: string }, challengeType: string) {
    await checkClientData(b64u.dec(body.clientDataJSON), "webauthn.create", challengeType)
    const [att] = cbor(b64u.dec(body.attestationObject)) as [Map<string, unknown>, number]
    const ad = parseAuthData(att.get("authData") as Uint8Array)
    checkAuthData(ad)
    if (!ad.credId || !ad.pub) throw err(400, "no credential in attestation")
    const id = b64u.enc(ad.credId)
    if (id !== body.credId) throw err(400, "credId mismatch")
    await withCreds(async () => {
      const all = await loadCreds()
      if (challengeType === "create" && Object.keys(all).length) throw err(401, "already set up: enroll instead")
      all[id] = { pub: b64u.enc(ad.pub), envelope: body.envelope, label: body.label ?? "appareil", counter: ad.counter, at: Date.now() }
      await saveCreds()
    })
    return id
  }
  async function objectFetch(req: Request, url: URL): Promise<Response> {
    const method = req.method
    if (method !== "GET" && method !== "PUT" && method !== "DELETE") throw err(400, "bad method")
    const key = decodeURIComponent(url.pathname.slice("/o/".length))
    checkPath("/" + key)
    checkCap(method, key, url.searchParams.get("e"), url.searchParams.get("s"))
    if (method === "GET") return store.get(key)
    if (method === "DELETE") { await store.delete(key); return new Response(null, { status: 204 }) }
    await store.put(key, req.body ?? new Uint8Array())
    return new Response(null, { status: 204 })
  }

  return async function fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const q = (k: string) => url.searchParams.get(k)
    const t0 = Date.now()
    const logReq = (status: number, extra = "") => {
      if (req.method === "GET" && (PAGE[url.pathname] || url.pathname.startsWith("/vendor/") || /\.(js|css|html|svg)$/.test(url.pathname))) return
      console.log(`${new Date().toISOString()} ${req.method} ${url.pathname} -> ${status} (${Date.now() - t0}ms)${extra}`)
    }
    const res: Response = await (async () => {
      try {
        if (url.pathname.startsWith("/o/")) return await objectFetch(req, url)
        switch (`${req.method} ${url.pathname}`) {
          case "GET /.well-known/apple-app-site-association":
          case "HEAD /.well-known/apple-app-site-association":
          case "GET /apple-app-site-association":
          case "HEAD /apple-app-site-association":
            return Response.json({ webcredentials: { apps: ["WM79663592.com.vbrajon.drive"] } }, { headers: { "cache-control": "max-age=300" } })
          case "GET /.well-known/assetlinks.json":
            return Response.json([{
              relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
              target: { namespace: "android_app", package_name: "com.vbrajon.drive" },
            }])
          case "GET /health": {
            const all = await loadCreds()
            let passkeys = 0
            let recovery = false
            for (const [id, c] of Object.entries(all)) {
              if (c.pub) passkeys++
              if (id === "recovery" || id.startsWith("code:")) recovery = true
            }
            return Response.json({ ok: true, creds: passkeys, recovery, store: store.kind })
          }
          case "GET /store":
            session(req)
            return Response.json(store.info)
          case "GET /challenge": {
            const type = q("type") ?? "get"
            if (!["create", "enroll", "get"].includes(type)) throw err(400, "bad type")
            if (type === "create") {
              const all = await loadCreds()
              let passkeys = 0
              for (const c of Object.values(all)) if (c.pub) passkeys++
              if (passkeys) throw err(401, "already set up: enroll instead")
            }
            await pruneExpired(kv)
            const ip = req.headers.get("cf-connecting-ip") ?? "local"
            const slot = Math.floor(Date.now() / 60_000)
            const rk = `rl:${ip}:${slot}`
            const n = ((await kv.get<number>(rk)) ?? 0) + 1
            if (n > 30) throw err(429, "too many challenges")
            await kv.put(rk, n)
            const gk = `rl:g:${slot}`
            const g = ((await kv.get<number>(gk)) ?? 0) + 1
            if (g > 120) throw err(429, "too many challenges")
            await kv.put(gk, g)
            const challenge = b64u.enc(rand(32))
            await kv.put(`ch:${challenge}`, { type, exp: Date.now() + 120_000 })
            const allowCredentials = type === "get"
              ? Object.entries(await loadCreds()).filter(([, c]) => c.pub).map(([id]) => id)
              : undefined
            return Response.json({ challenge, rpId: rpIds[0], user: USER_ID, ...(allowCredentials ? { allowCredentials } : {}) })
          }
          case "POST /register": {
            if (Object.keys(await loadCreds()).length) throw err(401, "already set up: enroll instead")
            const body = await req.json()
            const id = await register(body, "create")
            return Response.json({ ok: true, token: newSession(id), store: store.info })
          }
          case "POST /enroll": {
            session(req)
            const body = await req.json()
            if (!body.envelope) throw err(400, "envelope required")
            await register(body, "enroll")
            return Response.json({ ok: true })
          }
          case "POST /login": {
            const body = await req.json()
            const all = await loadCreds()
            const cred = all[body.credId]
            if (!cred?.pub) throw err(404, "unknown credential")
            const authData = b64u.dec(body.authenticatorData)
            const ad = parseAuthData(authData)
            checkAuthData(ad)
            const cdHash = await checkClientData(b64u.dec(body.clientDataJSON), "webauthn.get", "get")
            const key = await crypto.subtle.importKey("raw", b64u.dec(cred.pub), { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"])
            const ok = await crypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" }, key, derToRaw(b64u.dec(body.signature)), concat(authData, cdHash))
            if (!ok) throw err(401, "bad signature")
            if (ad.counter && ad.counter <= cred.counter) throw err(401, "counter replay")
            await withCreds(async () => {
              cred.counter = ad.counter
              await saveCreds()
            })
            return Response.json({ token: newSession(body.credId), envelope: cred.envelope ?? null, store: store.info })
          }
          case "POST /envelope": {
            const s = session(req)
            const envelope = (await req.json()).envelope
            await withCreds(async () => {
              const all = await loadCreds()
              all[s.cred].envelope = envelope
              await saveCreds()
            })
            return Response.json({ ok: true })
          }
          case "GET /creds": {
            session(req)
            const all = await loadCreds()
            return Response.json(Object.entries(all).map(([id, c]) => ({ id, label: c.label, at: c.at, hasEnvelope: !!c.envelope })))
          }
          case "DELETE /cred": {
            session(req)
            await withCreds(async () => {
              const all = await loadCreds()
              const id = q("id") ?? ""
              if (!all[id]) throw err(404, "unknown credential")
              delete all[id]
              await saveCreds()
            })
            return Response.json({ ok: true })
          }
          case "POST /recovery": {
            session(req)
            const body = await req.json()
            if (!body.envelope || !body.proof) throw err(400, "envelope required")
            const id = body.label ? `code:${String(body.label).replace(/[^\w-]/g, "")}` : "recovery"
            await withCreds(async () => {
              const all = await loadCreds()
              if (all[id]) throw err(409, "recovery exists: revoke first")
              all[id] = { pub: "", envelope: body.envelope, proof: body.proof, label: body.label ?? "recovery", counter: 0, at: Date.now() }
              await saveCreds()
            })
            return Response.json({ ok: true, id })
          }
          case "POST /recover": {
            const all = await loadCreds()
            const got = b64u.dec((await req.json()).proof ?? "")
            for (const [id, c] of Object.entries(all)) {
              if (!c.proof || !c.envelope) continue
              const want = b64u.dec(c.proof)
              if (got.length === want.length && timingSafeEqual(got, want)) {
                return Response.json({ token: newSession(id), envelope: c.envelope, store: store.info })
              }
            }
            throw err(401, "bad code")
          }
          case "GET /sign": {
            session(req)
            const method = q("method") ?? "GET"
            if (method !== "GET" && method !== "PUT" && method !== "DELETE") throw err(400, "bad method")
            const p = checkPath(q("path"))
            const key = p.slice(1)
            const https = req.headers.get("x-forwarded-proto") === "https"
            const urlOut = store.sign ? store.sign(method as Method, key, https) : mintCap(method as Method, key)
            return Response.json({ url: urlOut })
          }
          // Batch presign: one round trip for a screenful of thumbs (the gallery
          // coalesces concurrent sign() calls). Same validation as GET /sign per item.
          case "POST /sign": {
            session(req)
            const body = await req.json() as { items?: { method?: string; path?: string }[] }
            const items = Array.isArray(body?.items) ? body.items : []
            if (!items.length || items.length > 512) throw err(400, "1..512 items")
            const https = req.headers.get("x-forwarded-proto") === "https"
            const urls = items.map((it) => {
              const method = it?.method ?? "GET"
              if (method !== "GET" && method !== "PUT" && method !== "DELETE") throw err(400, "bad method")
              const key = checkPath(it?.path ?? null).slice(1)
              return store.sign ? store.sign(method as Method, key, https) : mintCap(method as Method, key)
            })
            return Response.json({ urls })
          }
          case "GET /ls": {
            session(req)
            const p = q("prefix") ?? "/"
            const prefix = p === "/" ? "" : `${checkPath(p).slice(1)}/`
            const after = q("after") // journal delta: only keys strictly beyond this path
            const out: { path: string; size: number; mtime: number }[] = []
            for (const o of await store.list(prefix)) {
              if (o.key.split("/").some((s) => s.startsWith("."))) continue
              if (after && `/${o.key}` <= after) continue
              out.push({ path: `/${o.key}`, size: o.size, mtime: o.mtime })
            }
            return Response.json(out)
          }
          default: {
            if (req.method === "GET") {
              const page = await serveWww(url.pathname)
              if (page) return page
            }
            return Response.json({ error: "no such route" }, { status: 404 })
          }
        }
      } catch (e) {
        const status = e && typeof e === "object" && "status" in e ? (e.status as number) : 500
        return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status })
      }
    })()
    logReq(res.status)
    return res
  }
}
