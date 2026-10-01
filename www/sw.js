// Offline shell: the app's own files (html, js, css, svg) under this account's scope, kept in IndexedDB — not the
// Cache API: WebKit opens that by sizing every record of the origin, ~10 s on a phone over 14k cached thumbs (drv-*),
// and this worker answers the very first navigation. The shell is one snapshot of one deploy: the page's script and
// link tags and every module they import, crawled and stored together with the deploy's `version.json`; an asset
// is served from it and never refreshed on its own, so a page never runs half of two deploys. A new deploy lands
// whole, when the page asks (`precache`: at launch and hourly, app.js `update`) — and the page reloads on it.
// Pages go network-first — redirects and cookies stay the server's — and the shell page stands in when the network
// is gone. Objects (/o/), API calls, other origins, and a `no-store` fetch (the version check) pass by untouched;
// the drive's own caches (drv-*) belong to app.js. `stream/<token>` is a film, opened by the page (`stream` below).
const SCOPE = self.registration.scope
const ROOT = new URL(SCOPE).pathname

// One store, URL → {status, headers, body}: a Response, flat. A failed open stays failed; every reader falls to the network.
const db = {
  open() {
    return this._db ??= new Promise((ok, ko) => {
      const r = indexedDB.open("app-shell", 1)
      r.onupgradeneeded = () => r.result.createObjectStore("files")
      r.onsuccess = () => ok(r.result)
      r.onerror = () => ko(r.error)
    })
  },
  async get(url) {
    const d = await this.open()
    const row = await new Promise((ok, ko) => { const r = d.transaction("files").objectStore("files").get(url); r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error) })
    return row && new Response(row.body, { status: row.status, headers: row.headers })
  },
  async put(url, res) {
    const row = { status: res.status, headers: [...res.headers], body: await res.arrayBuffer() }
    const d = await this.open()
    await new Promise((ok, ko) => { const tx = d.transaction("files", "readwrite"); tx.objectStore("files").put(row, url); tx.oncomplete = ok; tx.onerror = () => ko(tx.error) })
  },
  // Every key under this scope: what a snapshot replaces.
  async keys() {
    const d = await this.open()
    return new Promise((ok, ko) => { const r = d.transaction("files").objectStore("files").getAllKeys(IDBKeyRange.bound(SCOPE, SCOPE + "\uffff")); r.onsuccess = () => ok(r.result); r.onerror = () => ko(r.error) })
  },
  async delete(keys) {
    const d = await this.open()
    await new Promise((ok, ko) => { const tx = d.transaction("files", "readwrite"); for (const k of keys) tx.objectStore("files").delete(k); tx.oncomplete = ok; tx.onerror = () => ko(tx.error) })
  },
}

// The snapshot: the page is the manifest — every <script src> and <link href> it names, then every module those
// import (`from "./x.js"`, `import("./x.js")`), fetched fresh and stored with the deploy's version.json. The version
// is read before and after the crawl: a deploy landing in between makes the crawl run again, so the version stored
// always names the files stored. What the last snapshot held and this one does not is dropped. Returns the version.
const IMPORTS = /\b(?:from|import)\s*\(?\s*["'](\.{1,2}\/[^"']+)["']/g
const TAGS = /<(?:script|link)\b[^>]*?\s(?:src|href)="([^"]+)"/g
const named = (html) => [...html.matchAll(TAGS)].map((m) => new URL(m[1], SCOPE).href)
async function precache() {
  for (let pass = 0; pass < 3; pass++) {
    const before = await version()
    const html = await shell()
    if (!html) return null
    const rows = new Map([[SCOPE, html]])
    const queue = named(await html.clone().text())
    while (queue.length) {
      const u = queue.pop()
      if (rows.has(u) || !u.startsWith(SCOPE)) continue
      const res = await fetch(u, { cache: "no-cache" }).catch(() => null)
      if (!res?.ok) continue
      rows.set(u, res)
      if (u.endsWith(".js")) for (const m of (await res.clone().text()).matchAll(IMPORTS)) queue.push(new URL(m[1], u).href)
    }
    const after = await version()
    if (after !== before) continue
    for (const [u, res] of rows) await db.put(u, res)
    if (after != null) await db.put(`${SCOPE}version.json`, new Response(after, { headers: { "content-type": "application/json" } }))
    await db.delete((await db.keys()).filter((k) => !rows.has(k) && k !== `${SCOPE}version.json`))
    return after
  }
  return null
}
// The deploy's version.json, as the network has it now: its text, or null where none is served (a self-host).
async function version() {
  try { const r = await fetch(`${SCOPE}version.json`, { cache: "no-store" }); return r.ok ? await r.text() : null } catch { return null }
}

// The shell page, rebuilt: a followed redirect (the demo's ?code=) may not answer a navigation.
async function shell() {
  try {
    const res = await fetch(SCOPE)
    if (!res.ok || !(res.headers.get("content-type") || "").startsWith("text/html")) return null
    return new Response(await res.arrayBuffer(), { headers: res.headers })
  } catch { return null }
}

self.addEventListener("install", (e) => e.waitUntil(precache().then(() => self.skipWaiting())))
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()))
// The page asks for the next deploy: the snapshot is taken again and the version it holds answers on the port. A page
// the worker does not control (a hard reload: the browser bypassed it) asks to be: on a fresh snapshot, so its next
// module comes from the deploy the page runs, never half of two.
self.addEventListener("message", (e) => {
  if (e.data?.type === "precache") e.waitUntil(precache().then((v) => e.ports[0]?.postMessage(v), () => e.ports[0]?.postMessage(null)))
  if (e.data?.type === "claim") e.waitUntil(precache().catch(() => {}).then(() => self.clients.claim()))
})

self.addEventListener("fetch", (e) => {
  const req = e.request
  if (req.method !== "GET" || !req.url.startsWith(SCOPE) || req.cache === "no-store") return
  if (req.mode === "navigate") return e.respondWith(page(e))
  const path = new URL(req.url).pathname
  if (path.startsWith(`${ROOT}stream/`)) return e.respondWith(stream(e, path.slice(ROOT.length + 7)))
  if (path.startsWith(`${ROOT}o/`) || !/\.\w+$/.test(path)) return
  e.respondWith(asset(e))
})

// A film, as the platform's own <video> reads one: byte ranges of `stream/<token>`, every codec it plays, a seek
// read where it lands. The bytes are sealed on the store; the page that named the token opens them (media.js
// `streamTo`), STREAM_PART at most per answer — an open-ended range is answered short, and the player asks on from
// where it stopped (WebKit and Chromium both), so neither side ever holds more than a part per range in flight.
const STREAM_PART = 2 << 20
async function stream(e, token) {
  const m = /bytes=(\d+)-(\d*)/.exec(e.request.headers.get("range") || "")
  const ask = { type: "stream", token, from: m ? Number(m[1]) : 0, to: m?.[2] ? Number(m[2]) + 1 : null, max: STREAM_PART }
  const own = e.clientId && (await self.clients.get(e.clientId))
  for (const client of own ? [own] : await self.clients.matchAll({ type: "window" })) {
    const got = await new Promise((ok) => { const ch = new MessageChannel(); ch.port1.onmessage = (ev) => ok(ev.data); client.postMessage(ask, [ch.port2]) })
    if (!got) continue // not this page's film
    if (!got.bytes) return new Response(null, { status: got.status, headers: got.status === 416 ? { "content-range": `bytes */${got.size}` } : {} })
    const end = ask.from + got.bytes.length - 1
    return new Response(got.bytes, { status: 206, headers: { "content-type": got.type, "accept-ranges": "bytes", "content-length": String(got.bytes.length), "content-range": `bytes ${ask.from}-${end}/${got.size}` } })
  }
  return new Response(null, { status: 404 })
}

// Network first, nothing opened before the request goes out: online the page costs what the server costs. The OS
// saying offline is certain (drive.js says the same): no request to wait on then, the shell at once. A page naming a
// file the snapshot lacks is a deploy that added a module: the snapshot is taken again before the page is answered,
// so it never runs the new file over the old ones (the snapshot's modules answer whatever the page names otherwise).
async function page(e) {
  const kept = () => db.get(SCOPE).catch(() => null)
  if (navigator.onLine === false) return (await kept()) ?? Response.error()
  let res
  try { res = await fetch(e.request) } catch { return (await kept()) ?? Response.error() }
  if (!(res.headers.get("content-type") || "").startsWith("text/html")) return res
  const keys = new Set(await db.keys().catch(() => []))
  if (keys.size && named(await res.clone().text()).some((u) => u.startsWith(SCOPE) && !keys.has(u))) await precache()
  else e.waitUntil(shell().then((html) => html && db.put(SCOPE, html)))
  return res
}

// From the snapshot, or — a file the crawl did not reach — from the network once, kept from then on.
async function asset(e) {
  const url = e.request.url
  const hit = await db.get(url).catch(() => null)
  if (hit) return hit
  const res = await fetch(e.request)
  if (res.ok && !res.redirected) e.waitUntil(db.put(url, res.clone()))
  return res
}
