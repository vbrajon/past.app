// Offline shell: the app's own files (html, js, css, svg) under this account's scope, one Cache API
// store. Assets are served at once and refreshed behind (stale-while-revalidate): a load never waits
// for the network, the next one carries what this one fetched. Pages go network-first — redirects and
// cookies stay the server's — and the shell page stands in when the network is gone. Objects (/o/),
// API calls, other origins pass by untouched; the drive's own caches (drv-*) belong to app.js.
const SHELL = "app-shell"
const SCOPE = self.registration.scope
const ROOT = new URL(SCOPE).pathname

// The page is the manifest: every <script src> and <link href> it names is the boot graph.
async function precache(cache) {
  const html = await shell()
  if (!html) return
  const urls = [...(await html.clone().text()).matchAll(/<(?:script|link)\b[^>]*?\s(?:src|href)="([^"]+)"/g)].map((m) => new URL(m[1], SCOPE).href)
  await cache.put(SCOPE, html)
  await Promise.allSettled(urls.map((u) => cache.add(u)))
}
// The shell page, rebuilt: a followed redirect (the demo's ?code=) may not answer a navigation.
async function shell() {
  try {
    const res = await fetch(SCOPE)
    if (!res.ok || !(res.headers.get("content-type") || "").startsWith("text/html")) return null
    return new Response(await res.arrayBuffer(), { headers: res.headers })
  } catch { return null }
}

self.addEventListener("install", (e) => e.waitUntil(caches.open(SHELL).then(precache).then(() => self.skipWaiting())))
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()))

self.addEventListener("fetch", (e) => {
  const req = e.request
  if (req.method !== "GET" || !req.url.startsWith(SCOPE)) return
  if (req.mode === "navigate") return e.respondWith(page(e))
  const path = new URL(req.url).pathname
  if (path.startsWith(`${ROOT}o/`) || !/\.\w+$/.test(path)) return
  e.respondWith(asset(e))
})

async function page(e) {
  const cache = await caches.open(SHELL)
  e.waitUntil(shell().then((html) => html && cache.put(SCOPE, html)))
  try { return await fetch(e.request) }
  catch { return (await cache.match(SCOPE)) ?? Response.error() }
}

// Stale-while-revalidate, with one exception: when the network brings a script that differs from the one just served
// (a deploy), every open page is told once — it reloads when it is not writing (app.js), not at its next launch.
const same = (a, b) => (a.headers.get("etag") && b.headers.get("etag")) ? a.headers.get("etag") === b.headers.get("etag") : a.headers.get("content-length") === b.headers.get("content-length")
let told = false // a deploy touches several scripts at once: one word for the burst, not one per file
async function asset(e) {
  const cache = await caches.open(SHELL)
  const hit = await cache.match(e.request)
  const net = fetch(e.request).then(async (res) => {
    if (res.ok && !res.redirected) {
      await cache.put(e.request, res.clone())
      if (hit && !told && /\.js$/.test(new URL(e.request.url).pathname) && !same(hit, res)) { told = true; for (const c of await self.clients.matchAll({ type: "window" })) c.postMessage({ type: "update" }) }
    }
    return res
  })
  if (!hit) return net
  e.waitUntil(net.catch(() => {}))
  return hit
}
