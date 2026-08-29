import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const ROOT = join(import.meta.dir, "..")
type Child = { kill(): void; exited: Promise<number> }
const children: Child[] = []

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

function spawnServer(opts: { port: number; driveRoot: string }) {
  const proc = Bun.spawn([process.execPath, join(import.meta.dir, "index.ts")], {
    cwd: ROOT,
    env: {
      ...process.env,
      STORE: "fs",
      DRIVE_ROOT: opts.driveRoot,
      PORT: String(opts.port),
      TLS_CERT: "",
      TLS_KEY: "",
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

const portSeeded = 18000 + Math.floor(Math.random() * 500)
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
  const portEmpty = 18500 + Math.floor(Math.random() * 499)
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

function seedDummyAndRecovery() {
  const root = mkdtempSync(join(tmpdir(), "drive-authz-recov-"))
  mkdirSync(join(root, ".auth"), { recursive: true })
  writeFileSync(join(root, ".auth", "state.json"), JSON.stringify({
    dummy: { pub: "AA", label: "t", counter: 0, at: 0 },
    recovery: { pub: "", envelope: "orig-env", proof: origProof, label: "recovery", counter: 0, at: 0 },
  }))
  return root
}

async function spawnLoggedIn(driveRoot: string, port: number) {
  const proc = spawnServer({ port, driveRoot })
  await waitHealth(port, proc)
  const r = await fetch(`http://127.0.0.1:${port}/recover`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ proof: origProof }),
  })
  const body = await r.json() as { token?: string }
  if (!body.token) throw new Error("recover did not mint a token")
  return body.token
}

test("POST /recovery is 409 while the unlabeled slot exists", async () => {
  const root = seedDummyAndRecovery()
  const port = 19000 + Math.floor(Math.random() * 400)
  const token = await spawnLoggedIn(root, port)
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

test("DELETE /cred?id=recovery then POST /recovery writes a new slot", async () => {
  const root = seedDummyAndRecovery()
  const port = 19400 + Math.floor(Math.random() * 400)
  const token = await spawnLoggedIn(root, port)
  const del = await fetch(`http://127.0.0.1:${port}/cred?id=recovery`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  })
  expect(del.status).toBe(200)
  const r = await fetch(`http://127.0.0.1:${port}/recovery`, {
    method: "POST",
    headers: { "content-type": "application/json", authorization: `Bearer ${token}` },
    body: JSON.stringify({ envelope: "new-env", proof: "new-proof" }),
  })
  expect(r.status).toBe(200)
  expect(await r.json()).toEqual({ ok: true, id: "recovery" })
})

test("POST /recovery labeled slots 409 on the same label", async () => {
  const root = seedDummyAndRecovery()
  const port = 19800 + Math.floor(Math.random() * 400)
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

test("concurrent POST /recovery: one 200, one 409, one proof persisted", async () => {
  const root = seedDummyAndRecovery()
  const port = 20200 + Math.floor(Math.random() * 400)
  const token = await spawnLoggedIn(root, port)
  const headers = { "content-type": "application/json", authorization: `Bearer ${token}` }
  const del = await fetch(`http://127.0.0.1:${port}/cred?id=recovery`, {
    method: "DELETE",
    headers: { authorization: `Bearer ${token}` },
  })
  expect(del.status).toBe(200)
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
  expect(statuses).toEqual([200, 409])
  const winner = a.status === 200 ? a : b
  expect(await winner.json()).toEqual({ ok: true, id: "recovery" })
  const raw = readFileSync(join(root, ".auth", "state.json"), "utf8")
  expect(["proof-a", "proof-b"].filter((p) => raw.includes(p))).toHaveLength(1)
})

test("GET / and /photos serve the same app", async () => {
  const a = await fetch(`http://127.0.0.1:${portSeeded}/`)
  const b = await fetch(`http://127.0.0.1:${portSeeded}/photos`)
  const js = await fetch(`http://127.0.0.1:${portSeeded}/app.js`)
  expect(a.headers.get("content-type")).toContain("text/html")
  expect(await a.text()).toContain("/app.js")
  expect(await b.text()).toContain("/app.js")
  expect(js.ok).toBe(true)
  expect(js.headers.get("content-type")).toContain("javascript")
})
