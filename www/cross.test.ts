import { afterAll, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

// Cross-device E2E on a "fake new env": local authorizer + tls front on https://drive.localhost
// (loopback via the macOS resolver — no /etc/hosts, no redeploy), throwaway fs store per scenario.
// A: desktop Chrome creates the drive (CDP virtual platform passkey, PRF), iOS simulator joins
//    with the recovery code, sees desktop's file, relaunches into device-code quick unlock.
// B: iOS simulator creates the drive (native passkey, simulator keychain), emits a recovery
//    code; desktop joins with it, enrolls its own passkey, then unlocks with that passkey.
// Requires: agent-browser, xcodebuild, xcodegen, port 443 free. B additionally needs the
// Simulator UI (Face ID enrollment is menu-only) — skipped on a locked/headless session.

process.env.NODE_TLS_REJECT_UNAUTHORIZED = "0" // dev cert; the simulator trusts it via add-root-cert

const ROOT = join(import.meta.dir, "..")
const ORIGIN = "https://drive.localhost"
const CODE_RE = /^[0-9a-f]{4}(-[0-9a-f]{4}){7}$/
// Dedicated simulator: deterministic Face ID control and no interference with the
// user's simulators. Created/booted lazily, kept for reuse across runs.
const SIM_NAME = "drive-cross"

const free443 = await fetch("https://127.0.0.1/health", { signal: AbortSignal.timeout(700) }).then(() => false, () => true)
const ENABLED = !!Bun.which("agent-browser") && !!Bun.which("xcodebuild") && !!Bun.which("xcodegen") && free443

function osa(script: string) {
  const p = Bun.spawnSync(["osascript", "-e", script])
  if (p.exitCode !== 0) throw new Error(`osascript: ${p.stderr.toString()}`)
  return p.stdout.toString().trim()
}
function ensureSim(): string {
  const list = JSON.parse(Bun.spawnSync(["xcrun", "simctl", "list", "devices", "-j"]).stdout.toString()) as
    { devices: Record<string, { name: string; udid: string; state: string }[]> }
  let dev = Object.values(list.devices).flat().find((d) => d.name === SIM_NAME)
  if (!dev) {
    const create = Bun.spawnSync(["xcrun", "simctl", "create", SIM_NAME, "iPhone 17 Pro"])
    if (create.exitCode !== 0) throw new Error(`simctl create: ${create.stderr.toString()}`)
    dev = { name: SIM_NAME, udid: create.stdout.toString().trim(), state: "Shutdown" }
  }
  if (dev.state !== "Booted") Bun.spawnSync(["xcrun", "simctl", "boot", dev.udid])
  Bun.spawnSync(["xcrun", "simctl", "bootstatus", dev.udid])
  return dev.udid
}
// The Face ID menu acts on the focused device window. On a locked or headless session
// Simulator draws no windows and the menu is a no-op — detect that and skip scenario B.
async function ensureSimWindow(): Promise<boolean> {
  const hasWindow = () => {
    const p = Bun.spawnSync(["osascript", "-e", `tell application "System Events" to tell process "Simulator" to count (windows whose title contains "${SIM_NAME}")`])
    return p.exitCode === 0 && Number(p.stdout.toString().trim()) > 0
  }
  if (hasWindow()) return true
  Bun.spawnSync(["open", "-a", "Simulator"])
  try {
    osa(`
      tell application "Simulator" to activate
      tell application "System Events"
        tell process "Simulator"
          click menu item "${SIM_NAME}" of menu 1 of menu item "Open Simulator" of menu 1 of menu bar item "File" of menu bar 1
        end tell
      end tell`)
  } catch { return false }
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    if (hasWindow()) return true
    await Bun.sleep(500) // waiting on the Simulator app to draw its device window
  }
  return false
}
// Simulator Face ID is menu-driven (Features ▸ Face ID); notifyutil no longer works on
// current runtimes. AppleScript reads the check mark, so enrollment is idempotent.
function faceId(item: string, onlyIfUnchecked = false) {
  osa(`
    tell application "Simulator" to activate
    tell application "System Events"
      tell process "Simulator"
        perform action "AXRaise" of (first window whose title contains "${SIM_NAME}")
        delay 0.2
        set mi to menu item "${item}" of menu 1 of menu item "Face ID" of menu 1 of menu bar item "Features" of menu bar 1
        if ${onlyIfUnchecked ? '(value of attribute "AXMenuItemMarkChar" of mi) is missing value' : "true"} then click mi
      end tell
    end tell`)
}

const UD = ENABLED ? ensureSim() : ""
const SIM_UI = ENABLED ? await ensureSimWindow() : false
if (ENABLED && !SIM_UI) console.warn("cross: Simulator UI unavailable (locked/headless session) — sim-first scenario skipped")

const children: { kill(): void }[] = []
const roots: string[] = []
const sockets: WebSocket[] = []
let pump = false
let built = false

afterAll(() => {
  pump = false
  for (const s of sockets) { try { s.close() } catch {} }
  for (const c of children) { try { c.kill() } catch {} }
  for (const s of ["crossA", "crossB"]) Bun.spawnSync(["agent-browser", "--session", s, "close"], { stdout: "ignore", stderr: "ignore" })
  for (const r of roots) { try { rmSync(r, { recursive: true, force: true }) } catch {} }
})

function ab(session: string, args: string[], timeoutMs = 8000) {
  const proc = Bun.spawnSync(["agent-browser", "--session", session, "--json", ...args], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, AGENT_BROWSER_DEFAULT_TIMEOUT: String(timeoutMs) },
  })
  const out = proc.stdout.toString().trim()
  if (proc.exitCode !== 0) throw new Error(`agent-browser ${args.join(" ")}\n${proc.stderr.toString()}\n${out}`)
  try { return JSON.parse(out) as { data?: { result?: unknown; cdpUrl?: string }; result?: unknown } } catch { return { result: out } }
}
const evalJs = (s: string, js: string) => ab(s, ["eval", "-b", Buffer.from(js).toString("base64")])
const evalStr = (s: string, js: string) => {
  const r = evalJs(s, js)
  return String(r?.data?.result ?? r?.result ?? r)
}

// ---- servers: authorizer on a throwaway store + tls front :443 ----
async function startEnv() {
  const port = 19500 + Math.floor(Math.random() * 400)
  const root = mkdtempSync(join(tmpdir(), "drive-cross-"))
  roots.push(root)
  const authz = Bun.spawn([process.execPath, join(ROOT, "server/index.ts")], {
    cwd: ROOT,
    env: { ...process.env, STORE: "fs", DRIVE_ROOT: root, PORT: String(port), ORIGINS: ORIGIN, TLS_CERT: "", TLS_KEY: "" },
    stdout: "ignore", stderr: "ignore", stdin: "ignore",
  })
  const tls = Bun.spawn([process.execPath, join(ROOT, "server/tls.ts")], {
    cwd: ROOT,
    env: { ...process.env, PORT: "443", UPSTREAM: `http://localhost:${port}` },
    stdout: "ignore", stderr: "ignore", stdin: "ignore",
  })
  children.push(authz, tls)
  const deadline = Date.now() + 15000
  while (Date.now() < deadline) {
    // Freshness check: a stale tls front from the previous scenario also answers on :443,
    // so require the empty-store signature, not just a 200.
    try {
      const r = await fetch(`${ORIGIN}/health`)
      const h = await r.json() as { creds: number; recovery: boolean }
      if (r.ok && h.creds === 0 && !h.recovery) return { authz, tls }
    } catch {}
    await Bun.sleep(150) // real processes booting; no clock to fake
  }
  throw new Error("env not healthy on :443")
}
async function stopEnv(env: { authz: { kill(): void }; tls: { kill(): void } }) {
  env.authz.kill()
  env.tls.kill()
  const deadline = Date.now() + 10000
  while (Date.now() < deadline) {
    try { await fetch("https://127.0.0.1/health", { signal: AbortSignal.timeout(500) }) } catch { return }
    await Bun.sleep(150) // waiting for :443 to actually close; next env must own it
  }
  throw new Error(":443 still occupied after teardown")
}

// ---- desktop: CDP virtual platform passkey (internal transport, UV, PRF) ----
type CdpTarget = { type: string; url: string; targetId: string }
async function attachWebauthn(session: string) {
  ab(session, ["open", "about:blank"])
  const cdp = ab(session, ["get", "cdp-url"])
  const wsUrl = String(cdp?.data?.cdpUrl ?? "")
  if (!wsUrl.startsWith("ws")) throw new Error(`no cdp url: ${wsUrl}`)
  const sock = new WebSocket(wsUrl)
  sockets.push(sock)
  const opened = Promise.withResolvers<void>()
  sock.onopen = () => opened.resolve()
  sock.onerror = () => opened.reject(new Error("cdp socket failed"))
  await opened.promise
  let seq = 0
  const waiting = new Map<number, { res: (v: unknown) => void; rej: (e: Error) => void }>()
  sock.onmessage = (ev) => {
    const m = JSON.parse(String(ev.data)) as { id?: number; result?: unknown; error?: { message: string } }
    const w = m.id ? waiting.get(m.id) : undefined
    if (!m.id || !w) return
    waiting.delete(m.id)
    m.error ? w.rej(new Error(m.error.message)) : w.res(m.result)
  }
  const send = (method: string, params: object = {}, sessionId?: string) => {
    const { promise, resolve, reject } = Promise.withResolvers<unknown>()
    const id = ++seq
    waiting.set(id, { res: resolve, rej: reject })
    sock.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }))
    return promise
  }
  // CDP payload shapes: protocol boundary, no schema worth carrying for a test.
  const { targetInfos } = await send("Target.getTargets") as { targetInfos: CdpTarget[] }
  const page = targetInfos.find((t) => t.type === "page" && t.url === "about:blank") ?? targetInfos.find((t) => t.type === "page")
  if (!page) throw new Error("no page target")
  const { sessionId } = await send("Target.attachToTarget", { targetId: page.targetId, flatten: true }) as { sessionId: string }
  await send("Security.setIgnoreCertificateErrors", { ignore: true }, sessionId)
  await send("Page.enable", {}, sessionId)
  await send("Page.addScriptToEvaluateOnNewDocument", {
    // Virtual authenticator reports as platform UV; accept the post-recovery passkey
    // offer so the enroll-after-code flow runs unattended (headless dialogs never render).
    source: "if (window.PublicKeyCredential) PublicKeyCredential.isUserVerifyingPlatformAuthenticatorAvailable = async () => true; window.confirm = () => true",
  }, sessionId)
  await send("WebAuthn.enable", {}, sessionId)
  await send("WebAuthn.addVirtualAuthenticator", {
    options: {
      protocol: "ctap2", ctap2Version: "ctap2_1", transport: "internal",
      hasResidentKey: true, hasUserVerification: true, isUserVerified: true,
      automaticPresenceSimulation: true, hasPrf: true,
    },
  }, sessionId)
}

// Kick an async page expression, poll its window slot, return the value.
function pageAsync(session: string, slot: string, body: string, timeoutMs = 30000) {
  evalJs(session, `window.${slot} = null; (async () => { ${body} })().then(v => window.${slot} = v ?? "ok", e => window.${slot} = "ERR:" + (e?.message ?? e))`)
  ab(session, ["wait", "--fn", `window.${slot} != null`], timeoutMs)
  const v = evalStr(session, `String(window.${slot})`)
  if (v.startsWith("ERR:")) throw new Error(`${slot} ${v}`)
  return v
}

// ---- simulator: Face ID pump + UI test runner ----
function simctl(...args: string[]) {
  Bun.spawnSync(["xcrun", "simctl", ...args], { stdout: "ignore", stderr: "ignore" })
}
async function startFaceIdPump() {
  if (pump) return
  if (!(await ensureSimWindow())) return // locked/headless session: no Face ID control, A still runs
  try { faceId("Enrolled", true) } catch {}
  pump = true
  void (async () => {
    while (pump) {
      try { faceId("Matching Face") } catch {}
      await Bun.sleep(2000) // resolves any pending simulator Face ID prompt; there is no event to await
    }
  })()
}
function ensureBuilt() {
  if (built) return
  simctl("keychain", UD, "add-root-cert", join(ROOT, "server/tls/cert.pem"))
  const gen = Bun.spawnSync(["xcodegen", "generate"], { cwd: join(ROOT, "ios"), stdout: "ignore", stderr: "ignore" })
  expect(gen.exitCode, "xcodegen").toBe(0)
  const build = Bun.spawnSync([
    "xcodebuild", "build-for-testing", "-project", "ios/Drive.xcodeproj", "-scheme", "Drive", "-destination", `id=${UD}`,
  ], { cwd: ROOT, stdout: "pipe", stderr: "pipe" })
  expect(build.exitCode, `build-for-testing\n${build.stderr.toString().slice(-2000)}`).toBe(0)
  built = true
}
function uiTest(name: string, env: Record<string, string>) {
  const proc = Bun.spawnSync([
    "xcodebuild", "test-without-building", "-project", "ios/Drive.xcodeproj", "-scheme", "Drive",
    "-destination", `id=${UD}`, `-only-testing:DriveUITests/CrossDevice/${name}`,
  ], {
    cwd: ROOT,
    env: { ...process.env, ...Object.fromEntries(Object.entries(env).map(([k, v]) => [`TEST_RUNNER_${k}`, v])) },
    stdout: "pipe", stderr: "pipe",
  })
  return { ok: proc.exitCode === 0, out: proc.stdout.toString() + proc.stderr.toString() }
}

test.if(ENABLED)("cross-device A: desktop creates, simulator joins with the code", async () => {
  ensureBuilt()
  await startFaceIdPump()
  const env = await startEnv()
  try {
  await attachWebauthn("crossA")
  ab("crossA", ["open", `${ORIGIN}/`])
  evalJs("crossA", "localStorage.clear(); sessionStorage.clear()")
  ab("crossA", ["open", `${ORIGIN}/`])
  ab("crossA", ["wait", "[data-act=unlock]"])
  ab("crossA", ["click", "[data-act=unlock]"])
  ab("crossA", ["wait", "--fn", "!document.querySelector('.lock') && document.querySelector('.hdr')"], 20000)

  pageAsync("crossA", "__put", `
    const { drive } = await import("/drive.js") // page module registry: the live singleton with mk
    const bytes = new TextEncoder().encode("hello from desktop")
    const id = drive.randId()
    await drive.put("/o/" + id, bytes)
    await drive.journal({ op: "put", id, path: "/from-desktop.txt", size: bytes.length, mtime: Date.now() })
  `)
  const code = pageAsync("crossA", "__code", `return (await import("/drive.js")).drive.makeRecovery()`)
  expect(code, "recovery code shape").toMatch(CODE_RE)

  const joined = uiTest("testJoinWithCode", { DRIVE_CODE: code, DRIVE_FILE: "from-desktop.txt" })
  expect(joined.ok, `iOS join failed\n${joined.out.slice(-3000)}`).toBe(true)
  } finally { await stopEnv(env) }
}, 600_000)

test.if(ENABLED && SIM_UI)("cross-device B: simulator creates, desktop joins with the code", async () => {
  ensureBuilt()
  if (!(await ensureSimWindow())) throw new Error("Simulator UI unavailable (locked session?) — rerun with the session unlocked")
  await startFaceIdPump()
  const env = await startEnv()
  try {
  const codeOut = join(tmpdir(), `drive-cross-code-${Date.now()}.txt`)
  const created = uiTest("testCreateFirstDevice", { DRIVE_CODE_OUT: codeOut })
  expect(created.ok, `iOS create failed\n${created.out.slice(-3000)}`).toBe(true)
  let code = ""
  try { code = readFileSync(codeOut, "utf8").trim() } catch {}
  if (!code) code = created.out.match(/DRIVE_CROSS_CODE=([0-9a-f-]{39})/)?.[1] ?? ""
  expect(code, "code from simulator").toMatch(CODE_RE)
  rmSync(codeOut, { force: true })

  await attachWebauthn("crossB")
  ab("crossB", ["open", `${ORIGIN}/`])
  evalJs("crossB", "localStorage.clear(); sessionStorage.clear()")
  ab("crossB", ["open", `${ORIGIN}/`])
  ab("crossB", ["wait", "[data-act=code]"])
  ab("crossB", ["click", "[data-act=code]"])
  ab("crossB", ["wait", "input.field"])
  ab("crossB", ["fill", "input.field", code])
  ab("crossB", ["click", ".go"])
  ab("crossB", ["wait", "--fn", "!document.querySelector('.lock') && document.querySelector('.hdr')"], 20000)

  // Joining by code offers a passkey (confirm auto-accepted): the desktop enrolls its
  // own virtual passkey unattended; wait for the server to see it, then unlock with it.
  const deadline = Date.now() + 20000
  while (Date.now() < deadline) {
    const h = await (await fetch(`${ORIGIN}/health`)).json() as { creds: number }
    if (h.creds >= 2) break
    await Bun.sleep(300) // polling the authorizer while the page enrolls in background
  }
  evalJs("crossB", "sessionStorage.clear()")
  ab("crossB", ["open", `${ORIGIN}/`])
  ab("crossB", ["wait", "[data-act=unlock]"])
  ab("crossB", ["click", "[data-act=unlock]"])
  ab("crossB", ["wait", "--fn", "!document.querySelector('.lock') && document.querySelector('.hdr')"], 20000)
  const health = await (await fetch(`${ORIGIN}/health`)).json() as { creds: number; recovery: boolean }
  expect(health.creds, "one passkey per device").toBe(2)
  expect(health.recovery, "recovery credential present").toBe(true)
  } finally { await stopEnv(env) }
}, 600_000)
