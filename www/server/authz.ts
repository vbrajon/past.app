// Authorizer core. Bun (index.ts) and the hosted account object (hosted/account.ts, on hosted/durable.ts)
// both call createAuthz. capSecret + single-use challenges persist via kv
// (the object's SQLite storage hosted; memory locally). Sessions are HMAC-signed — no map.
import { timingSafeEqual, createHmac, randomBytes } from "node:crypto"
import type { BlobStore, Method } from "./store"

// The page's own URLs: the root, and an app with the path it is on (/photos/Photos-Pro, /settings). Which apps exist is
// index.html's business, never this file's: a first segment that is not one of the API's and carries no extension is
// a page (the page answers a dead one with Files). The API's names: the routes below, the objects, the share pages, .well-known.
const API = /^\/(health|store|challenge|register|enroll|login|envelope|creds|cred|recovery|recover|sign|share|ls|o|s|\.well-known|apple-app-site-association)(\/|$)/
export const isPage = (pathname: string) => pathname === "/" || (!API.test(pathname) && !/\.\w+$/.test(pathname))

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
  user?: string // WebAuthn user handle and name; a host with several accounts on one rpId passes the account's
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

export function err(status: number, message: string) {
  return Object.assign(new Error(message), { status })
}
// The HTTP status an error carries, 500 for anything not thrown by `err`.
export const statusOf = (e: unknown): number => (e && typeof e === "object" && "status" in e && typeof e.status === "number" ? e.status : 500)
export function fail(e: unknown): Response {
  return Response.json({ error: e instanceof Error ? e.message : String(e) }, { status: statusOf(e) })
}
// Text into an HTML page the host answers (signup, ideas, reports).
export const esc = (s: string) => s.replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]!)
export function checkPath(p: string | null): string {
  if (!p || !p.startsWith("/")) throw err(400, "path must start with /")
  const segs = p.split("/").slice(1)
  if (segs.some((s) => s === "" || s === "." || s === "..")) throw err(403, "invalid path")
  if (segs[0] === ".auth") throw err(403, "reserved")
  return p
}
// The drive's file list: every key under `prefix` that no dot segment hides, `after` trimming
// it to a journal delta. The DO answers /ls with it, and so does the worker on a vouched bearer.
async function listing(store: BlobStore, prefix: string, after: string | null): Promise<{ path: string; size: number; mtime: number }[]> {
  const out: { path: string; size: number; mtime: number }[] = []
  for (const o of await store.list(prefix === "/" ? "" : `${checkPath(prefix).slice(1)}/`)) {
    if (o.key.split("/").some((s) => s.startsWith("."))) continue
    if (after && `/${o.key}` <= after) continue
    out.push({ path: `/${o.key}`, size: o.size, mtime: o.mtime })
  }
  return out
}
// A followed link is read from another drive's origin: CORS opens only what the
// link already opens — its share scope and the capability URLs under /o/.
// Objects come from the app's own origin and a key may be named `x.html`: whatever type the store
// guesses, the browser gets bytes it will not sniff, render or run. The app only fetch()es them.
export function cors(res: Response): Response {
  const out = new Response(res.body, res)
  out.headers.set("access-control-allow-origin", "*")
  out.headers.set("access-control-allow-headers", "authorization, content-type, range")
  out.headers.set("access-control-expose-headers", "content-range")
  out.headers.set("x-content-type-options", "nosniff")
  out.headers.set("content-security-policy", "sandbox; default-src 'none'")
  out.headers.set("content-disposition", "attachment")
  return out
}

// `rev` bumps on every rotation of the slot; a session carries the rev it was minted for.
// `for` ties a device code to the passkey that provisioned it: revoking the passkey takes it along.
type Cred = { pub: string; envelope?: string; label: string; counter: number; at: number; proof?: string; rev?: number; for?: string }
// Share ACL: the object ids one link may read. Keys travel in the link fragment and
// never reach the authorizer — the host sees a group of opaque ids, nothing more.
// `uses` caps the distinct devices (hashed ip+ua) that may open the manifest; `seen`
// lives here, not in kv, so losing the trace cannot re-arm a one-device link.
// `give`: the link hands its files over — the receiver's device re-wraps each header under
// its own key and the hosted layer moves the objects into its home (hosted/take.ts); `taken`:
// when that finished, after which the link gives nothing more.
export type Share = { ids: string[]; exp?: number; uses?: number; seen?: string[]; at: number; give?: true; taken?: number }
type ShareStats = { visits: number; reads: number; last: number; devices: Record<string, number> }
const STATE_PATH = ".auth/state.json"
export const SHARE_PATH = (sid: string) => `.auth/share/${sid}.json`
export const SHARE_ID = /^[0-9a-f]{32}$/
// WebAuthn user handle. Passkeys are unique per (rpId, user.id) on an authenticator:
// a host serving several accounts under one rpId names each one (`opts.user`).
const OWNER = "drive-owner"
// Android app signing cert (debug keystore for now). Credential Manager validates the RP ID
// against assetlinks.json and stamps clientData.origin with the cert hash instead of the web origin.
const ANDROID_CERT = "FB:36:CF:4F:61:B2:BB:CB:F1:BB:CC:20:C5:62:FE:2E:76:63:C9:E7:E2:AA:15:D4:BF:9B:64:F7:1F:8B:FB:F0"
const ANDROID_ORIGIN = "android:apk-key-hash:" + b64u.enc(new Uint8Array(Buffer.from(ANDROID_CERT.replaceAll(":", ""), "hex")))


// Static app-association files, served by the core and by any host that fronts several
// accounts on one rpId (the files are per rpId, not per account). `applinks`: a link to a
// drive (`/<handle>…`, a claim link first of all) or an invitation (`/join/…`: the handle is
// chosen, the passkey made and the given files taken where the drive will live) opens the app;
// the site, share pages and files stay in the browser.
const APP = "WM79663592.app.past.drive"
const NOT_A_DRIVE = ["/", "/s/*", "/demo", "/demo/*", "/marketing/*", "/board/*", "/design/*", "/importer/*", "/import/*", "/img/*", "/variants/*", "/vendor/*", "/welcome", "/welcome/*", "/stripe/*", "/ideas", "/ideas/*", "/*.*"]
export function wellKnown(method: string, pathname: string): Response | null {
  if ((method === "GET" || method === "HEAD") && (pathname === "/.well-known/apple-app-site-association" || pathname === "/apple-app-site-association")) {
    return Response.json({
      webcredentials: { apps: [APP] },
      applinks: { details: [{ appIDs: [APP], components: [...NOT_A_DRIVE.map((p) => ({ "/": p, exclude: true })), { "/": "/*" }] }] },
    }, { headers: { "cache-control": "max-age=300" } })
  }
  if (method === "GET" && pathname === "/.well-known/assetlinks.json") {
    return Response.json([{
      relation: ["delegate_permission/common.handle_all_urls", "delegate_permission/common.get_login_creds"],
      target: { namespace: "android_app", package_name: "com.vbrajon.drive", sha256_cert_fingerprints: [ANDROID_CERT] },
    }], { headers: { "cache-control": "max-age=300" } })
  }
  return null
}
// Range GET without driver support: pull only up to `end`, cancel the rest. Header
// reads (64 B) cost one chunk whatever the store; S3 presign serves ranges itself.
async function slice(body: ReadableStream<Uint8Array>, start: number, end: number): Promise<Response> {
  const reader = body.getReader()
  const parts: Uint8Array[] = []
  let got = 0
  while (got <= end) {
    const { value, done } = await reader.read()
    if (done) break
    parts.push(value)
    got += value.length
  }
  reader.cancel().catch(() => {})
  const out = concat(...parts).subarray(start, end + 1)
  return new Response(out, { status: 206, headers: { "content-range": `bytes ${start}-${start + out.length - 1}/*` } })
}

// Object capabilities: `/o/<key>?m=&e=&s=`, HMAC under a key derived per store from
// capSecret. The authorizer mints; whoever holds the store and `capKey` is the data
// plane — the Bun process itself, the hosted worker for a Durable Object. Deriving per
// store label means a cap minted after a move never opens the old placement: a data
// plane holding a stale key fails the MAC and re-resolves.
export const CAP_MS = 300_000
export async function capSecretOf(kv: AuthzKv): Promise<Buffer> {
  const raw = await kv.get<ArrayBuffer | Uint8Array>("capSecret")
  if (raw) return Buffer.from(raw instanceof ArrayBuffer ? new Uint8Array(raw) : raw)
  const s = randomBytes(32)
  await kv.put("capSecret", s)
  return s
}
export function capKeyOf(capSecret: Uint8Array, label: string): Buffer {
  return createHmac("sha256", capSecret).update(`cap\n${label}`).digest()
}
export type Objects = { mint(method: Method, key: string): string; fetch(req: Request, url: URL): Promise<Response> }
// Parts: a body the pump cannot carry in one request (Cloudflare caps a request body at 100 MB) arrives as
// `PUT ?part=n&of=N&size=S&psize=P`, each under the same cap, stored at `<dir>/.p/<name>/<n>` — a dot segment,
// so `/ls` never shows them and `maintain` never reaps them (hosted, the box walk sweeps the parts of an upload that
// died: hosted/account.ts `alarm`). The last part writes the manifest at the key
// itself, `{"parts":N,"psize":P,"size":S}`; GET and DELETE read it back and act on the parts. A manifest is
// told from an object by size: nothing sealed is under MANIFEST_MAX bytes but an empty file (80 B), read
// once and re-served.
type Manifest = { parts: number; psize: number; size: number }
const MANIFEST_MAX = 120
const partKey = (key: string, n: number) => { const i = key.lastIndexOf("/"); return `${key.slice(0, i + 1)}.p/${key.slice(i + 1)}/${n}` }
// What sits at `key`: a manifest, or the object's bytes as a stream — the first chunk read, then handed back
// ahead of the rest. Drivers do not all announce a length, and a manifest is told by its first bytes.
export async function peek(res: Response): Promise<{ manifest: Manifest } | { body: ReadableStream<Uint8Array> } | null> {
  if (!res.ok || !res.body) return null
  const reader = res.body.getReader()
  const { value, done } = await reader.read()
  if (done || !value) { reader.cancel().catch(() => {}); return { body: new Blob([]).stream() } }
  if (value.length <= MANIFEST_MAX && value[0] === 0x7b) {
    try {
      const m = JSON.parse(new TextDecoder().decode(value))
      if (m.parts > 0 && m.psize > 0 && m.size >= 0) { reader.cancel().catch(() => {}); return { manifest: m } }
    } catch {}
  }
  let first: Uint8Array | null = value
  return { body: new ReadableStream({
    async pull(c) {
      if (first) { c.enqueue(first); first = null; return }
      const r = await reader.read()
      if (r.done) c.close(); else c.enqueue(r.value)
    },
    cancel() { reader.cancel().catch(() => {}) },
  }) }
}
// Bytes [start, end] of a parted object, part by part, each piped whole into one stream. Range the part when the
// store can. The pipe is Workers' own where it exists: part to client with no JS per chunk. A JS stream costs CPU
// per chunk, and behind a slow reader (ffmpeg, a disk, a video playing) a 64 MB part passed the free plan's 10 ms
// — measured at 188 ms, the worker killed and the body cut short. Bun and Node pipe their standard stream alike.
const Pipe: typeof TransformStream = (globalThis as { IdentityTransformStream?: typeof TransformStream }).IdentityTransformStream ?? TransformStream
function assemble(store: BlobStore, key: string, m: Manifest, start: number, end: number): ReadableStream<Uint8Array> {
  const first = Math.floor(start / m.psize), last = Math.floor(end / m.psize)
  const { readable, writable } = new Pipe<Uint8Array, Uint8Array>()
  ;(async () => {
    for (let i = first; i <= last; i++) {
      const from = i === first ? start - i * m.psize : 0, to = i === last ? end - i * m.psize : m.psize - 1
      const r = await store.get(partKey(key, i + 1), { start: from, end: to })
      if (!r.ok || !r.body) throw new Error(`part ${i + 1} of ${key}: ${r.status}`)
      // A store that ignored the range sends the whole part: cut to [from, to] here, in JS — the rare case.
      let at = 0
      const body = r.status === 206 ? r.body : r.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
        transform(v, c) {
          const a = Math.max(0, from - at), b = Math.min(v.length, to + 1 - at)
          at += v.length
          if (b > a) c.enqueue(v.subarray(a, b))
          if (at > to) c.terminate()
        },
      }))
      await body.pipeTo(writable, { preventClose: true })
    }
    await writable.close()
  })().catch((e) => writable.abort(e).catch(() => {}))
  return readable
}
export function createObjects(store: BlobStore, capKey: Uint8Array): Objects {
  const mac = (method: string, key: string, e: string) => createHmac("sha256", capKey).update(`${method}\n${key}\n${e}`).digest("base64url")
  return {
    mint(method, key) {
      const e = String(Date.now() + CAP_MS)
      return `/o/${key.split("/").map(encodeURIComponent).join("/")}?m=${method}&e=${e}&s=${mac(method, key, e)}`
    },
    async fetch(req, url) {
      try {
        const method = req.method
        if (method !== "GET" && method !== "PUT" && method !== "DELETE") throw err(400, "bad method")
        const key = decodeURIComponent(url.pathname.slice("/o/".length))
        checkPath("/" + key)
        const e = url.searchParams.get("e"), s = url.searchParams.get("s")
        if (!e || !s || Number(e) < Date.now()) throw err(401, "expired")
        const want = Buffer.from(mac(method, key, e)), got = Buffer.from(s)
        if (want.length !== got.length || !timingSafeEqual(want, got)) throw err(403, "bad cap")
        if (method === "GET") {
          const range = req.headers.get("range")?.match(/^bytes=(\d+)-(\d+)$/)
          const span = range ? { start: Number(range[1]), end: Number(range[2]) } : undefined
          // A whole object whose store names its length: one read. Longer than a manifest can be, it is the object
          // and the store's own answer goes out, length and all (a re-wrapped stream would lose it). Short, it is
          // read here and told apart: a manifest, or small sealed bytes. No length named (a local file): the probe.
          if (!span) {
            const whole = await store.get(key)
            const len = whole.headers.get("content-length")
            if (!whole.ok || (len !== null && Number(len) > MANIFEST_MAX)) return whole
            if (len !== null) {
              const bytes = new Uint8Array(await whole.arrayBuffer())
              const at = await peek(new Response(bytes))
              if (at && "manifest" in at) return new Response(assemble(store, key, at.manifest, 0, at.manifest.size - 1), { headers: { "content-length": String(at.manifest.size) } })
              return new Response(bytes, whole)
            }
            await whole.body?.cancel()
          }
          const probe = await store.get(key, { start: 0, end: MANIFEST_MAX - 1 })
          const at = await peek(probe)
          if (!at) return probe
          if ("manifest" in at) {
            const m = at.manifest
            const start = span?.start ?? 0, end = Math.min(span?.end ?? m.size - 1, m.size - 1)
            const body = assemble(store, key, m, start, end)
            return span
              ? new Response(body, { status: 206, headers: { "content-range": `bytes ${start}-${end}/${m.size}`, "content-length": String(end - start + 1) } })
              : new Response(body, { headers: { "content-length": String(m.size) } })
          }
          if (probe.status === 206) {
            at.body.cancel().catch(() => {})
            if (!span) return store.get(key)
            const got = await store.get(key, span)
            if (got.status === 206 || !got.ok) return got
            const full = await peek(got)
            if (!full || !("body" in full)) return got
            return slice(full.body, span.start, span.end)
          }
          return span ? slice(at.body, span.start, span.end) : new Response(at.body, probe)
        }
        if (method === "DELETE") {
          const at = await peek(await store.get(key))
          if (at && "manifest" in at) for (let n = 1; n <= at.manifest.parts; n++) await store.delete(partKey(key, n))
          else if (at) await at.body.cancel()
          await store.delete(key)
          return new Response(null, { status: 204 })
        }
        const part = Number(url.searchParams.get("part")), of = Number(url.searchParams.get("of"))
        if (part > 0 && of >= part) {
          const psize = Number(url.searchParams.get("psize")), size = Number(url.searchParams.get("size"))
          if (!(psize > 0 && size >= 0)) throw err(400, "part needs psize and size")
          await store.put(partKey(key, part), req.body ?? new Uint8Array())
          // The manifest last, and only over every part at its length: an upload paused past the sweep of its
          // dead-looking folder (hosted/account.ts) comes back to missing parts — refused, the client uploads again.
          if (part === of) {
            const have = new Map((await store.list(partKey(key, 1).slice(0, -1))).map((e) => [e.key, e.size]))
            const missing = Array.from({ length: of }, (_, i) => i + 1).filter((n) => have.get(partKey(key, n)) !== (n < of ? psize : size - (of - 1) * psize))
            if (missing.length) throw err(409, `${key}: parts ${missing.join(", ")} missing, upload again`)
            await store.put(key, te.encode(JSON.stringify({ parts: of, psize, size })))
          }
          return new Response(null, { status: 204 })
        }
        await store.put(key, req.body ?? new Uint8Array())
        return new Response(null, { status: 204 })
      } catch (e) {
        return fail(e)
      }
    },
  }
}

export type Authz = { fetch(req: Request): Promise<Response>; session(req: Request): Promise<{ cred: string; rev: number }> }

export async function createAuthz(opts: AuthzOpts): Promise<Authz> {
  const { store, origins, serveWww } = opts
  const kv: AuthzKv = opts.kv ?? memoryKv()
  const user = opts.user ?? OWNER
  const userId = b64u.enc(te.encode(user))
  const rpIds = [...new Set(origins.map((o) => new URL(o).hostname))]
  const rpHashes = await Promise.all(rpIds.map((r) => sha256(te.encode(r))))
  const capSecret = await capSecretOf(kv)
  const objects = createObjects(store, capKeyOf(capSecret, store.label))
  let creds: Record<string, Cred> | null = null
  let credsTail: Promise<unknown> = Promise.resolve()

  async function loadCreds(): Promise<Record<string, Cred>> {
    if (creds) return creds
    const r = await store.get(STATE_PATH)
    if (r.status === 404) { creds = {}; return creds }
    if (!r.ok) throw err(r.status, `state ${r.status}`)
    creds = await r.json() as Record<string, Cred>
    return creds
  }
  // Credential writes run one at a time on a copy of the state; the copy becomes the state once the store holds it.
  // A write the store refuses leaves nothing behind: a revocation that did not land is still listed, and a retry works.
  function withCreds<T>(fn: (all: Record<string, Cred>) => T): Promise<T> {
    const run = credsTail.then(async () => {
      const next = structuredClone(await loadCreds())
      const out = fn(next)
      await store.put(STATE_PATH, te.encode(JSON.stringify(next)))
      creds = next
      return out
    })
    credsTail = run.then(() => {}, () => {})
    return run
  }

  // 1h. Devices mint fresh tokens from their biometry-gated device code (POST /recover).
  // A token dies with its credential or its revision: revocation and rotation are immediate.
  function newSession(cred: string, rev: number): string {
    const payload = `${cred}\n${rev}\n${Date.now() + 3600_000}`
    const mac = createHmac("sha256", capSecret).update(payload).digest("base64url")
    return `${b64u.enc(te.encode(payload))}.${mac}`
  }
  async function session(req: Request): Promise<{ cred: string; rev: number }> {
    const token = req.headers.get("authorization")?.replace(/^Bearer /, "") ?? ""
    const dot = token.lastIndexOf(".")
    if (dot < 1) throw err(401, "session required")
    const payload = new TextDecoder().decode(b64u.dec(token.slice(0, dot)))
    const mac = token.slice(dot + 1)
    const want = createHmac("sha256", capSecret).update(payload).digest("base64url")
    const a = Buffer.from(mac), b = Buffer.from(want)
    if (a.length !== b.length || !timingSafeEqual(a, b)) throw err(401, "session required")
    const [cred, revStr, expStr] = payload.split("\n")
    const rev = Number(revStr), exp = Number(expStr)
    if (!cred || !Number.isInteger(rev) || !(exp > Date.now())) throw err(401, "session required")
    const c = (await loadCreds())[cred]
    if (!c || (c.rev ?? 0) !== rev) throw err(401, "revoked")
    return { cred, rev }
  }
  async function shareOf(sid: string): Promise<Share> {
    if (!SHARE_ID.test(sid)) throw err(401, "session required")
    const r = await store.get(SHARE_PATH(sid))
    if (r.status === 404) throw err(404, "no such share")
    if (!r.ok) throw err(r.status, `share ${r.status}`)
    const s = await r.json() as Share
    if (s.exp && s.exp < Date.now()) throw err(410, "share expired")
    return s
  }
  // /sign scope: an owner session signs anything; `Authorization: Share <sid>` signs
  // GET on the share's ids, its manifest and the parts beside it (`share/<sid>.<name>`, sealed
  // under the same link key) only, and leaves an access trace in kv:
  // visits (manifest opens), reads (sign calls), last, devices (hashed ip+ua → last).
  type Scope = { allow(method: string, key: string): void; commit(): Promise<void> }
  async function signScope(req: Request): Promise<Scope> {
    const auth = req.headers.get("authorization") ?? ""
    if (!auth.startsWith("Share ")) { await session(req); return { allow() {}, async commit() {} } }
    const sid = auth.slice(6)
    const s = await shareOf(sid)
    const ids = new Set(s.ids)
    const part = new RegExp(`^share/${sid}\\.[a-z]+$`) // sid is 32 hex (shareOf)
    const st = (await kv.get<ShareStats>(`sh:${sid}`)) ?? { visits: 0, reads: 0, last: 0, devices: {} }
    const who = b64u.enc((await sha256(te.encode(`${req.headers.get("x-forwarded-for") ?? "local"}\n${req.headers.get("user-agent") ?? ""}`))).slice(0, 6)) // the proxy's word for the client (hosted: Caddy)
    let admit = false
    return {
      allow(method, key) {
        if (method !== "GET" || !(key === `share/${sid}` || part.test(key) || ids.has(key))) throw err(403, "outside share")
        if (key !== `share/${sid}`) return
        if (s.uses && !s.seen?.includes(who)) {
          if ((s.seen?.length ?? 0) >= s.uses) throw err(410, "share used up")
          admit = true
        }
        st.visits++
      },
      async commit() {
        if (admit) await store.put(SHARE_PATH(sid), te.encode(JSON.stringify({ ...s, seen: [...(s.seen ?? []), who] })))
        st.reads++
        st.last = Date.now()
        st.devices[who] = st.last
        const seen = Object.entries(st.devices).sort((a, b) => b[1] - a[1]).slice(0, 64)
        st.devices = Object.fromEntries(seen)
        await kv.put(`sh:${sid}`, st)
      },
    }
  }
  async function checkClientData(raw: Uint8Array, type: string, wantChallenge: string): Promise<Uint8Array> {
    const cd = JSON.parse(new TextDecoder().decode(raw))
    const known = await kv.take<{ type: string; exp: number }>(`ch:${cd.challenge}`)
    if (cd.type !== type) throw err(400, `type ${cd.type}`)
    if (!known || known.type !== wantChallenge || known.exp < Date.now()) throw err(400, "unknown challenge")
    if (!origins.includes(cd.origin) && cd.origin !== ANDROID_ORIGIN) throw err(400, `origin ${cd.origin}`)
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
    await withCreds((all) => {
      if (challengeType === "create" && Object.keys(all).length) throw err(401, "already set up: enroll instead")
      all[id] = { pub: b64u.enc(ad.pub), envelope: body.envelope, label: body.label ?? "appareil", counter: ad.counter, at: Date.now() }
    })
    return id
  }

  async function fetch(req: Request): Promise<Response> {
    const url = new URL(req.url)
    const q = (k: string) => url.searchParams.get(k)
    const t0 = Date.now()
    const logReq = (status: number, extra = "") => {
      if (req.method === "GET" && (isPage(url.pathname) || url.pathname.startsWith("/vendor/") || /\.(js|css|html|svg)$/.test(url.pathname))) return
      const handle = req.headers.get("x-handle") // hosted: which drive, the path being the core's own
      console.log(`${new Date().toISOString()} ${req.method} ${handle ? `/${handle}` : ""}${url.pathname} -> ${status} (${Date.now() - t0}ms)${extra}`)
    }
    const shared = req.method === "OPTIONS" || (req.headers.get("authorization") ?? "").startsWith("Share ")
    const res: Response = await (async () => {
      try {
        if (req.method === "OPTIONS") return new Response(null, { status: 204 })
        if (url.pathname.startsWith("/o/")) return cors(await objects.fetch(req, url))
        if (req.method === "GET" && SHARE_ID.test(url.pathname.slice(3)) && url.pathname.startsWith("/s/")) {
          const page = await serveWww("/")
          if (page) return page
        }
        const known = wellKnown(req.method, url.pathname)
        if (known) return known
        switch (`${req.method} ${url.pathname}`) {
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
            await session(req)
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
            const ip = req.headers.get("x-forwarded-for") ?? "local"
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
            return Response.json({ challenge, rpId: rpIds[0], user: userId, name: user, ...(allowCredentials ? { allowCredentials } : {}) })
          }
          case "POST /register": {
            if (Object.keys(await loadCreds()).length) throw err(401, "already set up: enroll instead")
            const body = await req.json()
            const id = await register(body, "create")
            return Response.json({ ok: true, token: newSession(id, 0), store: store.info })
          }
          case "POST /enroll": {
            await session(req)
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
            await withCreds((all) => {
              const c = all[body.credId]
              if (!c) throw err(401, "revoked")
              c.counter = ad.counter
            })
            return Response.json({ token: newSession(body.credId, cred.rev ?? 0), envelope: cred.envelope ?? null, store: store.info })
          }
          case "POST /envelope": {
            const s = await session(req)
            const envelope = (await req.json()).envelope
            await withCreds((all) => {
              const c = all[s.cred]
              if (!c) throw err(401, "revoked")
              c.envelope = envelope
            })
            return Response.json({ ok: true })
          }
          case "GET /creds": {
            await session(req)
            const all = await loadCreds()
            return Response.json(Object.entries(all).map(([id, c]) => ({ id, label: c.label, at: c.at, hasEnvelope: !!c.envelope, passkey: !!c.pub, ...(c.for ? { for: c.for } : {}) })))
          }
          // Revoking a passkey takes its device codes along (`for`). Your own session's
          // credential cannot be deleted: rotate it through POST /recovery instead.
          case "DELETE /cred": {
            const s = await session(req)
            const id = q("id") ?? ""
            if (id === s.cred) throw err(409, "in use: rotate instead")
            await withCreds((all) => {
              if (!all[id]) throw err(404, "unknown credential")
              delete all[id]
              for (const [k, c] of Object.entries(all)) if (c.for === id) delete all[k]
            })
            return Response.json({ ok: true })
          }
          // A slot is created once; only the session that owns it may replace it, and exactly
          // one concurrent rotation wins (`rev` check under the lock). The winner gets a token
          // for the new revision; every other token of that slot is dead.
          case "POST /recovery": {
            const s = await session(req)
            const body = await req.json()
            if (!body.envelope || !body.proof) throw err(400, "envelope required")
            const id = body.label ? `code:${String(body.label).replace(/[^\w-]/g, "")}` : "recovery"
            let rev = 0
            await withCreds((all) => {
              const cur = all[id]
              if (cur && id !== s.cred) throw err(409, "recovery exists: revoke first")
              if (cur && (cur.rev ?? 0) !== s.rev) throw err(409, "rotated: unlock again")
              rev = cur ? (cur.rev ?? 0) + 1 : 0
              const link = body.for && all[body.for]?.pub ? { for: String(body.for) } : {} // a stale passkey id links nothing
              all[id] = { pub: "", envelope: body.envelope, proof: body.proof, label: body.label ?? "recovery", counter: 0, at: Date.now(), rev, ...link }
            })
            return Response.json({ ok: true, id, ...(id === s.cred ? { token: newSession(id, rev) } : {}) })
          }
          case "POST /recover": {
            const all = await loadCreds()
            const got = b64u.dec((await req.json()).proof ?? "")
            for (const [id, c] of Object.entries(all)) {
              if (!c.proof || !c.envelope) continue
              const want = b64u.dec(c.proof)
              if (got.length === want.length && timingSafeEqual(got, want)) {
                return Response.json({ token: newSession(id, c.rev ?? 0), envelope: c.envelope, store: store.info })
              }
            }
            throw err(401, "bad code")
          }
          case "GET /sign": {
            const scope = await signScope(req)
            const method = q("method") ?? "GET"
            if (method !== "GET" && method !== "PUT" && method !== "DELETE") throw err(400, "bad method")
            const p = checkPath(q("path"))
            const key = p.slice(1)
            scope.allow(method, key)
            const https = req.headers.get("x-forwarded-proto") === "https"
            const urlOut = store.sign ? store.sign(method as Method, key, https) : objects.mint(method as Method, key)
            await scope.commit()
            return Response.json({ url: urlOut })
          }
          // Batch presign: one round trip for a screenful of thumbs (the gallery
          // coalesces concurrent sign() calls). Same validation as GET /sign per item.
          case "POST /sign": {
            const scope = await signScope(req)
            const body = await req.json() as { items?: { method?: string; path?: string }[] }
            const items = Array.isArray(body?.items) ? body.items : []
            if (!items.length || items.length > 512) throw err(400, "1..512 items")
            const https = req.headers.get("x-forwarded-proto") === "https"
            const urls = items.map((it) => {
              const method = it?.method ?? "GET"
              if (method !== "GET" && method !== "PUT" && method !== "DELETE") throw err(400, "bad method")
              const key = checkPath(it?.path ?? null).slice(1)
              scope.allow(method, key)
              return store.sign ? store.sign(method as Method, key, https) : objects.mint(method as Method, key)
            })
            await scope.commit()
            return Response.json({ urls })
          }
          // Owner's view of one link: the ACL plus its access trace.
          case "GET /share": {
            await session(req)
            const sid = q("id") ?? ""
            if (!SHARE_ID.test(sid)) throw err(400, "bad share id")
            const r = await store.get(SHARE_PATH(sid))
            if (r.status === 404) throw err(404, "no such share")
            const s = await r.json() as Share
            const st = (await kv.get<ShareStats>(`sh:${sid}`)) ?? { visits: 0, reads: 0, last: 0, devices: {} }
            return Response.json({ ids: s.ids.length, exp: s.exp ?? null, uses: s.uses ?? null, used: s.seen?.length ?? 0, at: s.at, visits: st.visits, reads: st.reads, last: st.last, devices: Object.keys(st.devices).length, give: !!s.give, taken: s.taken ?? null })
          }
          // Share ACL: the owner names the object ids a link may read (o/<id>, t/<id>);
          // the sealed manifest share/<sid> is implied. Re-POST replaces the list and
          // keeps the devices already admitted, so editing a shared folder never re-arms a link,
          // and a give link stays one — handed over once, never re-armed either.
          case "POST /share": {
            await session(req)
            const body = await req.json() as { id?: string; ids?: unknown; exp?: unknown; uses?: unknown; give?: unknown }
            const sid = body.id ?? ""
            if (!SHARE_ID.test(sid)) throw err(400, "bad share id")
            if (!Array.isArray(body.ids)) throw err(400, "ids required")
            for (const k of body.ids) {
              if (typeof k !== "string" || !/^[ot]\//.test(k) || checkPath(`/${k}`).split("/").length !== 3) throw err(400, `bad id ${k}`)
            }
            if (body.uses != null && !(Number.isInteger(body.uses) && (body.uses as number) > 0)) throw err(400, "bad uses")
            const prevRes = await store.get(SHARE_PATH(sid))
            const prev = prevRes.ok ? await prevRes.json() as Share : null
            const share: Share = { ids: body.ids as string[], at: Date.now(), ...(body.exp ? { exp: Number(body.exp) } : {}) }
            if (body.uses) {
              share.uses = body.uses as number
              if (prev?.seen?.length) share.seen = prev.seen
            }
            if (body.give === true || prev?.give) share.give = true
            if (prev?.taken) share.taken = prev.taken
            await store.put(SHARE_PATH(sid), te.encode(JSON.stringify(share)))
            return Response.json({ ok: true })
          }
          case "DELETE /share": {
            await session(req)
            const sid = q("id") ?? ""
            if (!SHARE_ID.test(sid)) throw err(400, "bad share id")
            await store.delete(SHARE_PATH(sid))
            await kv.delete(`sh:${sid}`)
            return Response.json({ ok: true })
          }
          case "GET /ls": {
            await session(req)
            return Response.json(await listing(store, q("prefix") ?? "/", q("after"))) // `after`: the journal delta, keys strictly beyond it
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
        return fail(e)
      }
    })()
    logReq(res.status)
    return shared ? cors(res) : res
  }
  return { fetch, session }
}
