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
  if (typeof sessionStorage === "undefined") globalThis.sessionStorage = globalThis.localStorage
}

// Authorizer client: passkey (PRF) → master key → DRV1 + store.
// S3: presigned URLs. fs: same-origin /o/. webdav: shell bridge (Mac off) or /o/.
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
    if (!r.ok) {
      if (r.status === 401 && this.token) {
        this.lock()
        try { window.dispatchEvent(new Event("drive-lock")) } catch {}
      }
      throw Object.assign(new Error(`${path}: ${j?.error ?? r.status}`), { status: r.status })
    }
    return j
  },
  adoptStore(info) { if (info) this.storeInfo = info },
  save() {
    try { sessionStorage.driveSession = JSON.stringify({ token: this.token, mk: this.mk ? b64u.enc(this.mk) : null }) } catch {}
    this.cacheMk().catch(() => {})
  },
  lock() { this.token = this.mk = this.storeInfo = null; this._viaNative = false; try { sessionStorage.removeItem("driveSession") } catch {} },
  // Resume this tab's session (reload without touching the passkey).
  // Web: optimistic — adopt the cached session and paint from local caches now;
  // any stale token 401s on first store call and locks (drive-lock). Shells keep
  // blocking validation: /store steers their WebDAV bridge before first transfer.
  async restore() {
    let s = null
    try { s = JSON.parse(sessionStorage.driveSession || "null") } catch {}
    if (!s?.mk) return false
    this.token = s.token
    this.mk = b64u.dec(s.mk)
    if (this.nativeKind()) {
      try {
        await this.api("/creds")
        this.adoptStore(await this.api("/store"))
        return true
      }
      // Lock only if the bad token is still current: a concurrent unlock
      // (user clicked during validation) must not be wiped.
      catch { if (this.token === s.token) this.lock(); return false }
    }
    ;(async () => { try { this.adoptStore(await this.api("/store")) } catch {} })()
    return true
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
  prfFrom(cred) {
    const ext = cred?.getClientExtensionResults?.() || {}
    const first = ext.prf?.results?.first ?? ext.prf?.first
    if (!first) return null
    const u8 = new Uint8Array(first)
    return u8.length ? u8 : null
  },
  readDeviceSecret(credId) {
    try {
      const existing = localStorage.getItem(`driveWrap:${credId}`)
      if (existing) return b64u.dec(existing)
    } catch {}
    return null
  },
  writeDeviceSecret(credId) {
    const bytes = crypto.getRandomValues(new Uint8Array(32))
    try { localStorage.setItem(`driveWrap:${credId}`, b64u.enc(bytes)) } catch {}
    return bytes
  },
  wrapSecret(cred, prf) {
    const id = b64u.enc(new Uint8Array(cred.rawId))
    try { localStorage.driveCredId = id } catch {}
    const local = this.readDeviceSecret(id) || this.writeDeviceSecret(id)
    return prf?.length ? prf : local
  },
  async cacheMk() {
    if (!this.mk) return
    let id = null
    try { id = localStorage.driveCredId } catch {}
    if (!id) return
    const secret = this.readDeviceSecret(id) || this.writeDeviceSecret(id)
    try { localStorage.driveLocal = await this.sealMK(secret) } catch {}
  },
  async loadCachedMk() {
    let id = null, env = null
    try { id = localStorage.driveCredId; env = localStorage.driveLocal } catch {}
    if (!id || !env) return null
    const secret = this.readDeviceSecret(id)
    if (!secret) return null
    try {
      const raw = b64u.dec(env)
      const wk = await wrapKeyFromPrf(secret)
      return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: raw.slice(0, 12) }, wk, raw.slice(12)))
    } catch { return null }
  },
  async assert(credId) {
    const { challenge, allowCredentials: listed } = await this.api(`/challenge?type=get`)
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
    return { cred, prf: this.prfFrom(cred) }
  },
  async createCredential(type) {
    const { challenge, user } = await this.api(`/challenge?type=${type}`)
    const cred = this.nativeKind()
      ? this.credFromJSON(await this.nativeCeremony("create", {
          challenge, rp: { id: location.hostname, name: "Drive" },
          user: { id: user, name: "drive", displayName: "Drive" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          extensions: { prf: {} },
        }))
      : await navigator.credentials.create({ publicKey: {
          challenge: b64u.dec(challenge), rp: { id: location.hostname, name: "Drive" },
          user: { id: b64u.dec(user), name: "drive", displayName: "Drive" },
          pubKeyCredParams: [{ type: "public-key", alg: -7 }],
          authenticatorSelection: { residentKey: "required", userVerification: "required" },
          extensions: { prf: {} },
        } })
    return { cred, prf: this.prfFrom(cred), prfEnabled: !!cred?.getClientExtensionResults?.()?.prf?.enabled }
  },
  credBody(cred, label) {
    return {
      label,
      credId: b64u.enc(cred.rawId),
      clientDataJSON: b64u.enc(cred.response.clientDataJSON),
      attestationObject: b64u.enc(cred.response.attestationObject),
    }
  },
  async unwrapMK(envelope, cred, prf) {
    const env = b64u.dec(envelope)
    const secrets = []
    if (prf?.length) secrets.push(prf)
    const cached = this.readDeviceSecret(b64u.enc(new Uint8Array(cred.rawId)))
    if (cached) secrets.push(cached)
    let last = null
    for (const s of secrets) {
      try {
        const wk = await wrapKeyFromPrf(s)
        return new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: env.slice(0, 12) }, wk, env.slice(12)))
      } catch (e) { last = e }
    }
    throw last || new Error("cannot unwrap envelope")
  },
  async registerWith(cred, prf, label) {
    const secret = this.wrapSecret(cred, prf)
    const reg = await this.api("/register", { method: "POST", body: JSON.stringify(this.credBody(cred, label)) })
    this.token = reg.token
    this.adoptStore(reg.store)
    this.mk = crypto.getRandomValues(new Uint8Array(32))
    await this.api("/envelope", { method: "POST", body: JSON.stringify({ envelope: await this.sealMK(secret) }) })
    this.save()
  },
  async enrollWith(cred, prf, label) {
    if (!this.mk) throw new Error("locked")
    const secret = this.wrapSecret(cred, prf)
    await this.api("/enroll", { method: "POST", body: JSON.stringify({
      ...this.credBody(cred, label),
      envelope: await this.sealMK(secret),
    }) })
  },
  async sealMK(prf) {
    const wk = await wrapKeyFromPrf(prf)
    const iv = crypto.getRandomValues(new Uint8Array(12))
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, wk, this.mk))
    return b64u.enc(concat(iv, ct))
  },

  async register(label) {
    const { cred, prf } = await this.createCredential("create")
    await this.registerWith(cred, prf, label)
  },

  async unlock() {
    const { cred, prf } = await this.assert(null)
    this.wrapSecret(cred, prf)
    const res = await this.api("/login", { method: "POST", body: JSON.stringify({
      credId: b64u.enc(cred.rawId),
      clientDataJSON: b64u.enc(cred.response.clientDataJSON),
      authenticatorData: b64u.enc(cred.response.authenticatorData),
      signature: b64u.enc(cred.response.signature),
    }) })
    this.token = res.token
    this.adoptStore(res.store)
    const fail = (msg) => Object.assign(new Error(msg), { needRecovery: true, cred, prf })
    if (!res.envelope) {
      this.mk = await this.loadCachedMk()
      if (!this.mk) throw fail("recovery required")
      this.save()
      return
    }
    try {
      this.mk = await this.unwrapMK(res.envelope, cred, prf)
    } catch {
      this.mk = await this.loadCachedMk()
      if (!this.mk) throw fail("recovery required")
    }
    if (prf?.length) {
      try { await this.sealCurrent(cred, prf) } catch {}
    }
    this.save()
  },
  async sealCurrent(cred, prf) {
    if (!this.mk) throw new Error("locked")
    await this.api("/envelope", { method: "POST", body: JSON.stringify({
      envelope: await this.sealMK(this.wrapSecret(cred, prf)),
    }) })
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
    const env = b64u.dec(res.envelope)
    const wk = await wrapKeyFromPrf(material)
    this.mk = new Uint8Array(await crypto.subtle.decrypt({ name: "AES-GCM", iv: env.slice(0, 12) }, wk, env.slice(12)))
    if (!this.token) {
      this.token = res.token
      this.adoptStore(res.store)
    }
    this.save()
  },

  // ---- store: S3 presign, /o/ (fs/webdav via bun), or shell WebDAV bridge ----
  // Coalesce concurrent sign() calls into one POST /sign round trip (a screenful of
  // thumbs signs in 1 RTT instead of N). Singles keep GET; unknown POST route (older
  // authorizer) falls back to per-item GETs.
  sign(method, path) {
    return new Promise((resolve, reject) => {
      const q = this._signQ ??= { items: [], jobs: [] }
      q.items.push({ method, path })
      q.jobs.push({ resolve, reject })
      if (q.items.length === 1) setTimeout(() => this._signFlush(), 0)
      else if (q.items.length >= 256) this._signFlush()
    })
  },
  async _signOne(method, path) { return (await this.api(`/sign?method=${method}&path=${encodeURIComponent(path)}`)).url },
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
    return new Promise((res, rej) => {
      const id = String(++this._cbSeq)
      this._cbs[id] = { res, rej }
      window.__driveNativeDone = (cbId, okJson, err) => {
        const c = this._cbs[cbId]
        if (!c) return
        delete this._cbs[cbId]
        err ? c.rej(new Error(err)) : c.res(okJson == null || okJson === "" ? null : JSON.parse(okJson))
      }
      const json = JSON.stringify(payload ?? null)
      if (window.DriveShell?.photosList) window.DriveShell[op](json, id)
      else if (window.webkit?.messageHandlers?.photos) window.webkit.messageHandlers.photos.postMessage({ op, payload: json, id })
      else rej(new Error("no native photos bridge"))
    })
  },
  b64enc(body) {
    let s = ""
    for (let i = 0; i < body.length; i += 32768) s += String.fromCharCode(...body.subarray(i, i + 32768))
    return btoa(s)
  },
  b64dec(s) { return Uint8Array.from(atob(s), (c) => c.charCodeAt(0)) },
  nativeCall(op, payload) {
    return new Promise((res, rej) => {
      const id = String(++this._cbSeq)
      this._cbs[id] = { res, rej }
      window.__driveNativeDone = (cbId, okJson, err) => {
        const c = this._cbs[cbId]
        if (!c) return
        delete this._cbs[cbId]
        err ? c.rej(new Error(err)) : c.res(okJson == null || okJson === "" ? null : JSON.parse(okJson))
      }
      const json = JSON.stringify(payload ?? null)
      if (window.DriveShell?.filesOp) window.DriveShell.filesOp(op, json, id)
      else if (window.webkit?.messageHandlers?.files) window.webkit.messageHandlers.files.postMessage({ op, json, id })
      else rej(new Error("no native files bridge"))
    })
  },
  // Quick unlock: a machine recovery code per device ("device code"), never shown,
  // kept biometry-bound in the shell keychain. Face ID trades it for a fresh 1h
  // token via POST /recover. Revocable per device: DELETE /cred?id=code:device-<id>.
  deviceCodeId() { return `code:device-${this.deviceId()}` },
  async nativeProvision() {
    if (!this.hasFiles() || !this.mk || this._viaNative) return
    const label = `device-${this.deviceId()}`
    await this.revoke(this.deviceCodeId()).catch((e) => { if (e?.status !== 404) throw e })
    const code = await this.makeRecovery(label)
    try { await this.nativeCall("sessionSave", { code }) }
    catch (e) { await this.revoke(this.deviceCodeId()).catch(() => {}); throw e }
    this._deviceCode = code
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
    try {
      await this.recover(s.code)
      this._viaNative = true
      this._deviceCode = s.code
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
        body: body ? this.b64enc(body) : null,
      })
      const bin = r.body ? this.b64dec(r.body) : new Uint8Array()
      return { ok: r.status >= 200 && r.status < 300, status: r.status, arrayBuffer: async () => bin.buffer, entries: r.entries }
    }
    return fetch(await this.sign(method, path), { method, body })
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
  async putTemp(path, tmpId) {
    if (this.nativeStore()) {
      const dav = this.storeInfo
      const segs = path.replace(/^\//, "").split("/").map(encodeURIComponent).join("/")
      await this.nativeCall("tempPut", { id: tmpId, url: `${dav.url.replace(/\/$/, "")}/${segs}`, user: dav.user, pass: dav.pass })
      return
    }
    const url = await this.sign("PUT", path)
    await this.nativeCall("tempPut", { id: tmpId, url: url.startsWith("http") ? url : location.origin + url })
  },
  async putReader(path, size, read) {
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
          o += plain.length
          await this.nativeCall("tempAppend", { id, body: this.b64enc(await this.sealChunk(ctx, plain, i === n - 1)) })
        }
        await this.putTemp(path, id)
      } finally {
        await this.nativeCall("tempRm", { id }).catch(() => {})
      }
      return this.sealedLen(size)
    }
    const parts = [ctx.header]
    let o = 0
    for (let i = 0; i < n; i++) {
      const want = size === 0 ? 0 : Math.min(this.CHUNK, size - o)
      const plain = want ? await read(o, want) : new Uint8Array()
      o += plain.length
      parts.push(await this.sealChunk(ctx, plain, i === n - 1))
    }
    const sealed = concat(...parts)
    const r = await this.xfer("PUT", path, sealed)
    if (!r.ok) throw new Error(`PUT ${path}: ${r.status}`)
    return sealed.length
  },
  async rm(path) {
    const r = await this.xfer("DELETE", path)
    if (!r.ok && r.status !== 404) throw new Error(`DELETE ${path}: ${r.status}`)
  },
  async publishDisk(entries) {
    if (!this.hasFiles() || !this.mk) return
    await this.nativeCall("publishDisk", {
      mk: b64u.enc(this.mk), token: this.token, store: this.storeInfo,
      origin: location.origin, entries,
      ...(this._deviceCode ? { code: this._deviceCode } : {}), // File Provider re-mints 1h tokens on 401
    })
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
    else if (rec.op === "meta") {
      // Batched metadata merge: { op: "meta", m: { [id]: patch } }; null deletes a key.
      for (const [id, patch] of Object.entries(rec.m || {})) {
        const e = entries[id]
        if (!e) continue
        for (const [k, v] of Object.entries(patch)) { if (v == null) delete e[k]; else e[k] = v }
      }
    }
    else {
      // Filesystem semantics: a path is unique. A later put over the same path
      // supersedes the older entry (ghost retry — client timeout, server success —
      // journals a path twice; last wins, the orphaned object awaits gc).
      for (const [k, e] of Object.entries(entries)) if (e.path === rec.path && k !== rec.id) delete entries[k]
      entries[rec.id] = { path: rec.path, size: rec.size, mtime: rec.mtime, ...(rec.ph ? { ph: rec.ph } : {}) }
    }
  },
  // Records after `version`, in order (bounded parallel GETs).
  async journalSince(version) {
    const keys = (await this.ls("/j", version ? `/j/${version}` : "")).map((o) => o.path.slice(3)).filter((k) => k > version).sort()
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
    // Heal duplicates compacted into .index before path uniqueness existed:
    // insertion order = replay order, so the last id per path is the newest.
    const seen = {}
    for (const [id, e] of Object.entries(entries)) {
      if (seen[e.path]) delete entries[seen[e.path]]
      seen[e.path] = id
    }
    return { entries, version, delta: delta.length, hadIndex }
  },
  // Lazy compaction: gzip before encrypt (we generate the index).
  async compact(entries, version) {
    await this.put("/.index", await gzip(json.enc({ version, entries })))
  },

  // ---- DRV1 (vault format): "DRV1" | wrapNonce(12) | wrap(fileKey)(48) | AES-GCM 64 KiB chunks ----
  CHUNK: 65536,
  sealedLen(n) { return 64 + n + Math.max(1, Math.ceil(n / this.CHUNK) || 1) * 16 },
  nonce(i, final) {
    const n = new Uint8Array(12)
    new DataView(n.buffer).setBigUint64(0, BigInt(i), true)
    n[11] = final ? 1 : 0
    return n
  },
  async beginSeal() {
    if (!this.mk) throw new Error("locked")
    const fileKeyRaw = crypto.getRandomValues(new Uint8Array(32))
    const mk = await crypto.subtle.importKey("raw", this.mk, "AES-GCM", false, ["encrypt"])
    const wrapNonce = crypto.getRandomValues(new Uint8Array(12))
    const wrapped = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: wrapNonce }, mk, fileKeyRaw))
    const fk = await crypto.subtle.importKey("raw", fileKeyRaw, "AES-GCM", false, ["encrypt"])
    return { fk, i: 0, header: concat(new TextEncoder().encode("DRV1"), wrapNonce, wrapped) }
  },
  async sealChunk(ctx, plain, final) {
    return new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv: this.nonce(ctx.i++, final) }, ctx.fk, plain))
  },
  async encrypt(plain) {
    const ctx = await this.beginSeal()
    const parts = [ctx.header]
    const n = Math.max(1, Math.ceil(plain.length / this.CHUNK) || 1)
    for (let i = 0, o = 0; i < n; i++, o += this.CHUNK) {
      parts.push(await this.sealChunk(ctx, plain.slice(o, o + this.CHUNK), i === n - 1))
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
