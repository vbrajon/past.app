// Authorizer — the only server component. Authenticates with passkey (WebAuthn + PRF,
// homemade verify: CBOR/COSE/DER), holds envelopes (master key encrypted on the client,
// opaque here), and SIGNS store access: S3 = presign (bytes client↔bucket); fs/webdav =
// /o/ capability (bun pumps ciphertext) or WebDAV creds handed to the shell (GET /store).
import { timingSafeEqual } from "node:crypto"
import { checkCap, mintCap, openStore } from "./store"

const PORT = Number(process.env.PORT ?? 8090)
// Accepted origins: the web (http://localhost:8090) AND the TLS front (https://localhost)
// hit the same authorizer; rpId (hostname) must match everywhere.
const ORIGINS = (process.env.ORIGINS ?? process.env.ORIGIN ?? `http://localhost:${PORT},https://localhost,https://drive.localhost`).split(",").map((s) => s.trim())
// One rpId per origin hostname: web (localhost) and shells (drive.localhost,
// Apple association requires a dotted domain) share the same account.
const RP_IDS = [...new Set(ORIGINS.map((o) => new URL(o).hostname))]
const store = openStore()

// ---- bytes ----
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

// Minimal CBOR decoder (definite lengths — what authenticators emit).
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

// DER ECDSA signature -> raw r||s (64 bytes) for WebCrypto.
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

// authData: rpIdHash(32) flags(1) counter(4) [aaguid(16) idLen(2) credId cosePubKey]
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

// ---- state: credentials + envelopes, persisted in the bucket (dot-path) ----
// Reserved "recovery" entry is a pseudo-cred with no public key: an envelope
// carried by a paper code. Only an HKDF-proof of the code is stored — derived with
// a different HKDF info, it cannot open the envelope.
type Cred = { pub: string; envelope?: string; label: string; counter: number; at: number; proof?: string }
const STATE_PATH = ".auth/state.json"
let creds: Record<string, Cred> | null = null
async function loadCreds(): Promise<Record<string, Cred>> {
  if (creds) return creds
  const r = await store.get(STATE_PATH)
  if (r.status === 404) { creds = {}; return creds }
  if (!r.ok) throw err(r.status, `state ${r.status}`)
  creds = await r.json() as Record<string, Cred>
  return creds
}
let credsTail: Promise<unknown> = Promise.resolve()
function withCreds<T>(fn: () => Promise<T>): Promise<T> {
  const run = credsTail.then(fn, fn)
  credsTail = run.then(() => {}, () => {})
  return run
}
async function saveCreds(): Promise<void> {
  await store.put(STATE_PATH, te.encode(JSON.stringify(creds)))
}

const challenges = new Map<string, { type: string; exp: number }>()
const sessions = new Map<string, { cred: string; exp: number }>()
const USER_ID = b64u.enc(te.encode("drive-owner")) // single-account system

function err(status: number, message: string) {
  return Object.assign(new Error(message), { status })
}
function session(req: Request): { cred: string } {
  const token = req.headers.get("authorization")?.replace(/^Bearer /, "")
  const s = token ? sessions.get(token) : undefined
  if (!s || s.exp < Date.now()) throw err(401, "session required")
  return s
}
// Path traversal forbidden; only `.auth/` (authorizer state) is unreachable from the signer.
// Other dot-paths (`.thumbs/`…) are user data — signable, but hidden from /ls.
function checkPath(p: string | null): string {
  if (!p || !p.startsWith("/")) throw err(400, "path must start with /")
  const segs = p.split("/").slice(1)
  if (segs.some(s => s === "" || s === "." || s === "..")) throw err(403, "invalid path")
  if (segs[0] === ".auth") throw err(403, "reserved")
  return p
}

// Verifies clientDataJSON (type, single-use challenge, origin); returns its hash.
async function checkClientData(raw: Uint8Array, type: string, wantChallenge: string): Promise<Uint8Array> {
  const cd = JSON.parse(new TextDecoder().decode(raw))
  const known = challenges.get(cd.challenge)
  challenges.delete(cd.challenge)
  if (cd.type !== type) throw err(400, `type ${cd.type}`)
  if (!known || known.type !== wantChallenge || known.exp < Date.now()) throw err(400, "unknown challenge")
  if (!ORIGINS.includes(cd.origin)) throw err(400, `origin ${cd.origin}`)
  return sha256(raw)
}

const RP_HASHES = await Promise.all(RP_IDS.map((r) => sha256(te.encode(r))))
function checkAuthData(ad: { rpIdHash: Uint8Array; flags: number }): void {
  if (!RP_HASHES.some((h) => !Buffer.compare(ad.rpIdHash, h))) throw err(400, "rpId mismatch")
  if ((ad.flags & 0x05) !== 0x05) throw err(400, "UP+UV required") // present + verified
}

// Registration/enrollment: parse attestation, extract credential public key.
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
  if (challengeType === "create") {
    for (const [k, v] of challenges) if (v.type === "create") challenges.delete(k)
  }
  return id
}

function newSession(cred: string): string {
  const token = b64u.enc(rand(32))
  sessions.set(token, { cred, exp: Date.now() + 3600_000 })
  return token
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

const WWW = new URL("../www/", import.meta.url).pathname
const PAGE: Record<string, true> = { "/": true, "/drive": true, "/drive/": true, "/photos": true, "/photos/": true }
const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  svg: "image/svg+xml",
  json: "application/json",
}
async function serveWww(pathname: string) {
  const rel = PAGE[pathname] ? "index.html" : decodeURIComponent(pathname.slice(1))
  if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\0")) return null
  const file = Bun.file(`${WWW}${rel}`)
  if (!(await file.exists())) return null
  const ext = rel.split(".").pop() ?? ""
  return new Response(file, { headers: { "content-type": MIME[ext] ?? "application/octet-stream", "cache-control": "no-cache" } })
}

console.log(`authz listening on :${PORT} (rp=${RP_IDS.join("|")}, store=${store.kind} ${store.label})`)
Bun.serve({
  port: PORT,
  hostname: "0.0.0.0",
  // Optional HTTPS (iOS dev: domain association needs AASA over HTTPS; self-signed
  // cert injected into the simulator). Prod: a real domain in front.
  ...(process.env.TLS_CERT ? { tls: { cert: Bun.file(process.env.TLS_CERT), key: Bun.file(process.env.TLS_KEY!) } } : {}),
  async fetch(req) {
    const url = new URL(req.url)
    const q = (k: string) => url.searchParams.get(k)
    // Operator journal: one line per API request (not assets) — needed to attribute
    // every state mutation (27/08 incident: unlabeled `recovery` entry rewritten unseen).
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
          return Response.json({ webcredentials: { apps: ["WM79663592.com.vbrajon.drive"] } })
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

        // ---- ceremonies ----
        case "GET /challenge": {
          const type = q("type") ?? "get"
          if (!["create", "enroll", "get"].includes(type)) throw err(400, "bad type")
          if (type === "create") {
            const all = await loadCreds()
            let passkeys = 0
            for (const c of Object.values(all)) if (c.pub) passkeys++
            if (passkeys) throw err(401, "already set up: enroll instead")
          }
          const challenge = b64u.enc(rand(32))
          challenges.set(challenge, { type, exp: Date.now() + 120_000 })
          const allowCredentials = type === "get"
            ? Object.entries(await loadCreds()).filter(([, c]) => c.pub).map(([id]) => id)
            : undefined
          return Response.json({ challenge, rpId: RP_IDS[0], user: USER_ID, ...(allowCredentials ? { allowCredentials } : {}) })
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

        // ---- envelopes & devices ----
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

        // ---- code envelopes (128 bits): paper recovery or machine key (CLI). ----
        // Named (`code:<label>`), revocable like a device; /recover searches the proof
        // among them (2–3 entries, constant-time compare each).
        case "POST /recovery": {
          session(req)
          const body = await req.json()
          if (!body.envelope || !body.proof) throw err(400, "envelope+proof required")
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

        // ---- signer: S3 presign, else /o/ capability (fs/webdav, bun pumps) ----
        case "GET /sign": {
          session(req)
          const method = q("method") ?? "GET"
          if (method !== "GET" && method !== "PUT" && method !== "DELETE") throw err(400, "bad method")
          const p = checkPath(q("path"))
          const key = p.slice(1)
          const https = req.headers.get("x-forwarded-proto") === "https"
          const urlOut = store.sign ? store.sign(method, key, https) : mintCap(method, key)
          return Response.json({ url: urlOut })
        }
        case "GET /ls": {
          session(req)
          const p = q("prefix") ?? "/"
          const prefix = p === "/" ? "" : `${checkPath(p).slice(1)}/`
          const out: { path: string; size: number; mtime: number }[] = []
          for (const o of await store.list(prefix)) {
            if (o.key.split("/").some((s) => s.startsWith("."))) continue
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
  },
})
