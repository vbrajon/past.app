import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { drive } from "./drive.js"

const ROOT = join(import.meta.dir, "..")
const OUT = join(ROOT, "flow")
mkdirSync(OUT, { recursive: true })

const children: { kill(): void }[] = []
afterAll(() => {
  for (const c of children) {
    try { c.kill() } catch {}
  }
  for (const s of ["desk", "phone"]) {
    Bun.spawnSync(["agent-browser", "--session", s, "close"], { stdout: "ignore", stderr: "ignore" })
  }
})

function ab(session: string, args: string[]) {
  const proc = Bun.spawnSync(["agent-browser", "--session", session, "--json", ...args], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      AGENT_BROWSER_COLOR_SCHEME: "dark",
      AGENT_BROWSER_SCREENSHOT_DIR: OUT,
      AGENT_BROWSER_DEFAULT_TIMEOUT: "8000",
    },
  })
  const out = proc.stdout.toString().trim()
  const err = proc.stderr.toString().trim()
  if (proc.exitCode !== 0) throw new Error(`agent-browser ${args.join(" ")}\n${err}\n${out}`)
  if (!out) return null
  try { return JSON.parse(out) } catch { return out }
}

function evalJs(session: string, js: string) {
  return ab(session, ["eval", "-b", Buffer.from(js).toString("base64")])
}

const METRICS = `(() => {
  const hdr = document.querySelector(".hdr")?.getBoundingClientRect()
  const rail = document.querySelector("#rail")?.getBoundingClientRect()
  return {
    text: document.body.innerText.slice(0, 400),
    title: document.querySelector(".ttl .app")?.textContent ?? "",
    place: document.querySelector(".ttl .place")?.textContent ?? "",
    hdrBg: document.querySelector(".hdr") ? getComputedStyle(document.querySelector(".hdr")).backgroundColor : "",
    hdrBottom: hdr ? Math.round(hdr.bottom) : null,
    railTop: rail ? Math.round(rail.top) : null,
    years: [...document.querySelectorAll(".rail-y")].map((el) => el.innerText.trim()),
    mosaics: document.querySelectorAll(".mosaic").length,
    tiles: document.querySelectorAll(".th").length,
    rows: [...document.querySelectorAll(".q-row .name")].map((el) => el.textContent),
    lock: !!document.querySelector(".lock"),
    field: !!document.querySelector("input.field"),
    palette: !!document.querySelector(".palette"),
    switcher: !!document.querySelector(".sw-row"),
    scroll: document.getElementById("scroller")?.scrollTop ?? 0,
  }
})()`

function metrics(session: string) {
  const r = evalJs(session, METRICS)
  const v = r?.data?.result ?? r?.result ?? r
  return typeof v === "string" ? JSON.parse(v) : v
}

const port = 19000 + Math.floor(Math.random() * 400)
const driveRoot = mkdtempSync(join(tmpdir(), "drive-flow-"))
const origin = `http://127.0.0.1:${port}`

function seedEntries() {
  const entries: Record<string, { path: string; size: number; mtime: number }> = {}
  let n = 0
  for (let y = 2024; y >= 2019; y--) {
    for (let m = 12; m >= 1; m--) {
      const count = m === 7 ? 28 : 12
      for (let d = 1; d <= count; d++) {
        const id = "p" + n++
        const mm = String(m).padStart(2, "0")
        const dd = String(d).padStart(2, "0")
        entries[id] = { path: `/photos/${y}/${y}-${mm}-${dd}.jpg`, size: 1_800_000 + n * 97, mtime: Date.UTC(y, m - 1, d) }
      }
    }
  }
  for (const [folder, count] of [["Archive", 48], ["Notes", 12], ["Music", 30], ["Videos", 9]] as const) {
    for (let i = 1; i <= count; i++) {
      entries["f" + n++] = { path: `/${folder}/item-${String(i).padStart(2, "0")}`, size: 4096 * i, mtime: Date.now() - i * 86400000 }
    }
  }
  return entries
}

async function hkdfBits(secret: Uint8Array, info: string) {
  const k = await crypto.subtle.importKey("raw", secret, "HKDF", false, ["deriveBits"])
  return new Uint8Array(await crypto.subtle.deriveBits(
    { name: "HKDF", hash: "SHA-256", salt: new Uint8Array(32), info: new TextEncoder().encode(info) },
    k, 256,
  ))
}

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
  env: { ...process.env, STORE: "fs", DRIVE_ROOT: driveRoot, PORT: String(port), TLS_CERT: "", TLS_KEY: "" },
  stdout: "ignore",
  stderr: "ignore",
  stdin: "ignore",
})
children.push(proc)
{
  const health = (async () => {
    while (true) {
      try { if ((await fetch(`${origin}/health`)).ok) return } catch {}
    }
  })()
  const died = proc.exited.then((code: number) => { throw new Error(`authz exited ${code} before health`) })
  await Promise.race([health, died])
}

{
  const real = globalThis.fetch.bind(globalThis)
  globalThis.fetch = ((input: RequestInfo | URL, init?: RequestInit) => {
    if (typeof input === "string" && input.startsWith("/")) input = origin + input
    return real(input, init)
  }) as typeof fetch
  await drive.recover(code)
  await drive.compact(seedEntries(), "")
}

const base = origin
const shots: { name: string; file: string; note: string }[] = []
const checks: { name: string; ok: boolean; detail: string }[] = []
function check(name: string, ok: boolean, detail = "") {
  checks.push({ name, ok, detail })
}

test("web flow screenshots + layout contracts", async () => {
  ab("desk", ["set", "viewport", "1440", "900"])
  ab("desk", ["open", `${base}/`])
  ab("desk", ["wait", "--fn", "document.querySelector('.lock')"])
  let m = metrics("desk")
  check("desktop lock", !!(m.lock && String(m.text).includes("Unlock")), String(m.text).slice(0, 80))
  ab("desk", ["screenshot", join(OUT, "desktop-01-lock.png")])
  shots.push({ name: "desktop-01-lock", file: "desktop-01-lock.png", note: "Lock — mark, Drive, Unlock" })

  evalJs("desk", `window.__drvCreate = false; if (navigator.credentials) navigator.credentials.create = async () => { window.__drvCreate = true; throw new Error("create must not run"); };`)
  ab("desk", ["click", "[data-act=code]"])
  ab("desk", ["wait", "--fn", "document.querySelector('input.field')"])
  m = metrics("desk")
  check("desktop code field after Recovery code", !!m.field)
  ab("desk", ["screenshot", join(OUT, "desktop-02-code.png")])
  shots.push({ name: "desktop-02-code", file: "desktop-02-code.png", note: "Recovery code field" })

  ab("desk", ["fill", "input.field", "ffff"])
  ab("desk", ["click", ".go"])
  ab("desk", ["wait", "--fn", "document.querySelector('.err')"])
  ab("desk", ["screenshot", join(OUT, "desktop-03-code-error.png")])
  shots.push({ name: "desktop-03-code-error", file: "desktop-03-code-error.png", note: "Bad code error" })

  ab("desk", ["fill", "input.field", code])
  ab("desk", ["click", ".go"])
  ab("desk", ["wait", "--fn", "document.querySelector('.sw-row')"])
  m = metrics("desk")
  check("desktop recover via field click", !!(m.switcher && String(m.text).includes("Files")))
  const created = evalJs("desk", "String(window.__drvCreate)")
  check("desktop recover did not call credentials.create", String(created?.data?.result ?? created) === "false", JSON.stringify(created))
  ab("desk", ["screenshot", join(OUT, "desktop-03b-recover-click.png")])
  shots.push({ name: "desktop-03b-recover-click", file: "desktop-03b-recover-click.png", note: "Valid recovery via Recovery code + Unlock" })


  ab("desk", ["open", `${base}/?code=${encodeURIComponent(code)}`])
  ab("desk", ["wait", "--fn", "document.querySelector('.sw-row')"])
  m = metrics("desk")
  check("desktop switcher", !!(m.switcher && String(m.text).includes("Files") && String(m.text).includes("Photos")))
  ab("desk", ["screenshot", join(OUT, "desktop-04-switcher.png")])
  shots.push({ name: "desktop-04-switcher", file: "desktop-04-switcher.png", note: "Desktop home switcher" })

  evalJs("desk", `[...document.querySelectorAll(".sw-row")].find(b => b.textContent.trim()==="Files")?.click()`)
  ab("desk", ["wait", "--fn", "document.querySelector('.q-row')"])
  m = metrics("desk")
  check("desktop files roots", !!(m.rows?.includes("Archive") && m.rows?.includes("Photos")), (m.rows ?? []).join(","))
  check("desktop files not doubled", (m.rows ?? []).filter((n: string) => n === "Archive").length === 1, (m.rows ?? []).join(","))
  check("desktop header bg dark", m.hdrBg === "rgb(12, 12, 11)", String(m.hdrBg))
  ab("desk", ["screenshot", join(OUT, "desktop-05-files.png")])
  shots.push({ name: "desktop-05-files", file: "desktop-05-files.png", note: "Files list at / — one column" })

  evalJs("desk", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="Photos")?.click()`)
  ab("desk", ["wait", "--fn", `[...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="2019"||el.textContent==="2024")`])
  m = metrics("desk")
  check("desktop files → Photos years", !!(m.rows?.some((n: string) => n === "2019" || n === "2024")), (m.rows ?? []).join(","))
  ab("desk", ["screenshot", join(OUT, "desktop-06-files-photos.png")])
  shots.push({ name: "desktop-06-files-photos", file: "desktop-06-files-photos.png", note: "Files / Photos years" })

  ab("desk", ["open", `${base}/photos?code=${encodeURIComponent(code)}`])
  ab("desk", ["wait", "--fn", "document.querySelector('.th') && document.querySelector('#rail')"])
  m = metrics("desk")
  check("desktop photos rail below header", m.railTop != null && m.hdrBottom != null && m.railTop >= m.hdrBottom - 1, `hdr=${m.hdrBottom} rail=${m.railTop}`)
  check("desktop photos years", (m.years ?? []).join(" ") === "2024 2023 2022 2021 2020 2019", (m.years ?? []).join(","))
  check("desktop photos tiles", m.tiles > 10, String(m.tiles))
  ab("desk", ["screenshot", join(OUT, "desktop-06-photos.png")])
  shots.push({ name: "desktop-06-photos", file: "desktop-06-photos.png", note: "Photos mosaic + year rail" })

  evalJs("desk", `document.querySelector(".rail-y:last-child").click()`)
  m = metrics("desk")
  check("desktop rail seek scrolls", m.scroll > 1000, String(m.scroll))
  check("desktop rail seek updates place", /2019/.test(String(m.place) + String(m.text)), String(m.place))
  ab("desk", ["screenshot", join(OUT, "desktop-07-photos-seek.png")])
  shots.push({ name: "desktop-07-photos-seek", file: "desktop-07-photos-seek.png", note: "Rail seek → 2019" })


  evalJs("desk", `window.dispatchEvent(new KeyboardEvent("keydown",{key:"k",metaKey:true,bubbles:true}))`)
  ab("desk", ["wait", "--fn", "document.querySelector('.palette')"])
  m = metrics("desk")
  check("desktop palette", !!m.palette)
  ab("desk", ["screenshot", join(OUT, "desktop-08-palette.png")])
  shots.push({ name: "desktop-08-palette", file: "desktop-08-palette.png", note: "Command palette" })

  ab("phone", ["set", "viewport", "390", "844"])
  ab("phone", ["open", `${base}/?code=${encodeURIComponent(code)}`])
  ab("phone", ["wait", "--fn", "document.querySelector('.sw-row')"])
  m = metrics("phone")
  check("phone switcher", !!(m.switcher && String(m.text).includes("Files") && String(m.text).includes("Photos")))
  ab("phone", ["screenshot", join(OUT, "phone-01-switcher.png")])
  shots.push({ name: "phone-01-switcher", file: "phone-01-switcher.png", note: "Phone home switcher" })

  evalJs("phone", `[...document.querySelectorAll(".sw-row")].find(b => b.textContent.trim()==="Files")?.click()`)
  ab("phone", ["wait", "--fn", "document.querySelector('.q-row')"])
  ab("phone", ["screenshot", join(OUT, "phone-02-files.png")])
  shots.push({ name: "phone-02-files", file: "phone-02-files.png", note: "Phone Files list" })

  ab("phone", ["open", `${base}/photos?code=${encodeURIComponent(code)}`])
  ab("phone", ["wait", "--fn", "document.querySelector('.th') && document.querySelector('#rail')"])
  m = metrics("phone")
  check("phone photos rail below header", m.railTop != null && m.hdrBottom != null && m.railTop >= m.hdrBottom - 1, `hdr=${m.hdrBottom} rail=${m.railTop}`)
  ab("phone", ["screenshot", join(OUT, "phone-03-photos.png")])
  shots.push({ name: "phone-03-photos", file: "phone-03-photos.png", note: "Phone Photos + rail" })

  evalJs("phone", `document.querySelector(".rail-y:last-child").click()`)
  m = metrics("phone")
  check("phone rail seek", m.scroll > 500, String(m.scroll))
  ab("phone", ["screenshot", join(OUT, "phone-04-photos-seek.png")])
  shots.push({ name: "phone-04-photos-seek", file: "phone-04-photos-seek.png", note: "Phone rail seek" })

  // cross-device: a second writer journals into /Notes; the open session converges without reload
  ab("desk", ["open", `${base}/drive?code=${encodeURIComponent(code)}`])
  ab("desk", ["wait", "--fn", "document.querySelector('.q-row')"])
  evalJs("desk", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="Notes")?.click()`)
  ab("desk", ["wait", "--fn", `[...document.querySelectorAll(".q-row .name")].some(el => el.textContent?.startsWith("item-"))`])
  const xbytes = new TextEncoder().encode("hello from device B")
  const xid = drive.randId()
  await drive.put(`/o/${xid}`, xbytes)
  await drive.journal({ op: "put", id: xid, path: "/Notes/from-other-device.txt", size: xbytes.length, mtime: Date.now() })
  evalJs("desk", `document.dispatchEvent(new Event("visibilitychange"))`)
  ab("desk", ["wait", "--fn", `[...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="from-other-device.txt")`])
  m = metrics("desk")
  check("cross-device journal sync", !!m.rows?.includes("from-other-device.txt"), (m.rows ?? []).join(","))
  ab("desk", ["screenshot", join(OUT, "desktop-09-sync.png")])
  shots.push({ name: "desktop-09-sync", file: "desktop-09-sync.png", note: "Cross-device: another device's journal record appears live" })


  const passed = checks.filter((c) => c.ok).length
  const failed = checks.filter((c) => !c.ok).length
  writeFileSync(join(OUT, "report.html"), `<!doctype html>
<meta charset="utf-8">
<title>Drive flow ${failed ? "FAIL" : "PASS"}</title>
<style>
  :root { color-scheme: dark; --bg:#0c0c0b; --fg:#f3f1ec; --muted:#8a847c; --line:#3a3632; --ok:#7dba6a; --bad:#c45c4c; }
  body { margin: 24px; font: 15px/1.4 -apple-system, sans-serif; background: var(--bg); color: var(--fg); }
  h1 { font-size: 22px; letter-spacing: -0.03em; }
  .muted { color: var(--muted); }
  table { border-collapse: collapse; margin: 16px 0 32px; }
  td, th { text-align: left; padding: 6px 12px 6px 0; border-bottom: 1px solid var(--line); }
  .ok { color: var(--ok); } .bad { color: var(--bad); }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 16px; }
  figure { margin: 0; }
  img { width: 100%; border: 1px solid var(--line); border-radius: 8px; background: #111; }
  figcaption { font-size: 12px; color: var(--muted); margin-top: 6px; }
</style>
<h1>Drive flow ${failed ? "FAIL" : "PASS"}</h1>
<p class="muted">${passed}/${checks.length} checks · ${shots.length} shots · agent-browser · ${new Date().toISOString()}</p>
<table>
${checks.map((c) => `<tr><td class="${c.ok ? "ok" : "bad"}">${c.ok ? "PASS" : "FAIL"}</td><td>${c.name}</td><td class="muted">${c.detail}</td></tr>`).join("\n")}
</table>
<div class="grid">
${shots.map((s) => `<figure><img src="${s.file}" alt="${s.name}"><figcaption><b>${s.name}</b> — ${s.note}</figcaption></figure>`).join("\n")}
</div>`)
  for (const c of checks) expect(c.ok, `${c.name}${c.detail ? ": " + c.detail : ""}`).toBe(true)
}, 60_000)
