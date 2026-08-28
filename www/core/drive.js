// Authorizer client: passkey (PRF) → master key → DRV1 + store.
// S3: presigned URLs. fs: same-origin /o/. webdav: shell bridge (Mac off) or /o/.

export const b64u = {
  enc: (buf) => btoa(String.fromCharCode(...new Uint8Array(buf))).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/, ""),
  dec: (s) => Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)),
}
export function concat(...parts) {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0))
  let o = 0
  for (const p of parts) { out.set(p, o); o += p.length }
  return out
}
export const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("")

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
async function gzip(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"))
  return new Uint8Array(await new Response(s).arrayBuffer())
}
async function gunzip(bytes) {
  const s = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))
  return new Uint8Array(await new Response(s).arrayBuffer())
}
const json = { enc: (v) => new TextEncoder().encode(JSON.stringify(v)), dec: (b) => JSON.parse(new TextDecoder().decode(b)) }

export const drive = {
  token: null,
  mk: null, // Uint8Array(32) — memory + sessionStorage (this tab), never on the network
  storeInfo: null, // {kind:"s3"|"fs"} | {kind:"webdav", url, user, pass}

  // ---- session ----
  async api(path, opts = {}) {
    const headers = { ...(this.token ? { authorization: `Bearer ${this.token}` } : {}), ...(typeof opts.body === "string" ? { "content-type": "application/json" } : {}) }
    const r = await fetch(path, { ...opts, headers })
    const j = await r.json().catch(() => null)
    if (!r.ok) throw Object.assign(new Error(`${path}: ${j?.error ?? r.status}`), { status: r.status })
    return j
  },
  adoptStore(info) { if (info) this.storeInfo = info },
  save() { try { sessionStorage.driveSession = JSON.stringify({ token: this.token, mk: b64u.enc(this.mk) }) } catch {} },
  lock() { this.token = this.mk = this.storeInfo = null; try { sessionStorage.removeItem("driveSession") } catch {} },
  // Resume this tab's session (reload without touching the passkey); validate the token with the authorizer.
  async restore() {
    let s = null
    try { s = JSON.parse(sessionStorage.driveSession || "null") } catch {}
    if (!s) return false
    this.token = s.token
    this.mk = b64u.dec(s.mk)
    try {
      await this.api("/creds")
      this.adoptStore(await this.api("/store"))
      return true
    }
    // Lock only if the bad token is still current: a concurrent unlock
    // (user clicked during validation) must not be wiped.
    catch { if (this.token === s.token) this.lock(); return false }
  },
  async fingerprint() { return this.mk ? hex((await crypto.subtle.digest("SHA-256", this.mk)).slice(0, 8)) : null },

  // ---- passkey ceremonies ----
  // WebView has no WebAuthn: shells expose a native bridge
  // (CredentialManager / ASAuthorization) speaking the same WebAuthn JSON. Protocol,
  // envelopes and crypto stay HERE — one crypto implementation.
  nativeKind() { return window.DriveShell?.webauthnCreate ? "android" : window.webkit?.messageHandlers?.webauthn ? "ios" : null },
  nativeCeremony(kind, options) {
    return new Promise((res, rej) => {
      const id = String(++this._cbSeq)
      this._cbs[id] = { res, rej }
      window.__driveNativeDone = (cbId, okJson, err) => {
        const c = this._cbs[cbId]
        if (!c) return
        delete this._cbs[cbId]
        err ? c.rej(new Error(err)) : c.res(JSON.parse(okJson))
      }
      const json = JSON.stringify(options)
      if (this.nativeKind() === "android") window.DriveShell[kind === "create" ? "webauthnCreate" : "webauthnGet"](json, id)
      else window.webkit.messageHandlers.webauthn.postMessage({ kind, json, id })
    })
  },
  _cbSeq: 0,
  _cbs: {},
  // WebAuthn JSON (b64url fields) -> ArrayBuffer object, like navigator.credentials.
  credFromJSON(j) {
    return {
      rawId: b64u.dec(j.rawId).buffer,
      response: Object.fromEntries(Object.entries(j.response ?? {}).map(([k, v]) => [k, typeof v === "string" ? b64u.dec(v).buffer : v])),
      getClientExtensionResults: () => {
        const first = j.clientExtensionResults?.prf?.results?.first
        return first ? { prf: { results: { first: b64u.dec(first).buffer } } } : {}
      },
    }
  },
  // Assertion: prove possession (signed challenge) AND evaluate PRF.
  async assert(credId) {
    const { challenge } = await this.api(`/challenge?type=get`)
    const salt = await PRF_SALT()
    const cred = this.nativeKind()
      ? this.credFromJSON(await this.nativeCeremony("get", {
          challenge, rpId: location.hostname, userVerification: "required",
          allowCredentials: credId ? [{ type: "public-key", id: credId }] : [],
          extensions: { prf: { eval: { first: b64u.enc(salt) } } },
        }))
      : await navigator.credentials.get({ publicKey: {
          challenge: b64u.dec(challenge), rpId: location.hostname, userVerification: "required",
          allowCredentials: credId ? [{ type: "public-key", id: b64u.dec(credId) }] : [],
          extensions: { prf: { eval: { first: salt } } },
        } })
    const prf = cred.getClientExtensionResults()?.prf?.results?.first
    return { cred, prf: prf ? new Uint8Array(prf) : null }
  },
  async createCredential(type) {
    const { challenge, user } = await this.api(`/challenge?type=${type}`)
    const salt = await PRF_SALT()
    const cred = this.nativeKind()
      ? this.credFromJSON(await this.nativeCeremony("create", {
          challenge, rp: { id: location.hostname, name: "Drive" },
          user: { id: user, name: "drive", displayName: "Drive" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          extensions: { prf: { eval: { first: b64u.enc(salt) } } },
        }))
      : await navigator.credentials.create({ publicKey: {
          challenge: b64u.dec(challenge), rp: { id: location.hostname, name: "Drive" },
          user: { id: b64u.dec(user), name: "drive", displayName: "Drive" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          extensions: { prf: { eval: { first: salt } } },
        } })
    // PRF au create quand l'authenticator le donne, sinon une assertion de suivi.
    const prf = cred.getClientExtensionResults()?.prf?.results?.first
    return { cred, prf: prf ? new Uint8Array(prf) : null }
  },
  async sealMK(prf) {
    const wk = await wrapKeyFromPrf(prf)
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, wk, this.mk))
    return b64u.enc(concat(iv, ct))
  },

  // Bootstrap: first passkey + generate master key + envelope.
  async register(label) {
    const { cred, prf: prf0 } = await this.createCredential("create")
    const reg = await this.api("/register", { method: "POST", body: JSON.stringify({
      label, credId: b64u.enc(cred.rawId),
      clientDataJSON: b64u.enc(cred.response.clientDataJSON),
      attestationObject: b64u.enc(cred.response.attestationObject),
    }) })
    this.token = reg.token
    this.adoptStore(reg.store)
    const prf = prf0 ?? (await this.assert(b64u.enc(cred.rawId))).prf
    if (!prf) throw new Error("PRF unavailable on this authenticator")
    this.mk = crypto.getRandomValues(new Uint8Array(32))
    await this.api("/envelope", { method: "POST", body: JSON.stringify({ envelope: await this.sealMK(prf) }) })
    this.save()
  },

  async unlock() {
    const { cred, prf } = await this.assert(null)
    const res = await this.api("/login", { method: "POST", body: JSON.stringify({
      credId: b64u.enc(cred.rawId),
      clientDataJSON: b64u.enc(cred.response.clientDataJSON),
      authenticatorData: b64u.enc(cred.response.authenticatorData),
      signature: b64u.enc(cred.response.signature),
    }) })
    this.token = res.token
    this.adoptStore(res.store)
    if (!prf) throw new Error("PRF unavailable")
    if (!res.envelope) throw new Error("no envelope for this passkey")
    const env = b64u.dec(res.envelope)
    const wk = await wrapKeyFromPrf(prf)
    this.mk = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: env.slice(0, 12) }, wk, env.slice(12)))
    this.save()
  },

  // New device, open session: new passkey + envelope of the SAME master key.
  async enroll(label) {
    if (!this.mk) throw new Error("locked")
    const { cred, prf: prf0 } = await this.createCredential("enroll")
    const prf = prf0 ?? (await this.assert(b64u.enc(cred.rawId))).prf
    if (!prf) throw new Error("PRF unavailable")
    await this.api("/enroll", { method: "POST", body: JSON.stringify({
      label, credId: b64u.enc(cred.rawId),
      clientDataJSON: b64u.enc(cred.response.clientDataJSON),
      attestationObject: b64u.enc(cred.response.attestationObject),
      envelope: await this.sealMK(prf),
    }) })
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
  async makeRecovery(label) {
    if (!this.mk) throw new Error("locked")
    const code = hex(crypto.getRandomValues(new Uint8Array(16)))
    const material = new TextEncoder().encode(code)
    await this.api("/recovery", { method: "POST", body: JSON.stringify({
      envelope: await this.sealMK(material),
      proof: b64u.enc(await hkdfBits(material, "drive-recovery-proof")),
      ...(label ? { label } : {}),
    }) })
    return code.match(/.{4}/g).join("-")
  },
  async recover(codeInput) {
    const material = new TextEncoder().encode(this.normalizeCode(codeInput))
    const res = await this.api("/recover", { method: "POST", body: JSON.stringify({ proof: b64u.enc(await hkdfBits(material, "drive-recovery-proof")) }) })
    this.token = res.token
    this.adoptStore(res.store)
    const env = b64u.dec(res.envelope)
    const wk = await wrapKeyFromPrf(material)
    this.mk = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: env.slice(0, 12) }, wk, env.slice(12)))
    this.save()
  },

  // ---- store: S3 presign, /o/ (fs/webdav via bun), or shell WebDAV bridge ----
  async sign(method, path) { return (await this.api(`/sign?method=${method}&path=${encodeURIComponent(path)}`)).url },
  nativeStore() {
    return this.storeInfo?.kind === "webdav" && !!(window.DriveShell?.store || window.webkit?.messageHandlers?.store)
  },
  storeBridge(payload) {
    return new Promise((res, rej) => {
      const id = String(++this._cbSeq)
      this._cbs[id] = { res, rej }
      window.__driveNativeDone = (cbId, okJson, err) => {
        const c = this._cbs[cbId]
        if (!c) return
        delete this._cbs[cbId]
        err ? c.rej(new Error(err)) : c.res(JSON.parse(okJson))
      }
      const json = JSON.stringify(payload)
      if (window.DriveShell?.store) window.DriveShell.store(json, id)
      else window.webkit.messageHandlers.store.postMessage({ json, id })
    })
  },
  async xfer(method, path, body) {
    if (this.nativeStore()) {
      const dav = this.storeInfo
      const r = await this.storeBridge({
        method, path: path.replace(/^\//, ""), url: dav.url, user: dav.user, pass: dav.pass,
        body: body ? btoa(Array.from({ length: Math.ceil(body.length / 32768) }, (_, i) => String.fromCharCode(...body.subarray(i * 32768, i * 32768 + 32768))).join("")) : null,
      })
      const bin = r.body ? Uint8Array.from(atob(r.body), (c) => c.charCodeAt(0)) : new Uint8Array()
      return { ok: r.status >= 200 && r.status < 300, status: r.status, arrayBuffer: async () => bin.buffer, entries: r.entries }
    }
    return fetch(await this.sign(method, path), { method, body })
  },
  async ls(prefix = "/") {
    if (this.nativeStore()) {
      const r = await this.xfer("LIST", prefix)
      return r.entries ?? []
    }
    return this.api(`/ls?prefix=${encodeURIComponent(prefix)}`)
  },
  async rawGet(path) {
    const r = await this.xfer("GET", path)
    if (!r.ok) throw Object.assign(new Error(`GET ${path}: ${r.status}`), { status: r.status })
    return new Uint8Array(await r.arrayBuffer())
  },
  async exists(path) {
    if (this.nativeStore()) {
      const dav = this.storeInfo
      const r = await this.storeBridge({
        method: "HEAD", path: path.replace(/^\//, ""), url: dav.url, user: dav.user, pass: dav.pass, body: null,
      })
      return r.status >= 200 && r.status < 300
    }
    const r = await fetch(await this.sign("GET", path), { method: "GET" })
    try { return r.ok } finally { await r.body?.cancel() }
  },
  async get(path) { return this.decrypt(await this.rawGet(path)) },
  async put(path, plain) {
    const sealed = await this.encrypt(plain)
    const r = await this.xfer("PUT", path, sealed)
    if (!r.ok) throw new Error(`PUT ${path}: ${r.status}`)
    return sealed.length
  },
  async rm(path) {
    const r = await this.xfer("DELETE", path)
    if (!r.ok && r.status !== 404) throw new Error(`DELETE ${path}: ${r.status}`)
  },

  // ---- journal + index: journal (j/) is truth — one small encrypted file per mutation,
  // random names so writers never collide; index (.index) is a compacted cache, rebuilt
  // by replaying the journal. Objects live at opaque keys o/<id> (thumbs t/<id>).
  randId() { return hex(crypto.getRandomValues(new Uint8Array(16))) },
  // Record a mutation: { op: "put"|"rm", id, path?, size?, mtime? }. Timestamped key
  // (fixed-width ms → lexicographic order = time order).
  async journal(record) {
    const key = `${Date.now()}-${hex(crypto.getRandomValues(new Uint8Array(3)))}`
    await this.put(`/j/${key}`, json.enc(record))
    return key
  },
  apply(entries, rec) {
    if (rec.op === "rm") delete entries[rec.id]
    else entries[rec.id] = { path: rec.path, size: rec.size, mtime: rec.mtime }
  },
  // Records after `version`, in order (bounded parallel GETs).
  async journalSince(version) {
    const keys = (await this.ls("/j")).map((o) => o.path.slice(3)).filter((k) => k > version).sort()
    const out = []
    for (let i = 0; i < keys.length; i += 8) {
      out.push(...(await Promise.all(keys.slice(i, i + 8).map(async (k) => [k, json.dec(await this.get(`/j/${k}`))]))))
    }
    return out
  },
  // Drive state: .index + journal delta on top. Truth ALWAYS comes from the store;
  // a client cache (other account, stale tab) must never seed compaction.
  async loadDrive() {
    let entries = null
    let version = ""
    let hadIndex = false
    if (!entries) {
      try {
        const idx = json.dec(await gunzip(await this.get("/.index")))
        entries = idx.entries
        version = idx.version
        hadIndex = true
      } catch { entries = {}; version = "" } // no index: full replay — nothing is vital
    }
    const delta = await this.journalSince(version)
    for (const [k, rec] of delta) { this.apply(entries, rec); version = k }
    return { entries, version, delta: delta.length, hadIndex }
  },
  // Lazy compaction: gzip before encrypt (we generate the index).
  async compact(entries, version) {
    await this.put("/.index", await gzip(json.enc({ version, entries })))
  },

  // ---- DRV1 (vault format): "DRV1" | wrapNonce(12) | wrap(fileKey)(48) | AES-GCM 64 KiB chunks ----
  CHUNK: 65536,
  nonce(i, final) {
    const n = new Uint8Array(12)
    new DataView(n.buffer).setBigUint64(0, BigInt(i), true)
    n[11] = final ? 1 : 0
    return n
  },
  async encrypt(plain) {
    if (!this.mk) throw new Error("locked")
    const fileKeyRaw = crypto.getRandomValues(new Uint8Array(32))
    const mk = await crypto.subtle.importKey("raw", this.mk, "AES-GCM", false, ["encrypt"])
    const wrapNonce = crypto.getRandomValues(new Uint8Array(12))
    const wrapped = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: wrapNonce }, mk, fileKeyRaw))
    const fk = await crypto.subtle.importKey("raw", fileKeyRaw, "AES-GCM", false, ["encrypt"])
    const parts = [new TextEncoder().encode("DRV1"), wrapNonce, wrapped]
    for (let o = 0, i = 0; o < plain.length || i === 0; o += this.CHUNK, i++) {
      const final = o + this.CHUNK >= plain.length
      parts.push(new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: this.nonce(i, final) }, fk, plain.slice(o, o + this.CHUNK))))
    }
    return concat(...parts)
  },
  async decrypt(buf) {
    if (!this.mk) throw new Error("locked")
    if (new TextDecoder().decode(buf.slice(0, 4)) !== "DRV1") throw new Error("not a DRV1 object")
    const mk = await crypto.subtle.importKey("raw", this.mk, "AES-GCM", false, ["decrypt"])
    const fileKeyRaw = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: buf.slice(4, 16) }, mk, buf.slice(16, 64)))
    const fk = await crypto.subtle.importKey("raw", fileKeyRaw, "AES-GCM", false, ["decrypt"])
    const parts = []
    for (let o = 64, i = 0; o < buf.length; i++) {
      const size = Math.min(this.CHUNK + 16, buf.length - o)
      const final = o + size >= buf.length
      parts.push(new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: this.nonce(i, final) }, fk, buf.slice(o, o + size))))
      o += size
    }
    return concat(...parts)
  },
}
