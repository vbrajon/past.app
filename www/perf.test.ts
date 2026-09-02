// Photo-gallery performance harness. Spawns the fs authorizer behind a fixed-latency
// proxy (models prod RTT), seeds a 6-year library (thumbs everywhere except the oldest
// year — exercises the 404 → full-original fallback), then measures three scenarios in
// a real browser: cold boot, seek to the thumbless year, warm reload.
// Results are appended to PERF.md — the perf journal.
import { afterAll, expect, test } from "bun:test"
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { mkdtempSync } from "node:fs"
import { drive } from "./drive.js"

const ROOT = join(import.meta.dir, "..")
const LATENCY_MS = 40 // per request, models prod (measured /sign avg 110ms on drive.past.app)
const YEARS = [2024, 2023, 2022, 2021, 2020, 2019]
const PER_MONTH = 25
const THUMBLESS_YEAR = 2019 // no t/<id> seeded: 404 → fallback path

const children: { kill(): void }[] = []
afterAll(() => {
  for (const c of children) {
    try { c.kill() } catch {}
  }
  Bun.spawnSync(["agent-browser", "--session", "perf", "close"], { stdout: "ignore", stderr: "ignore" })
})

function ab(args: string[]): unknown {
  const proc = Bun.spawnSync(["agent-browser", "--session", "perf", "--json", ...args], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AGENT_BROWSER_DEFAULT_TIMEOUT: "30000" },
  })
  const out = proc.stdout.toString().trim()
  if (proc.exitCode !== 0) throw new Error(`agent-browser ${args.join(" ")}\n${proc.stderr.toString()}\n${out}`)
  if (!out) return null
  try { return JSON.parse(out) } catch { return out }
}

function evalJs(js: string): unknown {
  const r = ab(["eval", "-b", Buffer.from(js).toString("base64")])
  let v: unknown = r
  if (r && typeof r === "object") {
    const data = "data" in r ? r.data : undefined
    v = data && typeof data === "object" && "result" in data ? data.result : "result" in r ? r.result : r
  }
  while (typeof v === "string") {
    try { v = JSON.parse(v) } catch { break }
  }
  return v
}


// --- fixtures ---
// pad(base, size): insert a COM segment after SOI — stays a valid JPEG of target weight.
function pad(base: Uint8Array, size: number): Uint8Array {
  const n = Math.max(0, size - base.length - 4)
  const out = new Uint8Array(base.length + 4 + n)
  out.set(base.slice(0, 2), 0) // SOI
  out[2] = 0xff; out[3] = 0xfe // COM
  out[4] = ((n + 2) >> 8) & 0xff; out[5] = (n + 2) & 0xff
  out.set(base.slice(2), 6 + n)
  return out
}

async function hkdfBits(secret: Uint8Array, info: string) {
  const k = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"])
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode(info) },
    k, 256,
  ))
}

// --- authorizer (direct) + latency proxy (what the browser talks to) ---
const port = 19500 + Math.floor(Math.random() * 400)
const proxyPort = port + 1000
const origin = `http://127.0.0.1:${port}`
const proxyOrigin = `http://127.0.0.1:${proxyPort}`
const driveRoot = mkdtempSync(join(tmpdir(), "drive-perf-"))

drive.mk = crypto.getRandomValues(new Uint8Array(32))
const rawCode = [...crypto.getRandomValues(new Uint8Array(16))].map((b) => b.toString(16).padStart(2, "0")).join("")
const material = new TextEncoder().encode(rawCode)
const envelope = await drive.sealMK(material)
const proof = Buffer.from(await hkdfBits(material, "drive-recovery-proof")).toString("base64url")
mkdirSync(join(driveRoot, ".auth"), { recursive: true })
writeFileSync(join(driveRoot, ".auth", "state.json"), JSON.stringify({
  recovery: { pub: "", envelope, proof, label: "recovery", counter: 0, at: Date.now() },
}))
const code = rawCode.match(/.{4}/g)!.join("-")

const proc = Bun.spawn([process.execPath, join(ROOT, "server/index.ts")], {
  cwd: ROOT,
  env: { ...process.env, STORE: "fs", DRIVE_ROOT: driveRoot, PORT: String(port), ORIGINS: `${origin},${proxyOrigin}`, TLS_CERT: "", TLS_KEY: "" },
  stdout: "ignore",
  stderr: "ignore",
  stdin: "ignore",
})
children.push(proc)
await (async () => {
  while (true) {
    try { if ((await fetch(`${origin}/health`)).ok) return } catch {}
    await Bun.sleep(20)
  }
})()

// The proxy MUST live in its own process: spawnSync(agent-browser …) blocks this
// process's event loop while the browser loads the page — an in-process proxy deadlocks.
const PROXY_SRC = `Bun.serve({
  port: ${proxyPort},
  hostname: "127.0.0.1",
  async fetch(req) {
    await Bun.sleep(${LATENCY_MS})
    const url = new URL(req.url)
    return fetch(${JSON.stringify(origin)} + url.pathname + url.search, { method: req.method, headers: req.headers, body: req.body, redirect: "manual" })
  },
})`
children.push(Bun.spawn([process.execPath, "-e", PROXY_SRC], { stdout: "ignore", stderr: "ignore", stdin: "ignore" }))
await (async () => {
  while (true) {
    try { if ((await fetch(`${proxyOrigin}/health`)).ok) return } catch {}
    await Bun.sleep(20)
  }
})()

// --- seed: unlock test-process client against the direct origin, write index + objects ---
{
  const real = globalThis.fetch.bind(globalThis)
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input === "string" && input.startsWith("/")) input = origin + input
    return real(input, init)
  }) as typeof fetch
  await drive.recover(code)
}
// Real gradient JPEGs + their matching packed placeholders, generated in the browser
// (canvas): the blur→sharp crossfade in screenshots reflects what users see.
ab(["set", "viewport", "1280", "800"])
ab(["open", "about:blank"])
const variants = evalJs(`(() => {
  const out = []
  for (let k = 0; k < 8; k++) {
    const c = document.createElement("canvas")
    c.width = c.height = 96
    const g = c.getContext("2d")
    const gr = g.createLinearGradient(0, 0, 96, 96)
    gr.addColorStop(0, "hsl(" + k * 45 + ",65%,60%)")
    gr.addColorStop(1, "hsl(" + (k * 45 + 130) + ",55%,30%)")
    g.fillStyle = gr
    g.fillRect(0, 0, 96, 96)
    g.fillStyle = "rgba(255,255,255,.55)"
    g.beginPath()
    g.arc(24 + k * 6, 38, 13, 0, 7)
    g.fill()
    const s = document.createElement("canvas")
    s.width = 8
    s.height = 8
    const sg = s.getContext("2d")
    sg.drawImage(c, 0, 0, 8, 8)
    const d = sg.getImageData(0, 0, 8, 8).data
    const b = [8, 8]
    for (let i = 0; i < d.length; i += 4) b.push(d[i], d[i + 1], d[i + 2])
    out.push({ jpeg: c.toDataURL("image/jpeg", 0.8).split(",")[1], ph: btoa(String.fromCharCode(...b)) })
  }
  return JSON.stringify(out)
})()`) as { jpeg: string; ph: string }[]

const entries: Record<string, { path: string; size: number; mtime: number; ph: string }> = {}
const ids: { id: string; year: number; v: number }[] = []
{
  let n = 0
  for (const y of YEARS) {
    for (let m = 12; m >= 1; m--) {
      for (let d = 1; d <= PER_MONTH; d++) {
        const id = `p${String(n++).padStart(5, "0")}`
        entries[id] = { path: `/photos/${y}/${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}.jpg`, size: 1_500_000, mtime: Date.UTC(y, m - 1, d, 12), ph: variants[n % 8].ph }
        ids.push({ id, year: y, v: n % 8 })
      }
    }
  }
}
await drive.compact({ entries }, "")

const thumbs = variants.map((x) => pad(Uint8Array.from(Buffer.from(x.jpeg, "base64")), 25_000))
const originals = variants.map((x) => pad(Uint8Array.from(Buffer.from(x.jpeg, "base64")), 150_000))
{
  const jobs = ids.map(({ id, year, v }) => () =>
    year === THUMBLESS_YEAR ? drive.put(`/o/${id}`, originals[v]) : drive.put(`/t/${id}`, thumbs[v]))
  let i = 0
  await Promise.all(Array.from({ length: 32 }, async () => {
    while (i < jobs.length) await jobs[i++]()
  }))
}

// --- in-page probe: 100ms snapshots + network counters (installed right after open) ---
const PROBE = `(() => {
  if (window.__perf) return "already"
  performance.setResourceTimingBufferSize(20000)
  const P = window.__perf = { snaps: [], net: { sign: 0, t: 0, o: 0, put: 0, s404: 0 }, installedAt: Math.round(performance.now()) }
  const f = window.fetch.bind(window)
  window.fetch = async (input, init) => {
    const u = String(typeof input === "string" ? input : (input && input.url) || "")
    const m = ((init && init.method) || "GET").toUpperCase()
    const r = await f(input, init)
    if (u.includes("/sign")) P.net.sign++
    else if (u.includes("/o/t/")) { if (m === "PUT") P.net.put++; else P.net.t++ }
    else if (u.includes("/o/p") || u.includes("/o/o/")) P.net.o++
    if (r.status === 404) P.net.s404++
    return r
  }
  setInterval(() => {
    const im = [...document.querySelectorAll("#scroller img[data-pid]")]
    const vis = im.filter((i) => { const r = i.getBoundingClientRect(); return r.bottom > 0 && r.top < innerHeight })
    const s = { t: Math.round(performance.now()), tiles: document.querySelectorAll(".th").length,
      blur: document.querySelectorAll(".th img.blur").length,
      src: im.filter((i) => i.getAttribute("src")).length, vis: vis.length, visSrc: vis.filter((i) => i.getAttribute("src")).length }
    const last = P.snaps[P.snaps.length - 1]
    if (!last || ["tiles", "blur", "src", "vis", "visSrc"].some((k) => last[k] !== s[k])) P.snaps.push(s)
  }, 100)
  return "ok"
})()`

type Snap = { t: number; tiles: number; blur: number; src: number; vis: number; visSrc: number }
type Net = { sign: number; t: number; o: number; put: number; s404: number }
type Probe = { snaps: Snap[]; net: Net; installedAt: number }

function readProbe(): Probe {
  return evalJs(`JSON.stringify(window.__perf)`) as Probe
}
function marks(): Record<string, number> {
  return evalJs(`JSON.stringify(Object.fromEntries(["boot:cache-paint", "photos:grid", "photos:first-thumb"].map((n) => [n, Math.round(performance.getEntriesByName(n)[0]?.startTime ?? -1)])))`) as Record<string, number>
}
// Perf harness runs against real wall-clock latency (proxy sleeps per request), so
// real waits are the point here — fake timers cannot advance the browser under test.
function waitVisibleLoaded(timeoutMs: number) {
  ab(["wait", "--fn", "(() => { const s = window.__perf && window.__perf.snaps[window.__perf.snaps.length-1]; return !!s && s.vis > 0 && s.visSrc === s.vis })()", "--timeout", String(timeoutMs)])
}
function firstAt(snaps: Snap[], pred: (s: Snap) => boolean): number | null {
  const s = snaps.find(pred)
  return s ? s.t : null
}

const results: Record<string, Record<string, number | string>> = {}

test("photo gallery performance", async () => {
  ab(["set", "viewport", "1280", "800"])

  // S1 — cold boot straight into /photos
  ab(["open", `${proxyOrigin}/photos?code=${encodeURIComponent(code)}`])
  evalJs(PROBE)
  ab(["screenshot", join(ROOT, "flow", "perf-blur.png")]) // mid-load: blurry placeholders under streaming thumbs
  waitVisibleLoaded(60_000)
  ab(["screenshot", join(ROOT, "flow", "perf-loaded.png")])
  await Bun.sleep(400)
  {
    const p = readProbe()
    const mk = marks()
    const blur = firstAt(p.snaps, (s) => s.blur > 0)
    const all = firstAt(p.snaps, (s) => s.vis > 0 && s.visSrc === s.vis)
    results.cold = { "probe(ms)": p.installedAt, "grid(ms)": mk["photos:grid"], "blur(ms)": blur ?? -1, "first-thumb(ms)": mk["photos:first-thumb"], "visible-full(ms)": all ?? -1, signs: p.net.sign, "get-t": p.net.t, "get-orig": p.net.o, "404": p.net.s404 }
    expect(all).not.toBeNull()
    expect(p.net.s404).toBe(0) // recent years all have thumbs
    // fixture sanity: padded JPEG must actually decode
    const dec = evalJs(`(async () => { const i = document.querySelector('#scroller img[data-pid][src]'); if (!i) return "none"; await i.decode().catch(e => { throw e }); return i.naturalWidth > 0 ? "ok" : "zero" })()`)
    expect(dec).toBe("ok")
  }

  // S2 — rail seek to the thumbless year (404 → full-original fallback).
  // t0, click and fresh-tile count happen in ONE eval: loads need ≥1 proxy RTT, so
  // pending0 is sampled before any completes; the settle gate requires t > t0 + 150.
  const seek = evalJs(`(() => {
    window.__perf.snaps = []; window.__perf.net = { sign: 0, t: 0, o: 0, put: 0, s404: 0 }
    window.__seek0 = Math.round(performance.now())
    const r = [...document.querySelectorAll('#rail .rail-y')].at(-1)
    r.dispatchEvent(new MouseEvent('click', { bubbles: true, clientY: r.getBoundingClientRect().top + 2 }))
    const im = [...document.querySelectorAll('#scroller img[data-pid]')]
    const pending0 = im.filter((i) => { const b = i.getBoundingClientRect(); return b.bottom > 0 && b.top < innerHeight && !i.getAttribute('src') }).length
    return JSON.stringify({ t0: window.__seek0, pending0 })
  })()`) as { t0: number; pending0: number }
  ab(["wait", "--fn", "(() => { if (performance.now() < window.__seek0 + 150) return false; const im = [...document.querySelectorAll('#scroller img[data-pid]')]; const vis = im.filter((i) => { const b = i.getBoundingClientRect(); return b.bottom > 0 && b.top < innerHeight }); return vis.length > 0 && vis.every((i) => i.getAttribute('src')) })()", "--timeout", "120000"])
  await Bun.sleep(400)
  {
    const p = readProbe()
    const after = p.snaps.filter((s) => s.t > seek.t0)
    const all = after.find((s) => s.vis > 0 && s.visSrc === s.vis)
    const maxPending = Math.max(0, ...after.map((s) => s.vis - s.visSrc))
    results.seek = { "visible-full(ms)": all ? all.t - seek.t0 : -1, pending: maxPending, signs: p.net.sign, "get-t": p.net.t, "get-orig": p.net.o, "put-t": p.net.put, "404": p.net.s404 }
    expect(all).toBeDefined()
  }

  // S3 — warm reload (same tab: sessionStorage session survives, caches apply)
  ab(["open", `${proxyOrigin}/photos`])
  evalJs(PROBE)
  waitVisibleLoaded(60_000)
  await Bun.sleep(400)
  {
    const p = readProbe()
    const mk = marks()
    const all = firstAt(p.snaps, (s) => s.vis > 0 && s.visSrc === s.vis)
    results.warm = { "probe(ms)": p.installedAt, "grid(ms)": mk["photos:grid"], "blur(ms)": mk["boot:cache-paint"], "first-thumb(ms)": mk["photos:first-thumb"], "visible-full(ms)": all ?? -1, signs: p.net.sign, "get-t": p.net.t, "get-orig": p.net.o, "404": p.net.s404 }
    expect(all).not.toBeNull()
  }

  // append to the perf journal
  const stamp = new Date().toISOString().slice(0, 16).replace("T", " ")
  const git = Bun.spawnSync(["git", "rev-parse", "--short", "HEAD"], { cwd: ROOT }).stdout.toString().trim() || "?"
  const lines = [`\n### ${stamp} — ${git} (${ids.length} photos, ${LATENCY_MS}ms RTT, ${YEARS.at(-1)} sans vignettes)\n`]
  lines.push(`| scénario | ${Object.keys(results.cold).join(" | ")} |`)
  lines.push(`|---|${Object.keys(results.cold).map(() => "---").join("|")}|`)
  for (const [name, r] of Object.entries(results)) {
    lines.push(`| ${name} | ${Object.keys(results.cold).map((k) => r[k] ?? "—").join(" | ")} |`)
  }
  appendFileSync(join(ROOT, "PERF.md"), lines.join("\n") + "\n")
  console.log(lines.join("\n"))
}, 300_000)
