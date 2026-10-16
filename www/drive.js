if (typeof localStorage === "undefined") {
  const m = new Map()
  const s = {
    getItem: (k) => (m.has(k) ? m.get(k) : null),
    setItem: (k, v) => { m.set(String(k), String(v)) },
    removeItem: (k) => { m.delete(String(k)) },
  }
  globalThis.localStorage = new Proxy(s, {
    get: (t, p) => (p in t ? t[p] : m.get(p)),
    set: (t, p, v) => { t.setItem(p, v); return true },
  })
}

// Authorizer client: passkey (PRF) → master key → DRV1 + store.
// S3: presigned URLs. fs: same-origin /o/. webdav: the shells' store bridge, or /o/.
//
// Substrate sections (§), coupled ONLY through token/mk/storeInfo:
//   § session, § passkey ceremonies, § recovery — produce token + mk
//   § store — sign/xfer/ls/get/put, native bridges     (needs token, storeInfo)
//   § journal + index — append-only truth + compaction (needs store + DRV1)
//   § DRV1 — pure E2EE, reads only mk; the wire format is reimplemented by
//     DriveCrypto.swift / DriveCrypto.kt / tools/meta-push.ts — keep in sync.

const b64u = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""),
  dec: (s) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)),
}
function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}
const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("")
const today = () => new Date().toISOString().slice(0, 10) // the day a snapshot (x/<day>) and maintAt are named by

function abortable(promise, signal) {
  if (!signal) return promise
  return new Promise((resolve, reject) => {
    let settled = false
    const finish = (fn) => { if (settled) return; settled = true; signal.removeEventListener("abort", abort); fn() }
    const abort = () => finish(() => reject(signal.reason))
    signal.addEventListener("abort", abort, { once: true })
    if (signal.aborted) abort()
    else Promise.resolve(promise).then((v) => finish(() => resolve(v)), (e) => finish(() => reject(e)))
  })
}

function rangeDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { signal?.removeEventListener("abort", abort); resolve() }, ms)
    const abort = () => {
      clearTimeout(timer)
      signal.removeEventListener("abort", abort)
      reject(signal.reason)
    }
    signal?.addEventListener("abort", abort, { once: true })
    if (signal?.aborted) abort()
  })
}

const PRF_SALT = () => crypto.subtle.digest("SHA-256", new TextEncoder().encode("drive/mk#v1"))
async function wrapKeyFromPrf(prf) {
  const k = await crypto.subtle.importKey("raw", prf, "HKDF", false, ["deriveKey"])
  return crypto.subtle.deriveKey(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode("drive-envelope") },
    k, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"],
  )
}
// 32 bytes derived from a secret for a given info (independent across infos).
async function hkdfBits(secret, info) {
  const k = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"])
  return new Uint8Array(await crypto.subtle.deriveBits({ name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode(info) }, k, 256))
}
export async function gzip(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))
  return new Uint8Array(await new Response(s).arrayBuffer())
}
export async function gunzip(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))
  return new Uint8Array(await new Response(s).arrayBuffer())
}
// The one way a size and an age are said, on the page, its apps and the CLI. The worker's reports page and
// fleet.html cannot import this file and repeat the same two rules.
export function pretty(n) {
  if (n == null) return "—"
  if (n < 1024) return `${n} B`
  const [d, unit] = n < 2 ** 20 ? [2 ** 10, "KB"] : n < 2 ** 30 ? [2 ** 20, "MB"] : n < 2 ** 40 ? [2 ** 30, "GB"] : [2 ** 40, "TB"]
  return `${(n / d).toFixed(1)} ${unit}`
}
export function ago(t) {
  const m = Math.round((Date.now() - t) / 60000)
  return m < 2 ? "just now" : m < 60 ? `${m} min ago` : m < 2880 ? `${Math.round(m / 60)} h ago` : `${Math.round(m / 1440)} d ago`
}
const json = { enc: (v) => new TextEncoder().encode(JSON.stringify(v)), dec: (b) => JSON.parse(new TextDecoder().decode(b)) }
// Every shell bridge answers through one global: the shell calls `__driveNativeDone(id, json, err)` and the promise
// `native` registered under that id settles. A send that throws (an op this shell lacks) rejects and is forgotten.
const calls = new Map()
let callSeq = 0
globalThis.__driveNativeDone = (id, okJson, err) => {
  const c = calls.get(id)
  if (!c) return
  calls.delete(id)
  if (err) return c.rej(new Error(err))
  try { c.res(okJson == null || okJson === "" ? null : JSON.parse(okJson)) } catch (e) { c.rej(e) }
}
function native(send) {
  return new Promise((res, rej) => {
    const id = String(++callSeq)
    calls.set(id, { res, rej })
    try { send(id) } catch (e) { calls.delete(id); rej(e) }
  })
}
// Bounded parallelism over store calls (the DO serializes; 8 in flight hides the RTT).
async function each(list, fn, n = 8) {
  for (let i = 0; i < list.length; i += n) await Promise.all(list.slice(i, i + n).map((x, j) => fn(x, i + j)))
}
// Streaming SHA-256: WebCrypto digests whole buffers only, and a video never is one. `h` on a
// put record = sha-256 of the plaintext (b64u), the identity of the bytes inside the encrypted
// index — dedup without the provider learning anything. Standard, so `shasum -a 256` agrees.
const SHA_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5, 0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da, 0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85, 0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3, 0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
])
export function sha256() {
  const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19])
  const W = new Uint32Array(64), block = new Uint8Array(64)
  let fill = 0, total = 0
  const rotr = (x, n) => (x >>> n) | (x << (32 - n))
  const compress = (b, o) => {
    for (let i = 0; i < 16; i++, o += 4) W[i] = (b[o] << 24) | (b[o + 1] << 16) | (b[o + 2] << 8) | b[o + 3]
    for (let i = 16; i < 64; i++) {
      const s0 = rotr(W[i - 15], 7) ^ rotr(W[i - 15], 18) ^ (W[i - 15] >>> 3)
      const s1 = rotr(W[i - 2], 17) ^ rotr(W[i - 2], 19) ^ (W[i - 2] >>> 10)
      W[i] = W[i - 16] + s0 + W[i - 7] + s1
    }
    let [a, b2, c, d, e, f, g, h] = H
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) + ((e & f) ^ (~e & g)) + SHA_K[i] + W[i]) | 0
      const t2 = ((rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) + ((a & b2) ^ (a & c) ^ (b2 & c))) | 0
      h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b2; b2 = a; a = (t1 + t2) | 0
    }
    H[0] += a; H[1] += b2; H[2] += c; H[3] += d; H[4] += e; H[5] += f; H[6] += g; H[7] += h
  }
  return {
    update(bytes) {
      total += bytes.length
      let o = 0
      if (fill) {
        const n = Math.min(64 - fill, bytes.length)
        block.set(bytes.subarray(0, n), fill)
        fill += n
        o = n
        if (fill < 64) return
        compress(block, 0)
        fill = 0
      }
      for (; o + 64 <= bytes.length; o += 64) compress(bytes, o)
      if (o < bytes.length) { block.set(bytes.subarray(o)); fill = bytes.length - o }
    },
    digest() {
      block[fill++] = 0x80
      if (fill > 56) { block.fill(0, fill); compress(block, 0); fill = 0 }
      block.fill(0, fill, 56)
      const bits = total * 8
      const dv = new DataView(block.buffer)
      dv.setUint32(56, Math.floor(bits / 0x100000000))
      dv.setUint32(60, bits % 0x100000000)
      compress(block, 0)
      const out = new Uint8Array(32)
      for (let i = 0; i < 8; i++) new DataView(out.buffer).setUint32(i * 4, H[i])
      return b64u.enc(out)
    },
  }
}
// The app may live under a path (`<base href="/vbrajon/">` set by a host): every authorizer
// call and every per-account browser key carries it, so accounts share an origin safely.
export const BASE = typeof document !== "undefined" ? new URL(document.baseURI).pathname.replace(/\/$/, "") : ""
const K = (k) => (BASE ? `${k}@${BASE}` : k)
try { sessionStorage.removeItem(K("driveSession")) } catch {} // pre-RAM-only sessions: a master key a tab restore would bring back

export const drive = {
  token: null,
  mk: null, // Uint8Array(32) — RAM only; on disk it exists solely inside envelopes (server, `driveLocal`), never on the network
  storeInfo: null, // {kind:"s3"|"fs"} | {kind:"webdav", url, user, pass}
  link: null, // reader of one share link: { sid, key, name, files } — no token, no mk
  origin: BASE, // authorizer origin; the page's own base, a mounted share's reader points at its host

  // ---- session ----
  // Nothing goes out while the network is known dead (a fetch that died) or the authorizer asked for air (429/500/503):
  // callers get a 503 and try again on `online` or when the backoff lapses. navigator.onLine is no proof either way:
  // an iOS web view said false for hours while its thumbnails loaded, and every request waited on a network that was there.
  paused() { return this._pauseUntil > Date.now() },
  _backoff() {
    this._pauseMs = Math.min(60_000, (this._pauseMs || 400) * 2)
    this._pauseUntil = Date.now() + this._pauseMs
  },
  async api(path, opts = {}, fresh = false) {
    opts.signal?.throwIfAborted()
    if (!fresh && this.paused()) throw Object.assign(new Error("offline"), { status: 503 })
    if (this._remint && !fresh) await abortable(this._remint.catch(() => {}), opts.signal) // share the re-mint, not its cancellation
    const auth = this.token ? `Bearer ${this.token}` : this.link ? `Share ${this.link.sid}` : null
    const opened = !!(this.token || this._remint) // as the request goes out: a 401 to one sent before the session was in (a page painting ahead of its unlock) is not the session dying
    const headers = { ...(auth ? { authorization: auth } : {}), ...(typeof opts.body === "string" ? { "content-type": "application/json" } : {}) }
    let r
    // A busy box behind the worker answers 503 for a moment (a listing, a signature): a read is asked once more
    // after a breath before it is an error — a command with no later, a page mid-boot, need not fail on one.
    for (let tries = 0; ; tries++) {
      try { r = await fetch(this.origin + path, { ...opts, headers }) }
      catch (e) { opts.signal?.throwIfAborted(); this._backoff(); throw Object.assign(new Error("offline"), { status: 503 }) }
      if ((r.status === 429 || r.status === 503) && tries < 2 && (opts.method ?? "GET") === "GET") { await r.body?.cancel(); await abortable(new Promise((ok) => setTimeout(ok, 1500 * (tries + 1))), opts.signal); continue }
      break
    }
    const j = await r.json().catch(() => null)
    opts.signal?.throwIfAborted()
    if (r.ok) this._pauseMs = 0
    else if (r.status === 429 || r.status === 500 || r.status === 503) this._backoff()
    if (!r.ok) {
      if (r.status === 401 && opened) {
        // Shell: the hour token expired. The device code re-mints one silently, as the File Provider does; the
        // user met Face ID once at launch, not once an hour. A revoked code falls through to the lock.
        if (this._deviceCode && !fresh) {
          try { await abortable(this.remint(), opts.signal); return await this.api(path, opts, true) }
          catch (e) { opts.signal?.throwIfAborted() }
        }
        this.lock()
        if (j?.error === "revoked") await this.forget()
        try { window.dispatchEvent(new Event("drive-lock")) } catch {}
      }
      throw Object.assign(new Error(`${path}: ${j?.error ?? r.status}`), { status: r.status })
    }
    return j
  },
  remint() {
    return (this._remint ??= (async () => {
      const code = this._deviceCode
      this.token = null // recover adopts the token only when none is held
      try { await this.recover(code) } catch (e) { if (e?.status === 401) this._deviceCode = null; throw e } finally { this._remint = null } // a dead network keeps the code: `wake` asks again
    })())
  },
  adoptStore(info) { if (info) this.storeInfo = info },
  lock() { this.token = this.mk = this.storeInfo = this._keys = this._hk = null; this._viaNative = false; this._caps = null; this._pauseUntil = 0; this._pauseMs = 0 },
  // Revoked: this device's credential is gone. Nothing cached here may outlive it —
  // the local envelope, index, thumbs, vectors, and the shell's Keychain device code.
  async forget() {
    try { for (const k of Object.keys(localStorage)) if (k.startsWith("drive") && k !== "driveDeviceId" && k.endsWith(BASE ? `@${BASE}` : "")) localStorage.removeItem(k) } catch {} // the device id is no secret, and stays: a re-enrolment updates this row rather than adding one
    try { for (const k of await caches.keys()) if (k.startsWith("drv-")) await caches.delete(k) } catch {}
    try { const dir = await navigator.storage.getDirectory(); for await (const name of dir.keys()) if (name.startsWith("drv-") || name.startsWith("index-")) await dir.removeEntry(name, { recursive: true }) } catch {} // the sealed stores (index, thumbs, seek) per account; index-*: one build's home for the boot index
    this._dirs.clear()
    if (this.hasFiles()) await this.nativeCall("sessionForget").catch(() => {})
  },
  async fingerprint() {
    const secret = this.mk ?? this.link?.key
    return secret ? hex((await crypto.subtle.digest("SHA-256", secret)).slice(0, 8)) : null
  },

  // ---- passkey ceremonies ----
  // WebView has no WebAuthn: shells expose a native bridge
  // (CredentialManager / ASAuthorization) speaking the same WebAuthn JSON. Protocol,
  // envelopes and crypto stay HERE — one crypto implementation.
  nativeKind() { return window.DriveShell?.webauthnCreate ? "android" : window.webkit?.messageHandlers?.webauthn ? "ios" : null },
  nativeCeremony(kind, options) {
    const json = JSON.stringify(options)
    return native((id) => {
      if (this.nativeKind() === "android") window.DriveShell[kind === "create" ? "webauthnCreate" : "webauthnGet"](json, id)
      else window.webkit.messageHandlers.webauthn.postMessage({ kind, json, id })
    })
  },
  // WebAuthn JSON (b64url fields) -> ArrayBuffer object, like navigator.credentials.
  credFromJSON(j) {
    return {
      rawId: b64u.dec(j.rawId).buffer,
      response: Object.fromEntries(Object.entries(j.response ?? {}).map(([k, v]) => [k, typeof v === "string" ? b64u.dec(v).buffer : v])),
      getClientExtensionResults: () => {
        const prf = j.clientExtensionResults?.prf
        const first = prf?.results?.first
        return prf ? { prf: { enabled: prf.enabled ?? !!first, ...(first ? { results: { first: b64u.dec(first).buffer } } : {}) } } : {}
      },
    }
  },
  // The wrap key is the passkey's PRF output and nothing else: 32 bytes the authenticator derives
  // from its private key and a fixed salt, handed over only after Face ID / Touch ID. No PRF, no drive —
  // a passkey that only signs would leave the wrap key on the disk beside the envelope it opens.
  prfFrom(cred) {
    const ext = cred?.getClientExtensionResults?.() || {}
    const first = ext.prf?.results?.first ?? ext.prf?.first
    if (!first) return null
    const u8 = new Uint8Array(first)
    return u8.length ? u8 : null
  },
  noPrf() { return Object.assign(new Error("This passkey cannot open a drive: it has no PRF. Use Safari 18, Chrome 116 or newer with a platform passkey."), { noPrf: true }) },
  // This device's passkey for this account; the local envelope below is sealed to its PRF.
  credId() { try { return localStorage.getItem(K("driveCredId")) || null } catch { return null } },
  adoptCred(cred) {
    try {
      localStorage.setItem(K("driveCredId"), b64u.enc(new Uint8Array(cred.rawId)))
      for (const k of Object.keys(localStorage)) if (k.startsWith("driveWrap:")) localStorage.removeItem(k) // pre-PRF device secrets: a wrap key on the disk
    } catch {}
  },
  // The envelope of this device's passkey, kept here too: a reload or an offline start opens with
  // the passkey alone, and the disk holds the same ciphertext the server does.
  async cacheMk(prf) {
    if (!this.mk) return
    try { localStorage.setItem(K("driveLocal"), await this.sealMK(prf)) } catch {}
  },
  async loadCachedMk(prf) {
    let env = null
    try { env = localStorage.getItem(K("driveLocal")) } catch {}
    if (!env) return null
    try { return await this.unwrapMK(env, prf) } catch { return null }
  },
  // Assertion: prove possession (signed challenge) AND evaluate PRF. Offline, the challenge is local —
  // nobody verifies the signature, the PRF is what opens the local envelope.
  async assert(credId) {
    let challenge, listed
    try { ({ challenge, allowCredentials: listed } = await this.api(`/challenge?type=get`)) }
    catch (e) {
      if (e.status !== 503 || !this.credId()) throw e
      challenge = b64u.enc(crypto.getRandomValues(new Uint8Array(32)))
      listed = [this.credId()]
    }
    const salt = new Uint8Array(await PRF_SALT())
    const ids = credId ? [credId] : (listed || [])
    const allow = ids.map((id) => ({ type: "public-key", id: this.nativeKind() ? id : b64u.dec(id) }))
    const cred = this.nativeKind()
      ? this.credFromJSON(await this.nativeCeremony("get", {
          challenge, rpId: location.hostname, userVerification: "required",
          ...(allow.length ? { allowCredentials: allow } : {}),
          extensions: { prf: { eval: { first: b64u.enc(salt) } } },
        }))
      : await navigator.credentials.get({ publicKey: {
          challenge: b64u.dec(challenge), rpId: location.hostname, userVerification: "required",
          ...(allow.length ? { allowCredentials: allow } : {}),
          extensions: { prf: { eval: { first: salt } } },
        } })
    const prf = this.prfFrom(cred)
    if (!prf) throw this.noPrf()
    return { cred, prf }
  },
  // Creation evaluates the PRF where the authenticator allows it; elsewhere one assertion right
  // after fetches it. Either way the caller holds an attestation and a PRF, or nothing.
  async createCredential(type) {
    const { challenge, user, name = "drive" } = await this.api(`/challenge?type=${type}`)
    const salt = new Uint8Array(await PRF_SALT())
    const cred = this.nativeKind()
      ? this.credFromJSON(await this.nativeCeremony("create", {
          challenge, rp: { id: location.hostname, name: "Past" },
          user: { id: user, name, displayName: name },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          extensions: { prf: { eval: { first: b64u.enc(salt) } } },
        }))
      : await navigator.credentials.create({ publicKey: {
          challenge: b64u.dec(challenge), rp: { id: location.hostname, name: "Past" },
          user: { id: b64u.dec(user), name, displayName: name },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          extensions: { prf: { eval: { first: salt } } },
        } })
    if (!cred?.getClientExtensionResults?.()?.prf?.enabled) throw this.noPrf()
    const prf = this.prfFrom(cred) ?? (await this.assert(b64u.enc(new Uint8Array(cred.rawId)))).prf
    return { cred, prf }
  },
  credBody(cred, label) {
    return {
      label,
      credId: b64u.enc(cred.rawId),
      clientDataJSON: b64u.enc(cred.response.clientDataJSON),
      attestationObject: b64u.enc(cred.response.attestationObject),
    }
  },
  async unwrapMK(envelope, prf) {
    const env = b64u.dec(envelope)
    const wk = await wrapKeyFromPrf(prf)
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: env.slice(0, 12) }, wk, env.slice(12)))
  },
  async registerWith(cred, prf, label) {
    this.adoptCred(cred)
    const reg = await this.api("/register", { method: "POST", body: JSON.stringify(this.credBody(cred, label)) })
    this.token = reg.token
    this.adoptStore(reg.store)
    this.mk = crypto.getRandomValues(new Uint8Array(32))
    await this.sealCurrent(prf)
  },
  async enrollWith(cred, prf, label) {
    if (!this.mk) throw new Error("locked")
    this.adoptCred(cred)
    await this.api("/enroll", { method: "POST", body: JSON.stringify({
      ...this.credBody(cred, label),
      envelope: await this.sealMK(prf),
    }) })
    await this.cacheMk(prf)
  },
  async sealMK(prf) {
    const wk = await wrapKeyFromPrf(prf)
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, wk, this.mk))
    return b64u.enc(concat(iv, ct))
  },

  // Passkey → PRF → MK. Online: the signature buys a token and the server's envelope for this passkey.
  // Offline (503 from `api`): no token, the local envelope. A server envelope the PRF does not open
  // (sealed under an older scheme, or none yet) means the recovery code, then `sealCurrent` heals it.
  async unlock() {
    const { cred, prf } = await this.assert(null)
    this.adoptCred(cred)
    let res = null
    try {
      res = await this.api("/login", { method: "POST", body: JSON.stringify({
        credId: b64u.enc(cred.rawId),
        clientDataJSON: b64u.enc(cred.response.clientDataJSON),
        authenticatorData: b64u.enc(cred.response.authenticatorData),
        signature: b64u.enc(cred.response.signature),
      }) })
      this.token = res.token
      this.adoptStore(res.store)
    } catch (e) { if (e.status !== 503) throw e }
    let mk = null
    if (res?.envelope) { try { mk = await this.unwrapMK(res.envelope, prf) } catch {} }
    const heal = res && !mk // the server holds no envelope for this passkey, or one under an older scheme
    if (!mk) mk = await this.loadCachedMk(prf)
    if (!mk) throw Object.assign(new Error(res ? "recovery required" : "offline"), res ? { needRecovery: true, cred, prf } : { status: 503 })
    this.mk = mk
    if (heal) await this.sealCurrent(prf)
    else await this.cacheMk(prf)
  },
  // This passkey's envelope, server and disk.
  async sealCurrent(prf) {
    if (!this.mk) throw new Error("locked")
    await this.api("/envelope", { method: "POST", body: JSON.stringify({ envelope: await this.sealMK(prf) }) })
    await this.cacheMk(prf)
  },

  async enroll(label) {
    const { cred, prf } = await this.createCredential("enroll")
    await this.enrollWith(cred, prf, label)
  },

  async creds() { return this.api("/creds") },
  async revoke(id) { return this.api(`/cred?id=${encodeURIComponent(id)}`, { method: "DELETE" }) },

  // ---- recovery code: one more envelope, carried by a paper code (128 bits) ----
  normalizeCode(s) {
    const c = s.toLowerCase().replace(/[^0-9a-f]/g, "")
    if (c.length !== 32) throw new Error("code: 32 hex characters expected")
    return c
  },
  // Machine-generated (never chosen), shown once, never stored or sent back.
  // `forCred` ties a device code to the passkey that provisioned it. Replacing the slot
  // this session was minted from rotates it: the server answers with a token for the new revision.
  async makeRecovery(label, forCred) {
    if (!this.mk) throw new Error("locked")
    const code = hex(crypto.getRandomValues(new Uint8Array(16)))
    const material = new TextEncoder().encode(code)
    const res = await this.api("/recovery", { method: "POST", body: JSON.stringify({
      envelope: await this.sealMK(material),
      proof: b64u.enc(await hkdfBits(material, "drive-recovery-proof")),
      ...(label ? { label } : {}),
      ...(forCred ? { for: forCred } : {}),
    }) })
    if (res.token) this.token = res.token
    return code.match(/.{4}/g).join("-")
  },
  async recover(codeInput) {
    const material = new TextEncoder().encode(this.normalizeCode(codeInput))
    const res = await this.api("/recover", { method: "POST", body: JSON.stringify({ proof: b64u.enc(await hkdfBits(material, "drive-recovery-proof")) }) }, true) // `fresh`: never waits on the re-mint it serves
    const env = b64u.dec(res.envelope)
    const wk = await wrapKeyFromPrf(material)
    this.mk = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: env.slice(0, 12) }, wk, env.slice(12)))
    if (!this.token) {
      this.token = res.token
      this.adoptStore(res.store)
    }
  },
  // Coalesce concurrent sign() calls into one POST /sign (a whole gallery = 1 RTT, 1 Durable
  // Object request). 512 is what the authorizer accepts per call; a cap lives CAP_MS (5 min),
  // so minting further ahead than a slice can be consumed would only mint expired URLs.
  // AbortSignal must not ride the sign request: canceling a video would abort unrelated thumbs.
  // The cap is reused until `e=` (5 min): a range read does not re-mint.
  sign(method, path) {
    return new Promise((resolve, reject) => {
      const q = this._signQ ??= { items: [], jobs: [] }
      q.items.push({ method, path })
      q.jobs.push({ resolve, reject })
      if (q.items.length === 1) setTimeout(() => this._signFlush(), 0)
      else if (q.items.length >= 512) this._signFlush()
    })
  },
  async _signOne(method, path) { return (await this.api(`/sign?method=${method}&path=${encodeURIComponent(path)}`)).url },
  _capKey(method, path) { return `${method} ${path}` },
  _capDrop(method, path) { this._caps?.delete(this._capKey(method, path)) },
  async url(method, path) {
    const hit = this._caps?.get(this._capKey(method, path))
    if (hit && hit.exp - 15_000 > Date.now()) return hit.url
    const u = await this.sign(method, path)
    const abs = u.startsWith("/") ? this.origin + u : u
    const e = Number(new URL(abs, "https://local.invalid").searchParams.get("e"))
    ;(this._caps ??= new Map()).set(this._capKey(method, path), { url: abs, exp: Number.isFinite(e) ? e : Date.now() + 240_000 })
    return abs
  },
  async _signFlush() {
    const q = this._signQ
    if (!q) return
    this._signQ = null
    try {
      if (q.items.length === 1) {
        q.jobs[0].resolve(await this._signOne(q.items[0].method, q.items[0].path))
        return
      }
      const { urls } = await this.api("/sign", { method: "POST", body: JSON.stringify({ items: q.items }) })
      q.jobs.forEach((j, i) => j.resolve(urls[i]))
    } catch (e) {
      if (e?.status !== 404) { for (const j of q.jobs) j.reject(e); return }
      q.jobs.forEach((j, i) => this._signOne(q.items[i].method, q.items[i].path).then(j.resolve, j.reject))
    }
  },
  nativeStore() {
    return this.storeInfo?.kind === "webdav" && typeof window !== "undefined" && !!(window.DriveShell?.store || window.webkit?.messageHandlers?.store)
  },
  hasFiles() { return typeof window !== "undefined" && !!(window.DriveShell?.filesOp || window.webkit?.messageHandlers?.files) },
  hasPhotos() { return typeof window !== "undefined" && !!(window.DriveShell?.photosList || window.webkit?.messageHandlers?.photos) },
  photosCall(op, payload) {
    const json = JSON.stringify(payload ?? null)
    return native((id) => {
      if (window.DriveShell?.photosList) window.DriveShell[op](json, id)
      else if (window.webkit?.messageHandlers?.photos) window.webkit.messageHandlers.photos.postMessage({ op, payload: json, id })
      else throw new Error("no native photos bridge")
    })
  },
  b64enc(body) {
    let s = ""
    for (let i = 0; i < body.length; i += 32768) s += String.fromCharCode(...body.subarray(i, i + 32768))
    return btoa(s)
  },
  // Into an array sized once: Uint8Array.from(string, fn) first lists every byte as a JS number, and a search index
  // (80 MB at 21k photos) took the heap past 1.4 GB — the "Aw, Snap!" (V8 OOM, invalid array length) and the iPhone's
  // lost web process on opening the search.
  b64dec(s) { const bin = atob(s), out = new Uint8Array(bin.length); for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i); return out },
  nativeCall(op, payload) {
    const json = JSON.stringify(payload ?? null)
    return native((id) => {
      if (window.DriveShell?.filesOp) window.DriveShell.filesOp(op, json, id)
      else if (window.webkit?.messageHandlers?.files) window.webkit.messageHandlers.files.postMessage({ op, json, id })
      else throw new Error("no native files bridge")
    })
  },
  // Quick unlock: a machine recovery code per device ("device code"), never shown,
  // kept biometry-bound in the shell keychain. Its envelope stays on the disk too (like the passkey's,
  // `driveLocal`): Face ID opens the drive at once, offline or not, and the cached index paints before
  // the network says a word. POST /recover then buys the hour token — `_remint`, which every
  // authorizer call waits for (api); a revoked code answers 401 there and the lock follows.
  // Tied to this device's passkey (`for`): revoking either kills both.
  deviceCodeId() { return `code:device-${this.deviceId()}` },
  async nativeProvision() {
    if (!this.hasFiles() || !this.mk || this._viaNative) return
    const label = `device-${this.deviceId()}`
    await this.revoke(this.deviceCodeId()).catch((e) => { if (e?.status !== 404) throw e })
    const forCred = this.credId()
    const code = await this.makeRecovery(label, forCred)
    try { await this.nativeCall("sessionSave", { code }) }
    catch (e) { await this.revoke(this.deviceCodeId()).catch(() => {}); throw e }
    this._deviceCode = code
    await this.keepDeviceEnvelope(code)
  },
  async keepDeviceEnvelope(code) {
    try { localStorage.setItem(K("driveDevice"), await this.sealMK(new TextEncoder().encode(this.normalizeCode(code)))) } catch {}
  },
  async nativeUnlock() {
    if (!this.hasFiles()) return false
    let s
    try { s = await this.nativeCall("sessionUnlock") }
    catch (e) {
      if (/no session|no biometrics|unknown op/i.test(String(e?.message || ""))) return false
      throw e
    }
    if (!s?.code) return false
    let env = null
    try { env = localStorage.getItem(K("driveDevice")) } catch {}
    if (env) {
      try { this.mk = await this.unwrapMK(env, new TextEncoder().encode(this.normalizeCode(s.code))) } catch { env = null }
    }
    if (env) {
      this._viaNative = true
      this._deviceCode = s.code
      this.remint().catch((e) => { // the token, behind: an api call waits for it; offline, `wake` asks again
        if (e?.status === 401) { try { localStorage.removeItem(K("driveDevice")) } catch {} } // revoked (api locked the drive): the next unlock asks the server, which says so, then the passkey
      })
      return true
    }
    try {
      await this.recover(s.code)
      this._viaNative = true
      this._deviceCode = s.code
      await this.keepDeviceEnvelope(s.code)
      return true
    } catch (e) {
      if (e?.status === 401) return false // device code revoked: fall back to passkey, then re-provision
      throw e
    }
  },
  deviceId() {
    let id = localStorage.driveDeviceId
    if (!id) { id = this.randId(); try { localStorage.driveDeviceId = id } catch {} }
    return id
  },
  async storeBridge(payload, { signal } = {}) {
    signal?.throwIfAborted()
    const post = (id, body) => {
      const json = JSON.stringify(body)
      if (window.DriveShell?.store) window.DriveShell.store(json, id)
      else window.webkit.messageHandlers.store.postMessage({ json, id })
    }
    let abort = null
    try {
      return await native((id) => {
        // Aborted: the shell drops the request, the promise rejects now, and a late answer finds nobody.
        abort = () => { const c = calls.get(id); if (!c) return; calls.delete(id); try { post(id, { method: "CANCEL" }) } finally { c.rej(signal.reason) } }
        signal?.addEventListener("abort", abort, { once: true })
        post(id, payload)
      })
    } finally { signal?.removeEventListener("abort", abort) }
  },
  // The pump (Bun `/o/`, the hosted worker) carries a request body up to Cloudflare's 100 MB: a bigger object
  // goes up as parts under the same cap, `?part=n&of=N&size=S&psize=P`, and reads back as one (authz.ts).
  // S3 presigns and direct WebDAV take the whole body.
  PART: 64 * 1024 * 1024,
  async xfer(method, path, body) {
    if (this.nativeStore()) {
      const dav = this.storeInfo
      const r = await this.storeBridge({
        method, path: path.replace(/^\//, ""), url: dav.url, user: dav.user, pass: dav.pass,
        body: body ? this.b64enc(body instanceof Blob ? new Uint8Array(await body.arrayBuffer()) : body) : null,
      })
      const bin = r.body ? this.b64dec(r.body) : new Uint8Array()
      return { ok: r.status >= 200 && r.status < 300, status: r.status, arrayBuffer: async () => bin.buffer, entries: r.entries }
    }
    const send = async () => {
      const url = await this.url(method, path)
      const size = body instanceof Blob ? body.size : body?.byteLength ?? 0
      if (method !== "PUT" || size <= this.PART || !url.includes("?m=PUT&")) return fetch(url, { method, body })
      const of = Math.ceil(size / this.PART)
      let r
      for (let n = 1; n <= of; n++) {
        r = await fetch(`${url}&part=${n}&of=${of}&size=${size}&psize=${this.PART}`, { method, body: body.slice((n - 1) * this.PART, n * this.PART) })
        if (!r.ok) return r
      }
      return r
    }
    const r = await send()
    if (r.status !== 403) return r
    this._capDrop(method, path)
    return send()
  },
  async ls(prefix = "/", after = "") {
    if (this.nativeStore()) {
      const r = await this.xfer("LIST", prefix)
      const entries = r.entries ?? []
      return after ? entries.filter((o) => o.path > after) : entries
    }
    return this.api(`/ls?prefix=${encodeURIComponent(prefix)}${after ? `&after=${encodeURIComponent(after)}` : ""}`)
  },
  async rawGet(path) {
    const kept = path.startsWith("/o/") && await this.data.get(path)
    if (kept) return kept
    const r = await this.xfer("GET", path)
    if (!r.ok) throw Object.assign(new Error(`GET ${path}: ${r.status}`), { status: r.status })
    const bytes = new Uint8Array(await r.arrayBuffer())
    if (path.startsWith("/o/")) this.data.put(path, bytes).catch(() => {})
    return bytes
  },
  // ---- device caches ----
  // Nothing decrypted persists past RAM: every store holds DRV1 under the MK, bytes in, bytes out. Named by the MK
  // fingerprint: another account's stores are wiped at boot, a revocation wipes all. On OPFS, one file per key, not
  // the Cache API: WebKit opens an origin's cache storage by reading the record index of every store in it — 14k
  // thumbs, 10 s on an iPhone before the first tile — where a file is found by its name. Originals and the write
  // queue stay in the Cache API (drive.data, drive.queue): hundreds of records, not thousands.
  _dirs: new Map(), // name-fp → directory handle: a tile costs a file lookup, not a directory open and a hash
  async sealed(name) {
    let dir
    try {
      const full = `${name}-${await this.fingerprint()}`
      dir = await (this._dirs.get(full) ?? this._dirs.set(full, navigator.storage.getDirectory().then((root) => root.getDirectoryHandle(full, { create: true })).catch((e) => { this._dirs.delete(full); throw e })).get(full))
    } catch { return undefined }
    const drive = this
    const file = (key) => encodeURIComponent(key)
    const read = async (f) => new Uint8Array(await (await (await dir.getFileHandle(f)).getFile()).arrayBuffer())
    return {
      async match(key) {
        let sealed
        try { sealed = await read(file(key)) } catch { return null }
        try { return await drive.decrypt(sealed) } catch { dir.removeEntry(file(key)).catch(() => {}); return null } // another key
      },
      async put(key, bytes) {
        const w = await (await dir.getFileHandle(file(key), { create: true })).createWritable()
        try { await w.write(await drive.encrypt(bytes)); await w.close() } catch (e) { await w.abort().catch(() => {}); throw e }
      },
      async keys() { const out = []; for await (const f of dir.keys()) out.push(decodeURIComponent(f)); return out }, // what is held, in one call: a read per key would decrypt the lot
      // Bytes held, sealed, from the keys the caller has already listed — the directory is walked once. A small store
      // is sized exactly; a big one (thousands of thumbs) from a sample of SAMPLE entries — thumbs are alike, and the
      // figure is for a Settings row, not a ledger.
      async size(keys) {
        const SAMPLE = 200
        const pick = keys.length > SAMPLE * 10 ? keys.filter((_, i) => i % Math.ceil(keys.length / SAMPLE) === 0) : keys
        let n = 0
        for (const k of pick) n += (await (await dir.getFileHandle(file(k))).getFile()).size
        return Math.round(n * keys.length / Math.max(1, pick.length))
      },
      delete: (key) => dir.removeEntry(file(key)).catch(() => {}),
    }
  },
  // Originals read whole (viewer, download, share) stay on the device as fetched — ciphertext already, no
  // second seal — for the next open and for offline. Least recently used goes first once the origin nears
  // its quota; `keep` (the app's pinned object paths) never goes. Range reads (video, EXIF) never fill it:
  // a partial file is no file. The ledger (path → size, last use) is sealed like every other cache.
  data: {
    keep: new Set(),
    async cache() { try { return drive.mk ? await caches.open(`drv-data-${await drive.fingerprint()}`) : null } catch { return null } },
    async ledger(c) {
      try { return JSON.parse(new TextDecoder().decode(await drive.decrypt(new Uint8Array(await (await c.match("/ledger")).arrayBuffer())))) } catch { return {} }
    },
    async save(c, l) { await c.put("/ledger", new Response(await drive.encrypt(new TextEncoder().encode(JSON.stringify(l))))) },
    async get(path) {
      const c = await this.cache()
      const hit = c && await c.match(path).catch(() => null)
      if (!hit) return null
      const l = await this.ledger(c)
      if (l[path]) { l[path].at = Date.now(); this.save(c, l).catch(() => {}) }
      return new Uint8Array(await hit.arrayBuffer())
    },
    async put(path, bytes) {
      const c = await this.cache()
      if (!c) return
      await c.put(path, new Response(bytes))
      const l = await this.ledger(c)
      l[path] = { size: bytes.length, at: Date.now() }
      await this.save(c, l)
      await this.evict(c, l)
    },
    // Down to 80 % of the origin's quota, oldest first.
    async evict(c = null, l = null) {
      c ??= await this.cache()
      const est = await navigator.storage?.estimate?.().catch(() => null)
      if (!c || !est?.quota) return
      let over = est.usage - est.quota * 0.8
      if (over <= 0) return
      l ??= await this.ledger(c)
      for (const [path, e] of Object.entries(l).sort((a, b) => a[1].at - b[1].at)) {
        if (over <= 0) break
        if (this.keep.has(path)) continue
        await c.delete(path)
        delete l[path]
        over -= e.size
      }
      await this.save(c, l)
    },
    async drop(path) {
      const c = await this.cache()
      if (!c || !(await c.delete(path))) return
      const l = await this.ledger(c)
      delete l[path]
      await this.save(c, l)
    },
    async has(path) { const c = await this.cache(); return !!(c && await c.match(path)) },
  },
  async exists(path) {
    if (this.nativeStore()) {
      const dav = this.storeInfo
      const r = await this.storeBridge({
        method: "HEAD", path: path.replace(/^\//, ""), url: dav.url, user: dav.user, pass: dav.pass, body: null,
      })
      return r.status >= 200 && r.status < 300
    }
    const r = await fetch(await this.url("GET", path), { method: "GET" })
    try { return r.ok } finally { await r.body?.cancel() }
  },
  async get(path) {
    const mount = this.mounts[path.split("/")[2]]
    if (mount) return mount.get(path)
    if (!this.link) return this.decrypt(await this.rawGet(path))
    const key = this.linkKey(path) // absent key = no such object for this link, no round trip
    return this.decryptBody(await this.rawGet(path), key)
  },
  // Resolves to the object's raw file key (b64u). Offline the sealed bytes wait in the queue
  // (and an original lands in `data` so it opens meanwhile); `flush` uploads them in order.
  // No queue (Bun, a private window): the write's own error comes back, not "offline".
  // Bytes sealed for the store, and their raw file key: what `put` uploads, what a take hands the server (hosted/take.ts).
  async seal(plain, wrap = this.mk) {
    const ctx = await this.beginSeal(wrap)
    return { sealed: await this.sealAll(ctx, plain), key: ctx.key }
  },
  async put(path, plain, wrap = this.mk) {
    const { sealed, key } = await this.seal(plain, wrap)
    if (wrap !== this.mk) { const r = await this.xfer("PUT", path, sealed); if (!r.ok) throw new Error(`PUT ${path}: ${r.status}`); return key }
    let cause = null
    if (!this.paused()) {
      try {
        const r = await this.xfer("PUT", path, sealed)
        if (!r.ok) throw new Error(`PUT ${path}: ${r.status}`)
        return key
      } catch (e) { if (e.status !== 503 && !(e instanceof TypeError)) throw e; cause = e } // the link died under the write: keep it
    }
    await this.queue.add(path, sealed, cause)
    return key
  },
  // Writes made offline, as sealed bytes under their store path, replayed oldest first with objects
  // before the records that name them. The journal's timestamped keys settle the order against other
  // devices' writes: last write wins, as between two devices online. One item that fails stops the
  // pass; the next `flush` resumes there. Too big for the device (a tenth of what the origin has left)
  // is refused at once rather than evicting the originals kept offline.
  queue: {
    async cache() { try { return drive.mk ? await caches.open(`drv-queue-${await drive.fingerprint()}`) : null } catch { return null } },
    async add(path, sealed, cause = null) {
      const c = await this.cache()
      if (!c) throw cause ?? Object.assign(new Error("offline"), { status: 503 })
      const est = await navigator.storage?.estimate?.().catch(() => null)
      if (est?.quota && sealed.length > (est.quota - est.usage) * 0.1) throw new Error("Too big to keep for later: try again online")
      await c.put(path, new Response(sealed))
      if (path.startsWith("/o/")) await drive.data.put(path, sealed)
    },
    async size() { const c = await this.cache(); return c ? (await c.keys()).length : 0 },
    async flush() {
      const c = await this.cache()
      if (!c) return 0
      const paths = (await c.keys()).map((k) => new URL(k.url).pathname).sort((a, b) => (a.startsWith("/j/") - b.startsWith("/j/")) || (a < b ? -1 : 1))
      for (const path of paths) {
        const r = await drive.xfer("PUT", path, new Uint8Array(await (await c.match(path)).arrayBuffer()))
        if (!r.ok) throw new Error(`PUT ${path}: ${r.status}`)
        await c.delete(path)
      }
      return paths.length
    },
  },
  async putTemp(path, tmpId) {
    if (this.nativeStore()) {
      const dav = this.storeInfo
      const segs = path.replace(/^\//, "").split("/").map(encodeURIComponent).join("/")
      await this.nativeCall("tempPut", { id: tmpId, url: `${dav.url.replace(/\/$/, "")}/${segs}`, user: dav.user, pass: dav.pass })
      return
    }
    const url = await this.sign("PUT", path)
    await this.nativeCall("tempPut", { id: tmpId, url: url.startsWith("http") ? url : location.origin + this.origin + url })
  },
  // Resolves to { k: raw file key (b64u), h: sha-256 of the plaintext (b64u) }.
  async putReader(path, size, read) {
    const hash = sha256()
    const ctx = await this.beginSeal()
    const n = Math.max(1, Math.ceil(size / this.CHUNK) || 1)
    if (this.hasFiles()) {
      const tmp = await this.nativeCall("tempCreate")
      const id = tmp.id
      try {
        await this.nativeCall("tempAppend", { id, body: this.b64enc(ctx.header) })
        let o = 0
        for (let i = 0; i < n; i++) {
          const want = size === 0 ? 0 : Math.min(this.CHUNK, size - o)
          const plain = want ? await read(o, want) : new Uint8Array()
          hash.update(plain)
          o += plain.length
          await this.nativeCall("tempAppend", { id, body: this.b64enc(await this.sealChunk(ctx, plain, i === n - 1)) })
        }
        await this.putTemp(path, id)
      } finally {
        await this.nativeCall("tempRm", { id }).catch(() => {})
      }
      return { k: ctx.key, h: hash.digest() }
    }
    const parts = [ctx.header]
    let o = 0
    for (let i = 0; i < n; i++) {
      const want = size === 0 ? 0 : Math.min(this.CHUNK, size - o)
      const plain = want ? await read(o, want) : new Uint8Array()
      hash.update(plain)
      o += plain.length
      parts.push(await this.sealChunk(ctx, plain, i === n - 1))
    }
    const sealed = concat(...parts)
    const r = await this.xfer("PUT", path, sealed)
    if (!r.ok) throw new Error(`PUT ${path}: ${r.status}`)
    return { k: ctx.key, h: hash.digest() }
  },
  async rm(path) {
    const r = await this.xfer("DELETE", path)
    if (!r.ok && r.status !== 404) throw new Error(`DELETE ${path}: ${r.status}`)
    if (path.startsWith("/o/")) this.data.drop(path).catch(() => {})
  },
  // `flags`: page-side state the shell's background tasks honour (seek: the photo-search opt-in).
  async publishDisk(entries, tomb = {}, flags = {}) {
    if (!this.hasFiles() || !this.mk) return
    await this.nativeCall("publishDisk", {
      mk: b64u.enc(this.mk), token: this.token, store: this.storeInfo,
      origin: location.origin + BASE, device: this.deviceId(), entries, tomb, ...flags,
      ...(this._deviceCode ? { code: this._deviceCode } : {}), // File Provider re-mints 1h tokens on 401
    })
  },


  // ---- journal + index: journal (j/) is truth — one small encrypted file per mutation,
  // random names so writers never collide; index (.index) is a compacted cache, rebuilt
  // by replaying the journal. An entry names its bytes: object o/<e.o>, thumb t/<e.o>.
  // Several entries may name one object (an album, a copy, the same photo under two names):
  // `h` finds the twin, the new entry reuses its `o`, nothing is uploaded. An object dies
  // when no entry or trash item names it (maintain).
  // Drive state = { entries, tomb, shares, trash, devices }:
  //   entries  id → { path, o, size, mtime, h?, ph?, k?, tk?, by? } — h: sha-256 of the bytes (b64u), by: the device id that put it
  //   tomb     path → deleted-at ms; mirrors (backup, folder sync) never resurrect these
  //   shares   sid → share record, follow:<sid> → follow record
  //   trash    id → entry + { at }: rm'd or superseded, restorable for RETENTION (objects stay put) unless purged
  //   devices  id → { model, cred?, name?, seen }: every device that ever wrote, its passkey, the name the owner gave it,
  //            the ms of its last put. `by` on a put is this id: stable across renames, unique without coordination.
  RETENTION: 30 * 864e5,
  // The journal is kept whole for a week: Activity reads it, and a moment within these days is exact. Before that a
  // day's snapshot stands for the day — history is by the day there — and the records under it go: an import leaves
  // tens of thousands, and every listing of j/ carries them until they do.
  JOURNAL_DAYS: 7,
  // One more name for the same bytes: a put reusing another entry's object, keys, thumb and EXIF — not its `aka`,
  // the export's other names for that entry, which are the entry's and not the object's.
  linkRec(src, path, mtime = src.mtime) {
    const { op, id, at, path: _p, mtime: _m, aka: _a, ...fields } = src
    return { op: "put", id: this.randId(), ...fields, path, mtime }
  },
  randId() { return hex(crypto.getRandomValues(new Uint8Array(16))) },
  sha256,
  hash(bytes) { const s = sha256(); s.update(bytes); return s.digest() },
  // Record a mutation: { op: "put"|"rm"|"purge"|"mv"|"meta"|"share"|"unshare"|"follow"|"unfollow", ... } —
  // rm takes id or ids[] (live → trash), purge takes ids[] and their paths (trash → gone; the trash forgets the names,
  // Activity still says them), mv is a prefix rename { from, to }
  // (objects stay put, only paths change), meta patches entries (`m`) and device rows (`d`: whole row, last wins).
  // No new op: sw.js is stale-while-revalidate, so the first boot after a deploy runs the old build, whose apply
  // lands an unknown op as an entry and compacts it into the shared index. Extend `meta` instead.
  // Timestamped key (fixed-width ms → lexicographic order = time order), strictly increasing on this page: two records
  // written in one millisecond sorted by their random tail, and the replay could apply the later first — a meta
  // replaces its fields whole (two twins' `aka`), so the earlier one then undid it.
  journalKey() {
    this._journalMs = Math.max(Date.now(), (this._journalMs ?? 0) + 1)
    return `${this._journalMs}-${hex(crypto.getRandomValues(new Uint8Array(3)))}`
  },
  async journal(record) {
    const key = this.journalKey()
    await this.put(`/j/${key}`, json.enc(record))
    return key
  },
  // Out of the trash for good: a journaled purge, then the bytes nothing else names — an album link or an `h` twin
  // keeps its object. The one deletion that does not wait for RETENTION; a history restore of these files would
  // name an object that is gone.
  async purge({ entries, trash }, ids) {
    const rec = { op: "purge", ids, paths: ids.map((id) => trash[id]?.path ?? "") }
    await this.journal(rec)
    const gone = new Set(ids)
    const named = new Set([...Object.values(entries), ...Object.entries(trash).filter(([id]) => !gone.has(id)).map(([, t]) => t)].map((e) => e.o))
    const dead = [...new Set(ids.map((id) => trash[id]?.o))].filter((o) => o && !named.has(o))
    await each(dead.flatMap((o) => [`/o/${o}`, `/t/${o}`]), (p) => this.rm(p))
    return rec
  },
  apply({ entries, tomb = null, shares = null, trash = null, devices = null }, rec, when = 0) {
    if (rec.op === "rm") {
      for (const id of rec.ids || [rec.id]) {
        const e = entries[id]
        if (!e) continue
        if (tomb) tomb[e.path] = when
        if (trash) trash[id] = { ...e, at: when }
        delete entries[id]
      }
    }
    else if (rec.op === "purge") { if (trash) for (const id of rec.ids) delete trash[id] }
    else if (rec.op === "mv") {
      for (const e of Object.values(entries)) {
        if (e.path === rec.from || e.path.startsWith(rec.from + "/")) e.path = rec.to + e.path.slice(rec.from.length)
      }
    }
    else if (rec.op === "meta") {
      // Batched metadata merge: { op: "meta", m: { [id]: patch }, d: { [deviceId]: row } }; null deletes a key.
      // Device rows travel here and not as their own op: a build that predates them skips a meta it has no ids for.
      for (const [id, patch] of Object.entries(rec.m || {})) {
        const e = entries[id]
        if (!e) continue
        for (const [k, v] of Object.entries(patch)) { if (v == null) delete e[k]; else e[k] = v }
      }
      if (devices) for (const [id, row] of Object.entries(rec.d || {})) { if (row) devices[id] = { seen: devices[id]?.seen ?? 0, ...row }; else delete devices[id] } // a forgotten device: a later put of its brings it back bare
    }
    else if (rec.op === "share") { if (shares) shares[rec.sid] = rec }
    else if (rec.op === "unshare") { if (shares) delete shares[rec.sid] }
    else if (rec.op === "follow") { if (shares) shares[`follow:${rec.sid}`] = rec } // own key: one may follow one's own link
    else if (rec.op === "unfollow") { if (shares) delete shares[`follow:${rec.sid}`] }
    else if (rec.op === "put") { // an op this build does not know (a newer device's) must not land as an entry
      // Filesystem semantics: a path is unique. A later put over the same path
      // supersedes the older entry (ghost retry, or a restore over a live file):
      // last wins, the superseded one waits in trash like an rm.
      for (const [k, e] of Object.entries(entries)) {
        if (e.path !== rec.path || k === rec.id) continue
        if (trash) trash[k] = { ...e, at: when }
        delete entries[k]
      }
      const { op, id, ...fields } = rec // path, size, mtime, ph, k, tk, EXIF… — a restore keeps them all
      entries[id] = fields
      if (devices && rec.by) { const d = devices[rec.by] ??= { seen: 0 }; if (when > d.seen) d.seen = when } // a put may land before its device row
      if (tomb) delete tomb[rec.path]
      if (trash) delete trash[rec.id]
    }
  },
  // Records that take `entries` back to `past` (ids are stable, objects immutable): one rm for
  // what appeared, a put for what was there and is missing or moved. Journaled, so reversible.
  revertRecords(entries, past) {
    const gone = Object.keys(entries).filter((id) => !past[id])
    const out = gone.length ? [{ op: "rm", ids: gone }] : []
    for (const [id, e] of Object.entries(past)) {
      const cur = entries[id]
      if (!cur || cur.path !== e.path || cur.size !== e.size || cur.mtime !== e.mtime) out.push({ op: "put", id, ...e })
    }
    return out
  },
  // Records after `version`, in order.
  async journalSince(version) {
    return this.journalRead((await this.ls("/j", version ? `/j/${version}` : "")).map((o) => o.path.slice(3)).filter((k) => k > version).sort())
  },
  // The records behind `keys`, in that order (bounded parallel GETs). All of them are signed in one POST /sign before
  // the first GET: a boot with 40 records cost 40 round trips otherwise.
  async journalRead(keys) {
    await Promise.all(keys.map((k) => this.url("GET", `/j/${k}`).catch(() => {})))
    const out = []
    await each(keys, async (k, i) => { out[i] = [k, json.dec(await this.get(`/j/${k}`))] })
    return out
  },
  // Drive state: .index + journal delta on top. Truth comes from the store; a client cache (other account, stale
  // tab) must never seed compaction — unless it is the store's own replay: a cache younger than the retention holds
  // every record `maintain` could have retired, so cache + the records past it IS the store's state, and .index
  // (5 MB for 30k entries) stays where it is. `onPaint({ entries, trash, version })`: the device `cached` state at
  // once, no network in the way; again with the records past it when there are any; without a cache, the index once
  // it is in. The store's own replay is what returns.
  async loadDrive(onPaint, cached = null) {
    const st = { entries: {}, tomb: {}, shares: {}, trash: {}, devices: {}, maintAt: "" }
    const ms = (k) => Number(k.split("-")[0]) || 0
    let version = ""
    let hadIndex = false
    let head = null // the records past the cache, in hand before the index
    if (cached?.entries) {
      const view = { entries: { ...cached.entries }, trash: { ...cached.trash }, version: cached.version }
      onPaint?.(view)
      head = await this.journalSince(cached.version)
      if (head.length) {
        for (const [k, rec] of head) { this.apply(view, rec, ms(k)); view.version = k }
        onPaint?.(view)
      }
      // Young cache: the store's own replay for the screen and the running state. Not for compaction — that path
      // rereads .index (app.js boot): a cache must never seed what rewrites the store. A fold since the cache (its
      // mark rides the head, `fold`) took records this device never saw: .index then, whatever the cache's age.
      if (cached.tomb && cached.shares && cached.devices && ms(cached.version) > Date.now() - this.RETENTION / 2 && !head.some(([, r]) => r.fold > cached.version)) {
        Object.assign(st, { entries: { ...cached.entries }, trash: { ...cached.trash }, tomb: { ...cached.tomb }, shares: { ...cached.shares }, devices: { ...cached.devices }, maintAt: cached.maintAt || "" })
        version = cached.version
        for (const [k, rec] of head) { this.apply(st, rec, ms(k)); version = k }
        return { ...st, version, delta: head.length, hadIndex: true, fromCache: true }
      }
    }
    try {
      const idx = json.dec(await gunzip(await this.get("/.index")))
      st.entries = idx.entries
      version = idx.version
      st.tomb = idx.tomb || {}
      st.shares = idx.shares || {}
      st.trash = idx.trash || {}
      st.devices = idx.devices || {}
      st.maintAt = idx.maintAt || ""
      hadIndex = true
    } catch (e) {
      // Missing (404) or undecodable index: full replay heals it. A network or server
      // error must NOT: the boot would compact a partial view over the real index.
      if ((e.status && e.status !== 404) || e instanceof TypeError) throw e
    }
    if (hadIndex && !head) onPaint?.(st)
    // An index at or past the cache: its delta is a tail of the one in hand. Behind it (this device
    // synced since the last compaction): the records between are not in hand, list again.
    const delta = head && version >= cached.version ? head.filter(([k]) => k > version) : await this.journalSince(version)
    for (const [k, rec] of delta) { this.apply(st, rec, ms(k)); version = k }
    // Heal duplicates compacted into .index before path uniqueness existed:
    // insertion order = replay order, so the last id per path is the newest.
    const seen = {}
    for (const [id, e] of Object.entries(st.entries)) {
      if (seen[e.path]) delete st.entries[seen[e.path]]
      seen[e.path] = id
    }
    return { ...st, version, delta: delta.length, hadIndex }
  },
  // Object keys sidecar: k/tk leave .index at compaction (90 incompressible bytes per
  // file would triple a big index on the boot path) and land in /.keys, read only when
  // a share needs them. Union across devices — a key never changes.
  _keys: null,
  async loadKeys() {
    return this._keys ??= (async () => { try { return json.dec(await gunzip(await this.get("/.keys"))) } catch { return {} } })()
  },
  // Lazy compaction: gzip before encrypt (we generate the index). Once a day the same
  // bytes also land in x/<day>, then maintenance runs (see maintain).
  async compact(st, version) {
    const daily = st.maintAt !== today()
    const index = await this.snapshot(st, version, daily)
    if (daily) await this.maintain(index)
  },
  // The state as .index (its keys off to /.keys), and as x/<day> when `daily`: the day's snapshot, what history is
  // read from once the journal under it is folded. Returns the index written.
  async snapshot({ entries, tomb = {}, shares = {}, trash = {}, devices = {} }, version, daily) {
    const keys = await this.loadKeys()
    let learned = false
    const slim = (map) => Object.fromEntries(Object.entries(map).map(([id, e]) => {
      if (!e.k) return [id, e]
      const { k, tk, ...rest } = e
      if (keys[id]?.k !== k || (tk && keys[id].tk !== tk)) { keys[id] = { k, ...(tk ? { tk } : {}) }; learned = true }
      return [id, rest]
    }))
    const now = Date.now()
    const index = { version, entries: slim(entries), tomb: {}, shares, trash: {}, devices, maintAt: today() }
    for (const [p, t] of Object.entries(tomb)) if (t > now - 90 * 864e5) index.tomb[p] = t // outlives every mirror's sync cadence
    for (const [id, e] of Object.entries(slim(trash))) if (e.at > now - this.RETENTION) index.trash[id] = e
    const bytes = await gzip(json.enc(index))
    if (learned) await this.put("/.keys", await gzip(json.enc(keys)))
    if (daily) await this.put(`/x/${today()}`, bytes)
    await this.put("/.index", bytes)
    return index
  },
  // Emptying the trash takes the history with it: nothing left in Activity or a past view may name bytes that are
  // gone. The state as of `version` becomes the one snapshot; the other snapshots and every record up to it go.
  async resetHistory(st, version) {
    await this.snapshot(st, version, true)
    const keep = `/x/${today()}`
    await each((await this.ls("/x")).map((o) => o.path).filter((p) => p !== keep), (p) => this.rm(p))
    while (await this.fold(version)); // every pass takes 20000: a big import leaves more
  },
  // Records up to `version` go, 20000 a pass (says whether it found any): the snapshot at it holds them. The fold
  // leaves its mark as a record of its own, first — a device whose cache is behind it has lost records it never saw,
  // and reads .index instead (loadDrive); one that lists between the mark and the deletes reads the index too.
  async fold(version) {
    const folded = (await this.ls("/j")).map((o) => o.path.slice(3)).filter((k) => k <= version).sort().slice(0, 20000)
    if (!folded.length) return false
    await this.journal({ op: "meta", fold: version })
    await each(folded, (k) => this.rm(`/j/${k}`))
    return true
  },
  // Retention, once a day, all idempotent (two devices may race, deletes are 404-safe):
  //   snapshots  x/<day> older than RETENTION go — except the newest, history must stay anchored
  //   journal    records up to the version of the newest snapshot older than JOURNAL_DAYS go: that snapshot holds
  //              them, and the days before it are read from their own snapshots
  //   objects    o/ and t/ nobody references (live or trash), older than `age`, go — bytes die here or in purge,
  //              nowhere else. The age guard spares an upload whose record is on its way (bytes first, record
  //              second): LEFTOVER_AGE, a week, unattended; an hour when the owner asks (Members › Clean up).
  //              The hosted box walk holds the parts of big uploads that died to the same two ages.
  LEFTOVER_AGE: 7 * 864e5,
  async maintain(index, age = this.LEFTOVER_AGE) {
    const now = Date.now()
    const days = (await this.ls("/x")).map((o) => o.path.slice(3)).sort()
    const kept = days.filter((d, i) => i === days.length - 1 || Date.parse(d) + 864e5 > now - this.RETENTION)
    await each(days.filter((d) => !kept.includes(d)), (d) => this.rm(`/x/${d}`))
    const anchor = kept.filter((d) => Date.parse(d) + 864e5 <= now - this.JOURNAL_DAYS * 864e5).at(-1) ?? kept[0]
    const oldest = json.dec(await gunzip(await this.get(`/x/${anchor}`)))
    if (oldest.version) await this.fold(oldest.version)
    const live = new Set([...Object.values(index.entries), ...Object.values(index.trash)].map((e) => e.o))
    for (const kind of ["o", "t"]) {
      const dead = (await this.ls(`/${kind}`)).filter((o) => !live.has(o.path.slice(3)) && o.mtime > 0 && o.mtime < now - age)
      await each(dead, (o) => this.rm(o.path))
    }
  },
  // Drive state as of `t` (ms): newest snapshot whose version ≤ t, then the journal up to t.
  // Before the oldest snapshot there is no history (folded) — unless nothing was ever folded.
  async stateAt(t) {
    const days = (await this.ls("/x")).map((o) => o.path.slice(3)).sort().reverse()
    let st = null
    for (const d of days) {
      if (Date.parse(d) > t) continue
      const idx = json.dec(await gunzip(await this.get(`/x/${d}`)))
      if ((Number(idx.version.split("-")[0]) || 0) <= t) { st = idx; break }
    }
    if (!st && days.length) throw new Error("no history that far back")
    const state = { entries: st?.entries ?? {}, tomb: st?.tomb ?? {}, shares: st?.shares ?? {}, trash: st?.trash ?? {}, devices: st?.devices ?? {} }
    for (const [k, rec] of await this.journalSince(st?.version ?? "")) {
      const ms = Number(k.split("-")[0]) || 0
      if (ms > t) break
      this.apply(state, rec, ms)
    }
    return state
  },

  // ---- DRV1 (vault format): "DRV1" | wrapNonce(12) | wrap(fileKey)(48) | AES-GCM 64 KiB chunks ----
  // `wrap` is the master key by default; a share manifest seals under its link key.
  CHUNK: 65536,
  sealedLen(n) { return 64 + n + Math.max(1, Math.ceil(n / this.CHUNK) || 1) * 16 },
  nonce(i, final) {
    const n = new Uint8Array(12)
    new DataView(n.buffer).setBigUint64(0, BigInt(i), true)
    n[11] = final ? 1 : 0
    return n
  },
  // ctx.key = the raw file key (b64u): put records carry it so a share never re-reads the head.
  async beginSeal(wrap = this.mk) {
    if (!wrap) throw new Error("locked")
    const fileKeyRaw = crypto.getRandomValues(new Uint8Array(32))
    const wk = await crypto.subtle.importKey("raw", wrap, "AES-GCM", false, ["encrypt"])
    const wrapNonce = crypto.getRandomValues(new Uint8Array(12))
    const wrapped = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: wrapNonce }, wk, fileKeyRaw))
    const fk = await crypto.subtle.importKey("raw", fileKeyRaw, "AES-GCM", false, ["encrypt"])
    return { fk, key: b64u.enc(fileKeyRaw), i: 0, header: concat(new TextEncoder().encode("DRV1"), wrapNonce, wrapped) }
  },
  async sealChunk(ctx, plain, final) {
    return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: this.nonce(ctx.i++, final) }, ctx.fk, plain))
  },
  async sealAll(ctx, plain) {
    const parts = [ctx.header]
    const n = Math.max(1, Math.ceil(plain.length / this.CHUNK) || 1)
    for (let i = 0, o = 0; i < n; i++, o += this.CHUNK) {
      parts.push(await this.sealChunk(ctx, plain.slice(o, o + this.CHUNK), i === n - 1))
    }
    return concat(...parts)
  },
  async encrypt(plain, wrap = this.mk) { return this.sealAll(await this.beginSeal(wrap), plain) },
  // Stream → sealed 64 KiB chunks handed to `sink` (a Blob part, a file writer, a socket) as they close: a
  // multi-GB video never sits in memory. One pass also yields `size` and `h`, the plaintext sha-256. The chunk
  // that closes the file is the one the last read completes, so a full buffer is sealed only once more bytes exist.
  async sealStream(stream, sink, wrap = this.mk) {
    const ctx = await this.beginSeal(wrap), hash = sha256()
    await sink(ctx.header)
    const reader = stream.getReader() // not `for await`: Safari's ReadableStream is not async-iterable
    let buf = new Uint8Array(this.CHUNK), fill = 0, size = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.length
      hash.update(value)
      for (let o = 0; o < value.length;) {
        if (fill === this.CHUNK) { // full and more data exists → non-final
          await sink(await this.sealChunk(ctx, buf, false))
          buf = new Uint8Array(this.CHUNK)
          fill = 0
        }
        const n = Math.min(this.CHUNK - fill, value.length - o)
        buf.set(value.subarray(o, o + n), fill)
        fill += n
        o += n
      }
    }
    await sink(await this.sealChunk(ctx, buf.subarray(0, fill), true))
    return { size, key: ctx.key, h: hash.digest() }
  },
  // Plaintext size of a sealed object, from its length alone: 64 header bytes, then a 16-byte tag per chunk.
  plainLen(sealedLen) { return sealedLen - 64 - Math.max(1, Math.ceil((sealedLen - 64) / (this.CHUNK + 16))) * 16 },
  // Plaintext bytes [from, to) of a sealed object without reading it whole: only the chunks that cover the range are
  // fetched (`read(a, b)` → ciphertext bytes [a, b)) and decrypted. A video seek, a WebDAV Range, a zip's directory.
  async decryptRange(fileKeyRaw, sealedLen, from, to, read) {
    const total = this.plainLen(sealedLen)
    to = Math.min(to, total)
    if (from >= to) return new Uint8Array(0)
    const fk = await crypto.subtle.importKey("raw", fileKeyRaw, "AES-GCM", false, ["decrypt"])
    const first = Math.floor(from / this.CHUNK), last = Math.floor((to - 1) / this.CHUNK)
    const chunks = Math.max(1, Math.ceil((sealedLen - 64) / (this.CHUNK + 16)))
    const a = 64 + first * (this.CHUNK + 16), b = Math.min(sealedLen, 64 + (last + 1) * (this.CHUNK + 16))
    const buf = await read(a, b)
    const parts = []
    for (let i = first, o = 0; i <= last; i++) {
      const size = Math.min(this.CHUNK + 16, buf.length - o)
      parts.push(new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: this.nonce(i, i === chunks - 1) }, fk, buf.slice(o, o + size))))
      o += size
    }
    return concat(...parts).slice(from - first * this.CHUNK, to - first * this.CHUNK)
  },
  async cipherRead(path, a, b, { signal } = {}) {
    signal?.throwIfAborted()
    const mount = this.mounts[path.split("/")[2]]
    if (mount) return mount.cipherRead(path, a, b, { signal })
    if (!Number.isSafeInteger(a) || !Number.isSafeInteger(b) || a < 0 || b < a) throw new RangeError("Invalid byte range")
    if (a === b) return new Uint8Array(0)
    let last
    for (let i = 0; i < 4; i++) {
      signal?.throwIfAborted()
      let status, contentRange, bytes, response
      if (this.nativeStore()) {
        const dav = this.storeInfo
        const r = await this.storeBridge({
          method: "GET", path: path.replace(/^\//, ""), url: dav.url, user: dav.user, pass: dav.pass,
          range: { from: a, to: b },
        }, { signal })
        status = r.status
        contentRange = r.contentRange
        if (status === 206) bytes = r.body ? this.b64dec(r.body) : new Uint8Array(0)
      } else {
        response = await fetch(await this.url("GET", path), { headers: { range: `bytes=${a}-${b - 1}` }, signal })
        status = response.status
        contentRange = response.headers.get("content-range")
      }
      if (status !== 206) {
        await response?.body?.cancel()
        signal?.throwIfAborted()
        if (status === 403) {
          this._capDrop("GET", path)
          last = Object.assign(new Error("cap expired"), { status })
          continue
        }
        if (status === 503 || status === 429) {
          last = Object.assign(new Error("Storage busy"), { status })
          if (i < 3) await rangeDelay(400 * (i + 1), signal)
          continue
        }
        throw Object.assign(new Error(status === 200 ? `GET ${path}: storage ignored byte range` : `GET ${path}: ${status}`), { status })
      }
      const span = contentRange?.match(/^bytes (\d+)-(\d+)\/(?:\d+|\*)$/i)
      // Some S3 CORS policies hide Content-Range. When visible, it must describe precisely these bytes.
      if (contentRange && (!span || Number(span[1]) !== a || Number(span[2]) !== b - 1)) {
        await response?.body?.cancel()
        throw new Error(`GET ${path}: unexpected Content-Range ${contentRange}`)
      }
      bytes ??= new Uint8Array(await response.arrayBuffer())
      signal?.throwIfAborted()
      if (bytes.length !== b - a) throw new Error(`GET ${path}: incomplete byte range (${bytes.length}/${b - a})`)
      return bytes
    }
    throw last
  },
  async plainRange(path, from, to, { size, k, signal } = {}) {
    signal?.throwIfAborted()
    const mount = this.mounts[path.split("/")[2]]
    if (mount) return mount.plainRange(path, from, to, { size, k, signal })
    const raw = k ? b64u.dec(k) : await this.headerKey(path, { signal })
    signal?.throwIfAborted()
    const bytes = await this.decryptRange(raw, this.sealedLen(size), from, to, (a, b) => this.cipherRead(path, a, b, { signal }))
    signal?.throwIfAborted()
    return bytes
  },
  // Sealed body → plaintext, one 64 KiB frame at a time. Last frame is told by `size`, not end-of-stream.
  decryptStream(body, fileKeyRaw, size) {
    const FRAME = this.CHUNK + 16
    const chunks = Math.max(1, Math.ceil(size / this.CHUNK) || 1)
    const nonce = (i, final) => this.nonce(i, final)
    let buf = new Uint8Array(FRAME), fill = 0, i = 0, head = 64, fk
    const dec = async (frame, final) => new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: nonce(i++, final) }, fk, frame))
    return body.pipeThrough(new TransformStream({
      async start() {
        fk = await crypto.subtle.importKey("raw", fileKeyRaw, "AES-GCM", false, ["decrypt"])
      },
      async transform(chunk, ctl) {
        let p = chunk instanceof Uint8Array ? chunk : new Uint8Array(chunk)
        if (head) {
          const n = Math.min(head, p.length)
          head -= n
          p = p.subarray(n)
          if (!p.length) return
        }
        while (p.length) {
          const n = Math.min(FRAME - fill, p.length)
          buf.set(p.subarray(0, n), fill)
          fill += n
          p = p.subarray(n)
          if (fill === FRAME && i < chunks - 1) {
            ctl.enqueue(await dec(buf, false))
            fill = 0
          }
        }
      },
      async flush(ctl) {
        if (fill) ctl.enqueue(await dec(buf.subarray(0, fill), true))
      },
    }))
  },
  // Raw file key out of a DRV1 head (first 64 bytes suffice).
  async unwrapKey(buf, wrap = this.mk) {
    if (!wrap) throw new Error("locked")
    if (new TextDecoder().decode(buf.slice(0, 4)) !== "DRV1") throw new Error("not a DRV1 object")
    const wk = await crypto.subtle.importKey("raw", wrap, "AES-GCM", false, ["decrypt"])
    return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(4, 16) }, wk, buf.slice(16, 64)))
  },
  // Body chunks under a raw file key — what a share recipient holds instead of the wrap key. Chunks are
  // independent (a nonce per index): 32 in flight at once — WKWebView pays an IPC per WebCrypto call — and
  // no more: every slice in flight is a copy, and a whole original comes through here too.
  async decryptBody(buf, fileKeyRaw) {
    const fk = await crypto.subtle.importKey("raw", fileKeyRaw, "AES-GCM", false, ["decrypt"])
    const chunks = Math.max(1, Math.ceil((buf.length - 64) / (this.CHUNK + 16)))
    const parts = []
    for (let i = 0; i < chunks; i += 32) {
      const batch = []
      for (let j = i; j < Math.min(i + 32, chunks); j++) {
        const o = 64 + j * (this.CHUNK + 16), size = Math.min(this.CHUNK + 16, buf.length - o)
        batch.push(crypto.subtle.decrypt({ name: "AES-GCM", iv: this.nonce(j, j === chunks - 1) }, fk, buf.slice(o, o + size)))
      }
      for (const p of await Promise.all(batch)) parts.push(new Uint8Array(p))
    }
    return concat(...parts)
  },
  async decrypt(buf, wrap = this.mk) { return this.decryptBody(buf, await this.unwrapKey(buf, wrap)) },
  // A DRV1 head for a file key (b64u, as records carry it): the 64 bytes that make an object this drive's.
  async head(key, wrap = this.mk) {
    if (!wrap) throw new Error("locked")
    const wk = await crypto.subtle.importKey("raw", wrap, "AES-GCM", false, ["encrypt"])
    const nonce = crypto.getRandomValues(new Uint8Array(12))
    return concat(new TextEncoder().encode("DRV1"), nonce, new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: nonce }, wk, b64u.dec(key))))
  },
  // Same body, new owner: the chunks untouched behind a new head. A copy between two drives moves ciphertext and
  // re-encrypts 32 bytes.
  async rewrap(sealed, key, wrap = this.mk) {
    return new Blob([await this.head(key, wrap), sealed.slice(64)])
  },

  // ---- sharing: one link = manifest share/<sid> sealed under a link-borne key + an id ACL on the
  // authorizer. The manifest carries raw file keys, so shared bodies are never rewritten;
  // revoking closes access, it does not rotate keys a reader already copied.
  // Journal records { op: "share", sid, key, src, exp } / { op: "unshare", sid } are the
  // owner's truth; src = { prefix } | { ids } — the only selector albums will extend.
  shareIds(entries, src) {
    const ids = src.prefix
      ? Object.keys(entries).filter((id) => { const p = entries[id].path; return p === src.prefix || p.startsWith(src.prefix + "/") })
      : src.ids.filter((id) => entries[id])
    return ids.sort()
  },
  shareUrl(s) { return `${location.origin}${BASE}/s/${s.sid}#${s.key}` },
  // Sealing key of a link: the fragment key, or PBKDF2(password, salt = fragment key) —
  // a leaked URL alone then costs a brute force at 200k iterations per guess.
  async shareWrap(key, password) {
    const k = b64u.dec(key)
    if (!password) return k
    const base = await crypto.subtle.importKey("raw", new TextEncoder().encode(password), "PBKDF2", false, ["deriveBits"])
    return new Uint8Array(await crypto.subtle.deriveBits({ name: "PBKDF2", hash: "SHA-256", salt: k, iterations: 200_000 }, base, 256))
  },
  // File key without the download: Range GET of the 64-byte head, or the share manifest's raw key.
  // A key never changes, and a video stream asks per fragment: the first head read answers for the rest of the session.
  _hk: null, // path → Promise<raw key>; dropped at lock()
  async headerKey(path, { signal } = {}) {
    signal?.throwIfAborted()
    const mount = this.mounts[path.split("/")[2]]
    if (mount) return mount.headerKey(path, { signal })
    if (this.link) return this.linkKey(path)
    const hk = (this._hk ??= new Map())
    if (!hk.has(path)) hk.set(path, (async () => this.unwrapKey(await this.cipherRead(path, 0, 64, { signal })))().catch((err) => { hk.delete(path); throw err }))
    const raw = await hk.get(path)
    signal?.throwIfAborted()
    return raw
  },
  // Rewrite the manifest and the ACL for the share's current id set (paths relative to the
  // share root; a `give` share keeps whole paths, they are the taker's). Keys come from the entry
  // (journaled at upload), else /.keys (compacted), else one 64-byte head read, journaled back as a
  // meta patch so no device pays twice.
  async publishShare(s, entries, ids = this.shareIds(entries, s.src)) {
    const root = s.src.prefix ?? ""
    const files = {}
    const acl = []
    const learned = {}
    const keys = await this.loadKeys()
    for (let i = 0; i < ids.length; i += 8) {
      await Promise.all(ids.slice(i, i + 8).map(async (id) => {
        const e = entries[id]
        const have = { k: e.k ?? keys[id]?.k, tk: e.tk ?? keys[id]?.tk }
        const got = {}
        if (!have.k) got.k = b64u.enc(await this.headerKey(`/o/${e.o}`))
        if (!have.tk && e.ph) { // a placeholder was staged when a thumb was minted: expect t/<o>
          try { got.tk = b64u.enc(await this.headerKey(`/t/${e.o}`)) }
          catch (err) { if (err.status !== 404) throw err }
        }
        if (Object.keys(got).length) { Object.assign(e, got); learned[id] = got }
        const { k, tk } = { ...have, ...got }
        files[id] = { ...e, k, ...(tk ? { tk } : {}), path: root ? e.path.slice(root.length) : s.give ? e.path : `/${e.path.split("/").pop()}` }
        acl.push(`o/${e.o}`)
        if (tk) acl.push(`t/${e.o}`)
      }))
    }
    if (Object.keys(learned).length) await this.journal({ op: "meta", m: learned })
    const name = root ? root.split("/").pop() : "Shared"
    await this.put(`/share/${s.sid}`, json.enc({ name, files, ...(s.parts ? { parts: s.parts } : {}) }), b64u.dec(s.wrap))
    await this.api("/share", { method: "POST", body: JSON.stringify({ id: s.sid, ids: acl, exp: s.exp ?? null, uses: s.uses ?? null, ...(s.give ? { give: true } : {}) }) })
    this._shareSig[s.sid] = ids.join()
  },
  // `give`: the link hands its files over — the taker's drive takes them (take) and the worker moves the objects out
  // of this one. `invite`: the household invitation it rides on, so the members page shows them together.
  // `parts(put)`: what the apps keep about these files beside the link (the photo search's rows): `put(name, bytes)`
  // seals them under the link's key at share/<sid>.<name>, the manifest names them, a reader's `part(name)` opens one.
  async share(src, { exp = null, password = "", uses = null, give = false, invite = null, parts = null } = {}, entries) {
    const key = b64u.enc(crypto.getRandomValues(new Uint8Array(32)))
    const rec = { op: "share", sid: this.randId(), key, wrap: b64u.enc(await this.shareWrap(key, password)), src, ...(exp ? { exp } : {}), ...(uses ? { uses } : {}), ...(password ? { pw: true } : {}), ...(give ? { give: true } : {}), ...(invite ? { invite } : {}) }
    const names = []
    if (parts) await parts(async (name, bytes) => { await this.put(`/share/${rec.sid}.${name}`, bytes, b64u.dec(rec.wrap)); names.push(name) })
    if (names.length) rec.parts = names
    await this.publishShare(rec, entries)
    await this.journal(rec)
    return rec
  },
  async unshare(sid, parts = []) {
    await this.api(`/share?id=${sid}`, { method: "DELETE" })
    for (const name of [...parts.map((p) => `.${p}`), ""]) await this.rm(`/share/${sid}${name}`)
    await this.journal({ op: "unshare", sid })
    delete this._shareSig[sid]
  },
  // Shared trees follow the owner's edits: after every entries change, republish the live
  // shares whose id set moved. `seed` records the boot state so a fresh tab rewrites nothing.
  _shareSig: {},
  async syncShares(shares, entries, seed = false) {
    for (const s of Object.values(shares)) {
      if (s.op !== "share" || (s.exp && s.exp < Date.now())) continue
      const ids = this.shareIds(entries, s.src)
      if (this._shareSig[s.sid] === ids.join()) continue
      if (seed) this._shareSig[s.sid] = ids.join()
      else await this.publishShare(s, entries, ids)
    }
  },
  // Reader side: no passkey, no master key — the link's fragment (and its password, if
  // any) opens the manifest. A bad sealing key surfaces as 401 so the app can ask.
  async openShare(sid, key, password = "") {
    this.link = { sid, key: await this.shareWrap(key, password), files: {} }
    const raw = await this.rawGet(`/share/${sid}`)
    let m
    try { m = json.dec(await this.decrypt(raw, this.link.key)) }
    catch { throw Object.assign(new Error(password ? "wrong password" : "password required"), { status: 401 }) }
    this.link.files = m.files
    this.link.byObject = new Map(Object.values(m.files).map((f) => [f.o, f]))
    this.link.name = m.name
    this.link.parts = m.parts ?? []
    return m
  },
  async part(name) {
    return this.link.parts.includes(name) ? this.decrypt(await this.rawGet(`/share/${this.link.sid}.${name}`), this.link.key) : null
  },
  linkKey(path) {
    const [, kind, o] = path.split("/")
    const f = this.link.byObject.get(o)
    const k = kind === "t" ? f?.tk : f?.k
    if (!k) throw Object.assign(new Error(`GET ${path}: 404`), { status: 404 })
    return b64u.dec(k)
  },
  // Following: a link someone else sent, kept in MY journal { op: "follow", sid, key, host, name }
  // (key = the sealing key, so a password is entered once) and mounted read-only by the app.
  // Each mount is a reader drive on the link's origin.
  mounts: {}, // id → reader drive; get() routes mounted ids there
  async mountShare(host, sid, key, password = "") {
    const r = Object.assign(Object.create(this), { token: null, mk: null, storeInfo: null, origin: host, link: null, mounts: {}, _signQ: null, _caps: null, _pauseUntil: 0 })
    await r.openShare(sid, key, password)
    return r
  },
  async followLink(url, password = "") {
    const u = new URL(url)
    const m = u.pathname.match(/^(.*)\/s\/([0-9a-f]{32})$/) // the link's authorizer may live under a path
    if (!m || !u.hash.slice(1)) throw new Error("not a share link")
    const host = u.origin + m[1], sid = m[2]
    const r = await this.mountShare(host, sid, u.hash.slice(1), password)
    return { op: "follow", sid, key: b64u.enc(r.link.key), host, name: r.link.name }
  },
  // Taking what another account gave (a `give` share): its files become this drive's and no byte is copied. Only this
  // device can do its part, the server holds no key: the link itself first, sealed under this drive's key, so another
  // of its devices can resume (`pendingTake`); the records naming the files, sealed here and sent TAKE_RECORDS a
  // request — the server writes them into this drive at once (hosted/take.ts) — then every object's file key
  // re-wrapped under this drive's key, TAKE_HEADS a request, queued there. The server moves the objects after that, on
  // its own (account.ts `takeDrain`): every record is in before the first object moves, since a moved object nobody
  // names is one this drive's maintenance would find a week old and drop. This page may close once `take` returns.
  // `have`: this drive's entries — a record already in is not sent again, a path another file holds gets ` (2)`; the
  // headers the server already queued for this link are not sent again either: a stopped take runs again from where
  // it was. One the server finished while no page was open returns at once: the giver's page has dropped the link
  // since. The giver's origin (`from`) and device (`by`) are not this drive's. `onProgress({ done, of })` counts
  // records and headers sent. `keep(link)`: what the apps take from the link's parts (drive.share `parts`), before
  // `done` — once the moves are over, that closes the link, and the giver's page drops the entries that named them.
  // Returns the server's take as it stands (`.moved` of `.total`), for the page to follow while it is open.
  // A phone's link drops mid-take (the screen locks, a tunnel, a busy box): a request refused as offline waits out the
  // pause and goes again, TAKE_TRIES times, unless the server shows it landed — only its answer was lost.
  TAKE_RECORDS: 256,
  TAKE_HEADS: 512,
  TAKE_TRIES: 8,
  TAKE_WAIT: 2000,
  async take({ host, from, sid, key }, have, onProgress = () => {}, keep = async () => {}) {
    const before = await this.api("/take")
    if (before?.sid === sid && before.taken) return { recs: [], take: before }
    // `landed`: whether the server already has what a failed request carried.
    const again = async (run, landed = async () => false) => {
      for (let tries = 0; ; tries++) {
        try { return tries && (await landed()) ? null : await run() }
        catch (e) {
          // Offline (api), busy, or the fetch itself dropped (WebKit's "Load failed": a 9 MB manifest on a phone).
          if ((e.status !== 503 && e.status !== 429 && !(e instanceof TypeError)) || tries === this.TAKE_TRIES) throw e
          await new Promise((ok) => setTimeout(ok, Math.max(this.TAKE_WAIT, (this._pauseUntil ?? 0) - Date.now())))
        }
      }
    }
    const post = (body, landed) => again(() => this.api("/take", { method: "POST", body: JSON.stringify({ from, sid, ...body }) }), landed)
    if (before?.sid !== sid || !before.link) await post({ link: b64u.enc((await this.seal(json.enc({ host, from, sid, key }))).sealed) })
    const link = await again(() => this.mountShare(host, sid, key))
    const files = Object.entries(link.link.files)
    const paths = new Set(Object.values(have).map((e) => e.path))
    const recs = []
    for (const [id, f] of files) {
      if (have[id]) continue
      const { from: _f, by: _b, ...fields } = f
      let path = f.path
      for (let i = 2; paths.has(path); i++) path = f.path.replace(/(\.[^./]+)?$/, ` (${i})$1`)
      paths.add(path)
      recs.push({ op: "put", id, ...fields, path })
    }
    const objects = [...new Map(files.map(([, f]) => [f.o, f])).values()] // an album's entry names its original's object
    const keys = objects.flatMap((f) => [[`o/${f.o}`, f.k], ...(f.tk ? [[`t/${f.o}`, f.tk]] : [])])
    const queued = before?.sid === sid ? before.queued : 0
    let done = 0
    const step = (n) => onProgress({ done: (done += n), of: recs.length + keys.length - queued })
    for (let i = 0; i < recs.length; i += this.TAKE_RECORDS) {
      const chunk = recs.slice(i, i + this.TAKE_RECORDS)
      const names = chunk.map(() => this.journalKey()) // in order, before any await: the journal replays by key
      await post({ records: await Promise.all(chunk.map(async (rec, j) => ({ key: `j/${names[j]}`, body: b64u.enc((await this.seal(json.enc(rec))).sealed) }))) })
      step(chunk.length)
    }
    for (let i = queued; i < keys.length; i += this.TAKE_HEADS) {
      const chunk = keys.slice(i, i + this.TAKE_HEADS)
      // Sent twice, a chunk would be queued twice and the count the next run resumes from would skip as many keys.
      const landed = async () => (await this.api("/take"))?.queued >= i + chunk.length
      await post({ heads: Object.fromEntries(await Promise.all(chunk.map(async ([k, fk]) => [k, b64u.enc(await this.head(fk))]))), total: objects.length }, landed)
      step(chunk.length)
    }
    await keep(link)
    return { recs, take: await post({ done: true }) }
  },
  // The link a take of this drive's left with the server, opened: one another device began and did not finish sending.
  async pendingTake() {
    const t = await this.api("/take")
    return t?.link && !t.close && !t.taken ? json.dec(await this.decrypt(b64u.dec(t.link))) : null
  },
}
