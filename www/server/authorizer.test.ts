import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")
const PAST = process.env.RUNTIME === "node" ? ["node", join(ROOT, "cli/past.js")] : [process.execPath, join(ROOT, "cli/past.ts")] // RUNTIME=node: the built bin, after `bun run prepack`
type Child = { kill(): void; exited: Promise<number> }
const children: Child[] = []
// A port the OS hands out, not a guess in a range: two files guessing the same range talked to each other's server.
const freePort = () => { const p = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() }); const port = p.port; p.stop(true); return port }

async function waitHealth(port: number, proc: Child) {
  const health = (async () => {
    while (true) {
      try {
        const r = await fetch(`http://127.0.0.1:${port}/health`)
        if (r.status === 200) return await r.json() as { ok: boolean; creds: number; store: string }
      } catch {}
    }
  })()
  const died = proc.exited.then((code) => {
    throw new Error(`server exited ${code} before health 200 on :${port}`)
  })
  return await Promise.race([health, died])
}

function spawnServer(opts: { port: number; driveRoot: string; tls?: { cert: string; key: string } }) {
  const proc = Bun.spawn([...PAST, "serve"], {
    cwd: ROOT,
    env: {
      ...process.env,
      STORE: "fs",
      DRIVE_ROOT: opts.driveRoot,
      PORT: String(opts.port),
      TLS_CERT: opts.tls?.cert ?? "",
      TLS_KEY: opts.tls?.key ?? "",
    },
    stdout: "ignore",
    stderr: "ignore",
  })
  children.push(proc)
  return proc
}

afterAll(() => {
  for (const c of children) {
    try { c.kill() } catch {}
  }
})

const seededRoot = mkdtempSync(join(tmpdir(), "drive-authz-seeded-"))
mkdirSync(join(seededRoot, ".auth"), { recursive: true })
writeFileSync(
  join(seededRoot, ".auth", "state.json"),
  JSON.stringify({ dummy: { pub: "AA", label: "t", counter: 0, at: 0 } }),
)

const portSeeded = freePort()
const seeded = spawnServer({ port: portSeeded, driveRoot: seededRoot })
await waitHealth(portSeeded, seeded)

test("POST /register {} is 401 once a credential exists", async () => {
  const r = await fetch(`http://127.0.0.1:${portSeeded}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })
  expect(r.status).toBe(401)
  expect(await r.json()).toEqual({ error: "already set up: enroll instead" })
})

test("GET /challenge?type=create is 401 once a credential exists", async () => {
  const r = await fetch(`http://127.0.0.1:${portSeeded}/challenge?type=create`)
  expect(r.status).toBe(401)
  expect(await r.json()).toEqual({ error: "already set up: enroll instead" })
})

test("GET /health reports creds === 1", async () => {
  const r = await fetch(`http://127.0.0.1:${portSeeded}/health`)
  expect(r.status).toBe(200)
  const body = await r.json() as { creds: number }
  expect(body.creds).toBe(1)
})

test("POST /register {} is not 401 against empty DRIVE_ROOT", async () => {
  const emptyRoot = mkdtempSync(join(tmpdir(), "drive-authz-empty-"))
  const portEmpty = freePort()
  const empty = spawnServer({ port: portEmpty, driveRoot: emptyRoot })
  await waitHealth(portEmpty, empty)
  const r = await fetch(`http://127.0.0.1:${portEmpty}/register`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  })
  expect(r.status).not.toBe(401)
})

const origProof = Buffer.from("original-proof").toString("base64url")
const otherProof = Buffer.from("other-proof").toString("base64url")

// A passkey, the paper code, and one labeled code: sessions from `recovery` own that
// slot, sessions from `code:other` do not.
function seedDummyAndRecovery() {
  const root = mkdtempSync(join(tmpdir(), "drive-authz-recov-"))
  mkdirSync(join(root, ".auth"), { recursive: true })
  writeFileSync(join(root, ".auth", "state.json"), JSON.stringify({
    dummy: { pub: "AA", label: "t", counter: 0, at: 0 },
    recovery: { pub: "", envelope: "orig-env", proof: origProof, label: "recovery", counter: 0, at: 0 },
    "code:other": { pub: "", envelope: "other-env", proof: otherProof, label: "other", counter: 0, at: 0 },
  }))
  return root
}

async function spawnLoggedIn(driveRoot: string, port: number, proof = origProof) {
  const proc = spawnServer({ port, driveRoot })
  await waitHealth(port, proc)
  const r = await fetch(`http://127.0.0.1:${port}/recover`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ proof }),
  })
  const body = await r.json() as { token?: string }
  if (!body.token) throw new Error("recover did not mint a token")
  return body.token
}

test("POST /recovery is 409 on a slot another session owns", async () => {
  const root = seedDummyAndRecovery()
  const port = freePort()
  const token = await spawnLoggedIn(root, port, otherProof)
  const r = await fetch(`http://127.0.0.1:${port}/recovery`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ envelope: "e", proof: "p2" }),
  })
  expect(r.status).toBe(409)
  expect(await r.json()).toEqual({ error: "recovery exists: revoke first" })
  const state = JSON.parse(readFileSync(join(root, ".auth", "state.json"), "utf8"))
  expect(state.recovery.proof).toBe(origProof)
})

test("own slot: DELETE is 409, POST /recovery rotates it and re-mints the session", async () => {
  const root = seedDummyAndRecovery()
  const port = freePort()
  const base = `http://127.0.0.1:${port}`
  const token = await spawnLoggedIn(root, port)
  const del = await fetch(`${base}/cred?id=recovery`, { method: "DELETE", headers: { authorization: `Bearer ${token}` } })
  expect(del.status).toBe(409)
  expect(await del.json()).toEqual({ error: "in use: rotate instead" })
  const r = await fetch(`${base}/recovery`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ envelope: "new-env", proof: "new-proof" }),
  })
  expect(r.status).toBe(200)
  const body = await r.json() as { ok: boolean; id: string; token?: string }
  expect(body.ok).toBe(true)
  expect(body.id).toBe("recovery")
  expect(typeof body.token).toBe("string")
  const stale = await fetch(`${base}/creds`, { headers: { authorization: `Bearer ${token}` } })
  expect(stale.status).toBe(401)
  expect(await stale.json()).toEqual({ error: "revoked" })
  const fresh = await fetch(`${base}/creds`, { headers: { authorization: `Bearer ${body.token}` } })
  expect(fresh.status).toBe(200)
  const oldCode = await fetch(`${base}/recover`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ proof: origProof }) })
  expect(oldCode.status).toBe(401)
  const newCode = await fetch(`${base}/recover`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ proof: "new-proof" }) })
  expect(newCode.status).toBe(200)
})

test("revoked credential: its token dies at once, its device codes go with it", async () => {
  const root = seedDummyAndRecovery()
  const port = freePort()
  const base = `http://127.0.0.1:${port}`
  const token = await spawnLoggedIn(root, port)
  const owner = { "content-type": "application/json", authorization: `Bearer ${token}` }
  const made = await fetch(`${base}/recovery`, { method: "POST", headers: owner, body: JSON.stringify({ label: "device-x", envelope: "e", proof: "dev-proof", for: "dummy" }) })
  expect(await made.json()).toEqual({ ok: true, id: "code:device-x" })
  const dev = await (await fetch(`${base}/recover`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ proof: "dev-proof" }) })).json() as { token: string }
  expect((await fetch(`${base}/creds`, { headers: { authorization: `Bearer ${dev.token}` } })).status).toBe(200)
  const del = await fetch(`${base}/cred?id=dummy`, { method: "DELETE", headers: owner })
  expect(del.status).toBe(200)
  const dead = await fetch(`${base}/creds`, { headers: { authorization: `Bearer ${dev.token}` } })
  expect(dead.status).toBe(401)
  expect(await dead.json()).toEqual({ error: "revoked" })
  const state = JSON.parse(readFileSync(join(root, ".auth", "state.json"), "utf8")) as Record<string, unknown>
  expect(Object.keys(state).sort()).toEqual(["code:other", "recovery"])
})

test("POST /recovery labeled slots 409 on the same label", async () => {
  const root = seedDummyAndRecovery()
  const port = freePort()
  const token = await spawnLoggedIn(root, port)
  const headers = { "content-type": "application/json", authorization: `Bearer ${token}` }
  const first = await fetch(`http://127.0.0.1:${port}/recovery`, {
    method: "POST",
    headers,
    body: JSON.stringify({ label: "cli", envelope: "e1", proof: "p1" }),
  })
  expect(first.status).toBe(200)
  expect(await first.json()).toEqual({ ok: true, id: "code:cli" })
  const again = await fetch(`http://127.0.0.1:${port}/recovery`, {
    method: "POST",
    headers,
    body: JSON.stringify({ label: "cli", envelope: "e2", proof: "p2" }),
  })
  expect(again.status).toBe(409)
  expect(await again.json()).toEqual({ error: "recovery exists: revoke first" })
  const other = await fetch(`http://127.0.0.1:${port}/recovery`, {
    method: "POST",
    headers,
    body: JSON.stringify({ label: "cli 2!", envelope: "e3", proof: "p3" }),
  })
  expect(other.status).toBe(200)
  expect(await other.json()).toEqual({ ok: true, id: "code:cli2" })
})

test("concurrent rotation of the own slot: one 200, one 409, one proof persisted", async () => {
  const root = seedDummyAndRecovery()
  const port = freePort()
  const token = await spawnLoggedIn(root, port)
  const headers = { "content-type": "application/json", authorization: `Bearer ${token}` }
  const [a, b] = await Promise.all([
    fetch(`http://127.0.0.1:${port}/recovery`, {
      method: "POST",
      headers,
      body: JSON.stringify({ envelope: "e-a", proof: "proof-a" }),
    }),
    fetch(`http://127.0.0.1:${port}/recovery`, {
      method: "POST",
      headers,
      body: JSON.stringify({ envelope: "e-b", proof: "proof-b" }),
    }),
  ])
  const statuses = [a.status, b.status].sort((x, y) => x - y)
  expect([[200, 401], [200, 409]]).toContainEqual(statuses)
  const winner = a.status === 200 ? a : b
  const body = await winner.json() as { ok: boolean; id: string; token?: string }
  expect(body.ok).toBe(true)
  expect(body.id).toBe("recovery")
  const raw = readFileSync(join(root, ".auth", "state.json"), "utf8")
  expect(["proof-a", "proof-b"].filter((p) => raw.includes(p))).toHaveLength(1)
})

test("GET / and /photos serve the same app", async () => {
  const a = await fetch(`http://127.0.0.1:${portSeeded}/`)
  const b = await fetch(`http://127.0.0.1:${portSeeded}/photos`)
  const js = await fetch(`http://127.0.0.1:${portSeeded}/app.js`)
  expect(a.headers.get("content-type")).toContain("text/html")
  expect(await a.text()).toContain(`src="app.js"`)
  expect(await b.text()).toContain(`src="app.js"`)
  expect(js.ok).toBe(true)
  expect(js.headers.get("content-type")).toContain("javascript")
})

// The hosting layer is a directory: nothing under hosted/ reaches the Bun
// entry.
test("self-host carries no hosting: the bundle is hosted-free", async () => {
  const build = await Bun.build({ entrypoints: [join(ROOT, "cli/past.ts")], target: "bun" })
  expect(build.success).toBe(true)
  const modules = build.outputs.map((o) => o.path).concat(await Promise.all(build.outputs.map((o) => o.text())))
  expect(modules.join("\n")).not.toContain("hosted/")
})

test("share scope: GET on listed ids only, Range slices, expiry and revoke close it", async () => {
  const root = seedDummyAndRecovery()
  const port = freePort()
  const base = `http://127.0.0.1:${port}`
  const token = await spawnLoggedIn(root, port)
  const owner = { authorization: `Bearer ${token}`, "content-type": "application/json" }
  const sid = "0123456789abcdef0123456789abcdef"
  const bytes = new TextEncoder().encode("DRV1-header-then-body")
  const putUrl = (await (await fetch(`${base}/sign?method=PUT&path=/o/aaa`, { headers: owner })).json() as { url: string }).url
  expect((await fetch(`${base}${putUrl}`, { method: "PUT", body: bytes })).status).toBe(204)

  const acl = await fetch(`${base}/share`, { method: "POST", headers: owner, body: JSON.stringify({ id: sid, ids: ["o/aaa"] }) })
  expect(await acl.json()).toEqual({ ok: true })
  expect((await fetch(`${base}/share`, { method: "POST", headers: owner, body: JSON.stringify({ id: sid, ids: ["j/x"] }) })).status).toBe(400)

  const share = { authorization: `Share ${sid}`, "content-type": "application/json" }
  const sign = (method: string, path: string) => fetch(`${base}/sign?method=${method}&path=${path}`, { headers: share })
  const { url } = await (await sign("GET", "/o/aaa")).json() as { url: string }
  expect(new Uint8Array(await (await fetch(`${base}${url}`)).arrayBuffer())).toEqual(bytes)
  const head = await fetch(`${base}${url}`, { headers: { range: "bytes=0-3" } })
  expect(head.status).toBe(206)
  expect(await head.text()).toBe("DRV1")
  expect((await sign("GET", "/o/bbb")).status).toBe(403)
  expect((await sign("PUT", "/o/aaa")).status).toBe(403)
  expect((await sign("GET", `/share/${sid}`)).status).toBe(200)
  const batch = await fetch(`${base}/sign`, { method: "POST", headers: share, body: JSON.stringify({ items: [{ path: "/o/aaa" }, { path: "/t/aaa" }] }) })
  expect(batch.status).toBe(403)
  expect((await fetch(`${base}/ls?prefix=/`, { headers: share })).status).toBe(401)
  const page = await fetch(`${base}/s/${sid}`)
  expect(page.headers.get("content-type")).toContain("text/html")
  expect(await page.text()).toContain(`src="app.js"`)
  // Access trace: 2 granted sign calls so far (o/aaa, share/<sid>), one manifest open, one device.
  const stats = await (await fetch(`${base}/share?id=${sid}`, { headers: owner })).json() as Record<string, unknown>
  expect(stats).toMatchObject({ ids: 1, exp: null, visits: 1, reads: 2, devices: 1 })
  expect(stats.last as number).toBeGreaterThan(Date.now() - 5000)
  expect((await fetch(`${base}/share?id=${sid}`, { headers: share })).status).toBe(401)

  // Device cap: the first device opens the manifest (and again after a reload); a second one
  // is refused; a re-POST (folder edit) keeps the admitted device; file GETs stay open.
  const post = (body: object) => fetch(`${base}/share`, { method: "POST", headers: owner, body: JSON.stringify(body) })
  expect((await post({ id: sid, ids: ["o/aaa"], uses: 0 })).status).toBe(400)
  await post({ id: sid, ids: ["o/aaa"], uses: 1 })
  const device = (ua: string) => (path: string) => fetch(`${base}/sign?method=GET&path=${path}`, { headers: { ...share, "user-agent": ua } })
  const phone = device("phone"), laptop = device("laptop")
  expect((await phone(`/share/${sid}`)).status).toBe(200)
  expect((await phone(`/share/${sid}`)).status).toBe(200)
  expect((await laptop(`/share/${sid}`)).status).toBe(410)
  expect((await laptop("/o/aaa")).status).toBe(200)
  await post({ id: sid, ids: ["o/aaa"], uses: 1 })
  expect((await laptop(`/share/${sid}`)).status).toBe(410)
  expect((await phone(`/share/${sid}`)).status).toBe(200)
  expect(await (await fetch(`${base}/share?id=${sid}`, { headers: owner })).json()).toMatchObject({ uses: 1, used: 1 })

  await fetch(`${base}/share`, { method: "POST", headers: owner, body: JSON.stringify({ id: sid, ids: ["o/aaa"], exp: Date.now() - 1 }) })
  expect((await sign("GET", "/o/aaa")).status).toBe(410)
  expect((await fetch(`${base}/share?id=${sid}`, { method: "DELETE", headers: owner })).status).toBe(200)
  expect((await sign("GET", "/o/aaa")).status).toBe(404)
  expect((await fetch(`${base}/share?id=${sid}`, { method: "DELETE", headers: share })).status).toBe(401)
})

// Every account's objects come from the app's origin: a key named like a page must not become one.
test("an object named like a page comes back inert: no sniffing, sandboxed, a download", async () => {
  const port = freePort()
  const origin = `http://127.0.0.1:${port}`
  const token = await spawnLoggedIn(seedDummyAndRecovery(), port)
  const sign = async (method: string) => ((await (await fetch(`${origin}/sign?method=${method}&path=/page.html`, { headers: { authorization: `Bearer ${token}` } })).json()) as { url: string }).url
  expect((await fetch(origin + await sign("PUT"), { method: "PUT", body: "<!doctype html><script>1</script>" })).status).toBe(204)
  const r = await fetch(origin + await sign("GET"))
  expect({ status: r.status, nosniff: r.headers.get("x-content-type-options"), csp: r.headers.get("content-security-policy"), disposition: r.headers.get("content-disposition") })
    .toEqual({ status: 200, nosniff: "nosniff", csp: "sandbox; default-src 'none'", disposition: "attachment" })
})

test("past serve hands out the app, never its source, config or tests; a design page is its own, not the app's", async () => {
  const port = freePort()
  await waitHealth(port, spawnServer({ port, driveRoot: mkdtempSync(join(tmpdir(), "drive-authz-www-")) }))
  const paths = ["/", "/files", "/app.js", "/apps/photos/photos.js", "/sw.js", "/design/deck/", "/design/marketing/site.css", "/server/authz.ts", "/cli/past.ts", "/package.json", "/hosted/wrangler.jsonc", "/apps/photos/seek.test.js", "/design/tools/seek.py", "/.assetsignore"]
  const got = Object.fromEntries(await Promise.all(paths.map(async (p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`); await r.arrayBuffer(); return [p, r.status] })))
  expect(got).toEqual({ "/": 200, "/files": 200, "/app.js": 200, "/apps/photos/photos.js": 200, "/sw.js": 200, "/design/deck/": 200, "/design/marketing/site.css": 200, "/server/authz.ts": 404, "/cli/past.ts": 404, "/package.json": 404, "/hosted/wrangler.jsonc": 404, "/apps/photos/seek.test.js": 404, "/design/tools/seek.py": 404, "/.assetsignore": 404 })
  // Any app URL is the app's page; a design page under its own folder is that folder's index, never the app's.
  const script = async (p: string) => (await (await fetch(`http://127.0.0.1:${port}${p}`)).text()).match(/<script[^>]*src="([^"]+)"/)?.[1]
  expect([await script("/photos/2025"), await script("/design/deck/")]).toEqual(["app.js", "../board/board.js"])
})

// TLS_CERT/TLS_KEY: the same server over https (WebAuthn wants it on any host but localhost). A self-signed pair made here.
test("past serve with TLS_CERT/TLS_KEY answers over https, page and API alike", async () => {
  const dir = mkdtempSync(join(tmpdir(), "drive-authz-tls-"))
  const cert = join(dir, "cert.pem"), key = join(dir, "key.pem")
  expect(Bun.spawnSync(["openssl", "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes", "-keyout", key, "-out", cert, "-subj", "/CN=localhost", "-days", "1"], { stdout: "ignore", stderr: "ignore" }).exitCode).toBe(0)
  const port = freePort()
  const proc = spawnServer({ port, driveRoot: dir, tls: { cert, key } })
  const https = (p: string) => fetch(`https://127.0.0.1:${port}${p}`, { tls: { rejectUnauthorized: false } })
  const health = await Promise.race([
    (async () => { while (true) { try { const r = await https("/health"); if (r.ok) return r.json() } catch {} } })(),
    proc.exited.then((code) => { throw new Error(`server exited ${code} before https health`) }),
  ])
  expect(health).toEqual({ ok: true, creds: 0, recovery: false, store: "fs" })
  const app = await https("/app.js")
  expect([app.status, app.headers.get("content-type"), (await app.text()).startsWith("import")]).toEqual([200, "text/javascript; charset=utf-8", true])
})
