// Offline shell: the app's own files (html, js, css, svg) under this account's scope, kept in IndexedDB — not the
// Cache API: WebKit opens that by sizing every record of the origin, ~10 s on a phone over 14k cached thumbs (drv-*),
// and this worker answers the very first navigation. Assets are served at once and refreshed behind
// (stale-while-revalidate): a load never waits for the network, the next one carries what this one fetched. Pages go
// network-first — redirects and cookies stay the server's — and the shell page stands in when the network is gone.
// Objects (/o/), API calls, other origins pass by untouched; the drive's own caches (drv-*) belong to app.js.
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
}

// The page is the manifest: every <script src> and <link href> it names is the boot graph.
async function precache() {
  const html = await shell()
  if (!html) return
  const urls = [...(await html.clone().text()).matchAll(/<(?:script|link)\b[^>]*?\s(?:src|href)="([^"]+)"/g)].map((m) => new URL(m[1], SCOPE).href)
  await db.put(SCOPE, html)
  await Promise.allSettled(urls.map((u) => fetch(u).then((r) => r.ok && db.put(u, r))))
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

self.addEventListener("fetch", (e) => {
  const req = e.request
  if (req.method !== "GET" || !req.url.startsWith(SCOPE)) return
  if (req.mode === "navigate") return e.respondWith(page(e))
  const path = new URL(req.url).pathname
  if (path.startsWith(`${ROOT}o/`) || !/\.\w+$/.test(path)) return
  e.respondWith(asset(e))
})

// Network first, nothing opened before the request goes out: online the page costs what the server costs. The OS
// saying offline is certain (drive.js says the same): no request to wait on then, the shell at once.
async function page(e) {
  const kept = () => db.get(SCOPE).catch(() => null)
  if (navigator.onLine === false) return (await kept()) ?? Response.error()
  e.waitUntil(shell().then((html) => html && db.put(SCOPE, html)))
  try { return await fetch(e.request) }
  catch { return (await kept()) ?? Response.error() }
}

// Stale-while-revalidate, with one exception: when the network brings a script that differs from the one just served
// (a deploy), every open page reloads once, now — not at its next launch. Byte length and ETag tell them apart.
const same = (a, b) => (a.headers.get("etag") && b.headers.get("etag")) ? a.headers.get("etag") === b.headers.get("etag") : a.headers.get("content-length") === b.headers.get("content-length")
let told = false // a deploy touches several scripts at once: one word for the burst, not one per file
async function asset(e) {
  const url = e.request.url
  const hit = await db.get(url).catch(() => null)
  const net = fetch(e.request).then(async (res) => {
    if (res.ok && !res.redirected) {
      await db.put(url, res.clone())
      if (hit && !told && /\.js$/.test(new URL(url).pathname) && !same(hit, res)) { told = true; for (const c of await self.clients.matchAll({ type: "window" })) c.postMessage({ type: "update" }) } // the page reloads once nothing is being written (app.js)
    }
    return res
  })
  if (!hit) return net
  e.waitUntil(net.catch(() => {}))
  return hit
}
