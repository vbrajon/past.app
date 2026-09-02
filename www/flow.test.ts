import { afterAll, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { createAuthz, PAGE } from "../server/authz"
import { openStore } from "../server/store"
import { drive } from "./drive.js"

const ROOT = join(import.meta.dir, "..")
const OUT = join(ROOT, "flow")
mkdirSync(OUT, { recursive: true })

const children: { kill(): void }[] = []
afterAll(() => {
  for (const c of children) {
    try { c.kill() } catch {}
  }
  for (const s of ["desk", "phone", "reader"]) {
    Bun.spawnSync(["agent-browser", "--session", s, "close"], { stdout: "ignore", stderr: "ignore" })
  }
})

function ab(session: string, args: string[]) {
  if (args[0] === "screenshot" && process.env.FLOW_NO_SHOTS) return null // machine without working capture: contracts still run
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
  await drive.compact({ entries: seedEntries() }, "")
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
  ab("desk", ["wait", "--fn", "document.querySelector('.q-row')"])
  m = metrics("desk")
  check("desktop recover boots into Files", !!(m.rows?.includes("Photos") && String(m.title) === "Files"), `${m.title}:${(m.rows ?? []).join(",")}`)
  const created = evalJs("desk", "String(window.__drvCreate)")
  check("desktop recover did not call credentials.create", String(created?.data?.result ?? created) === "false", JSON.stringify(created))
  ab("desk", ["screenshot", join(OUT, "desktop-03b-recover-click.png")])
  shots.push({ name: "desktop-03b-recover-click", file: "desktop-03b-recover-click.png", note: "Valid recovery via Recovery code + Unlock" })


  ab("desk", ["open", `${base}/?code=${encodeURIComponent(code)}`])
  ab("desk", ["wait", "--fn", "document.querySelector('.q-row')"])
  m = metrics("desk")
  check("desktop boots into Files", !!(m.rows?.includes("Archive") && m.rows?.includes("Photos")), (m.rows ?? []).join(","))
  check("desktop files not doubled", (m.rows ?? []).filter((n: string) => n === "Archive").length === 1, (m.rows ?? []).join(","))
  check("desktop header bg dark", m.hdrBg === "rgb(12, 12, 11)", String(m.hdrBg))
  ab("desk", ["screenshot", join(OUT, "desktop-04-files.png")])
  shots.push({ name: "desktop-04-files", file: "desktop-04-files.png", note: "Boot lands in Files" })

  ab("desk", ["click", "[data-act=up]"])
  m = metrics("desk")
  check("desktop up at root stays in Files", !!(m.rows?.includes("Archive") && String(m.title) === "Files"), `${m.title}:${(m.rows ?? []).join(",")}`)

  evalJs("desk", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="Photos")?.click()`)
  ab("desk", ["wait", "--fn", "document.querySelector('#scroller') && document.querySelector('.th')"])
  m = metrics("desk")
  check("desktop Photos folder opens gallery", String(m.title) === "Photos" && m.tiles > 10, `${m.title}:${m.tiles}`)
  ab("desk", ["screenshot", join(OUT, "desktop-06-files-photos.png")])
  shots.push({ name: "desktop-06-files-photos", file: "desktop-06-files-photos.png", note: "Files /photos → gallery redirect" })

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

  // header search: bar covers the chrome; typing paints the seek pane (model opt-in, no download in CI)
  ab("desk", ["click", "[data-act=photo-search]"])
  ab("desk", ["wait", "--fn", "document.querySelector('.psearch .pq')"])
  const cover = evalJs("desk", `JSON.stringify((() => { const h = document.querySelector(".hdr").getBoundingClientRect(); const s = document.querySelector(".psearch").getBoundingClientRect(); return { ok: Math.abs(s.top - h.top) < 2 && Math.abs(s.bottom - h.bottom) < 2, focused: document.activeElement?.className === "pq" } })())`)
  const coverV = JSON.parse(String(cover?.data?.result ?? cover?.result ?? cover))
  check("photos search covers header", !!coverV.ok, JSON.stringify(coverV))
  check("photos search input focused", !!coverV.focused)
  ab("desk", ["fill", ".psearch .pq", "beach"])
  ab("desk", ["wait", "--fn", "document.querySelector('#seekpane')"])
  m = metrics("desk")
  check("photos search pane offers opt-in", String(m.text).includes("Enable photo search"), String(m.text).slice(0, 120))
  ab("desk", ["screenshot", join(OUT, "desktop-07b-photos-search.png")])
  shots.push({ name: "desktop-07b-photos-search", file: "desktop-07b-photos-search.png", note: "Header search + seek pane" })
  evalJs("desk", `window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`)
  ab("desk", ["wait", "--fn", "!document.querySelector('.psearch')"])


  evalJs("desk", `window.dispatchEvent(new KeyboardEvent("keydown",{key:"k",metaKey:true,bubbles:true}))`)
  ab("desk", ["wait", "--fn", "document.querySelector('.palette')"])
  m = metrics("desk")
  check("desktop palette", !!m.palette)
  ab("desk", ["screenshot", join(OUT, "desktop-08-palette.png")])
  shots.push({ name: "desktop-08-palette", file: "desktop-08-palette.png", note: "Command palette" })

  ab("phone", ["set", "viewport", "390", "844"])
  ab("phone", ["open", `${base}/?code=${encodeURIComponent(code)}`])
  ab("phone", ["wait", "--fn", "document.querySelector('.q-row')"])
  m = metrics("phone")
  check("phone boots into Files", !!m.rows?.includes("Photos"), (m.rows ?? []).join(","))

  ab("phone", ["screenshot", join(OUT, "phone-02-files.png")])
  shots.push({ name: "phone-02-files", file: "phone-02-files.png", note: "Phone Files list" })

  // phone file preview: tapping a file opens the full-screen overlay card, ✕ closes
  evalJs("phone", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="Notes")?.click()`)
  ab("phone", ["wait", "--fn", `[...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="item-01")`])
  evalJs("phone", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="item-01")?.click()`)
  ab("phone", ["wait", "--fn", "document.querySelector('.lightbox .pv')"])
  const ppv = evalJs("phone", `JSON.stringify({ name: document.querySelector(".pv-name")?.textContent ?? "", dl: !!document.querySelector(".pv-head [data-act=download]") })`)
  const ppvV = JSON.parse(String(ppv?.data?.result ?? ppv?.result ?? ppv))
  check("phone file preview overlay", ppvV.name === "item-01" && ppvV.dl, JSON.stringify(ppvV))
  ab("phone", ["screenshot", join(OUT, "phone-02b-preview.png")])
  shots.push({ name: "phone-02b-preview", file: "phone-02b-preview.png", note: "Phone file preview overlay — card + Download" })
  evalJs("phone", `document.querySelector("[data-act=pv-close]")?.click()`)
  ab("phone", ["wait", "--fn", "!document.querySelector('.lightbox')"])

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

  // photos header carries a back icon; up returns to Files
  ab("phone", ["click", "[data-act=up]"])
  ab("phone", ["wait", "--fn", "document.querySelector('.q-row')"])
  m = metrics("phone")
  check("phone photos back → Files", String(m.title) === "Files", String(m.title))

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

  // file preview pane: selecting the synced file decrypts and shows its text; Escape clears
  evalJs("desk", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="from-other-device.txt")?.click()`)
  ab("desk", ["wait", "--fn", "document.querySelector('.pv-text')"])
  const pv = evalJs("desk", `JSON.stringify({ text: document.querySelector(".pv-text")?.textContent ?? "", name: document.querySelector(".pv-name")?.textContent ?? "", on: !!document.querySelector(".q-row.on"), dl: !!document.querySelector(".pv-head [data-act=download]") })`)
  const pvV = JSON.parse(String(pv?.data?.result ?? pv?.result ?? pv))
  check("file preview shows decrypted text", pvV.text === "hello from device B", JSON.stringify(pvV))
  check("file preview header + selection", pvV.name === "from-other-device.txt" && pvV.dl && pvV.on, JSON.stringify(pvV))
  ab("desk", ["screenshot", join(OUT, "desktop-10-preview.png")])
  shots.push({ name: "desktop-10-preview", file: "desktop-10-preview.png", note: "Files preview pane — synced text decrypted in place" })
  // Wide: Back closes the preview pane and keeps the column (no climb to the root).
  ab("desk", ["click", "[data-act=up]"])
  ab("desk", ["wait", "--fn", "!document.querySelector('.pv')"])
  m = metrics("desk")
  check("desktop back closes preview, stays in folder", !!m.rows?.includes("from-other-device.txt") && m.place.endsWith("Notes"), `${m.place}:${(m.rows ?? []).join(",")}`)
  evalJs("desk", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="item-01")?.click()`)
  ab("desk", ["wait", "--fn", "document.querySelector('.pv .th') && !document.querySelector('.pv-text')"])
  evalJs("desk", `window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`)
  ab("desk", ["wait", "--fn", "!document.querySelector('.pv')"])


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
}, 120_000)

// Sharing: the owner shares a folder from the palette; a reader with only the link
// (no passkey, no master key) browses it read-only; revoking closes the link.
test("share link: folder read-only for a reader until revoke", async () => {
  const put = async (path: string, text: string) => {
    const id = drive.randId()
    const bytes = new TextEncoder().encode(text)
    await drive.put(`/o/${id}`, bytes)
    await drive.journal({ op: "put", id, path, size: bytes.length, mtime: Date.now() })
  }
  await put("/Trip/plan.txt", "sea and sun")
  await put("/Trip/day2/notes.txt", "hike")

  ab("desk", ["set", "viewport", "1440", "900"])
  ab("desk", ["open", `${base}/drive?code=${encodeURIComponent(code)}`])
  ab("desk", ["wait", "--fn", `[...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="Trip")`])
  evalJs("desk", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="Trip")?.click()`)
  ab("desk", ["wait", "--fn", `[...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="plan.txt")`])
  // Columns: open Trip › Day2 (3 panes), then pick plan.txt in the Trip column — Day2 closes,
  // the preview takes its place right after Trip.
  evalJs("desk", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="Day2")?.click()`)
  ab("desk", ["wait", "--fn", `document.querySelectorAll("#files-split .pane").length === 3 && [...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="notes.txt")`])
  evalJs("desk", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="plan.txt")?.click()`)
  ab("desk", ["wait", "--fn", "document.querySelector('.pv')"])
  const panes = evalJs("desk", `JSON.stringify({ n: document.querySelectorAll("#files-split .pane").length, last: document.querySelector("#files-split .pane:last-child").classList.contains("pv-pane"), place: document.querySelector(".ttl .place")?.textContent, notes: [...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="notes.txt") })`)
  expect(JSON.parse(String(panes?.data?.result ?? panes?.result ?? panes))).toEqual({ n: 3, last: true, place: "Drive›Trip", notes: false })
  evalJs("desk", `window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`)
  ab("desk", ["wait", "--fn", "!document.querySelector('.pv')"])
  // Header share button → sheet: expiry 7 days → Create link → link shown.
  ab("desk", ["wait", "--fn", "document.querySelector('.hdr [data-act=share-folder]')"])
  ab("desk", ["screenshot", join(OUT, "desktop-11-share-button.png")])
  ab("desk", ["click", ".hdr [data-act=share-folder]"])
  ab("desk", ["wait", "--fn", "document.querySelector('.sheet #sh-exp')"])
  ab("desk", ["screenshot", join(OUT, "desktop-11a-share-sheet.png")])
  evalJs("desk", `document.getElementById("sh-exp").value = "7"`)
  ab("desk", ["click", ".sheet [data-act=share-create]"])
  ab("desk", ["wait", "--fn", "document.querySelector('.sheet #sh-url')"])
  const linkR = evalJs("desk", `document.getElementById("sh-url").value`)
  const link = String(linkR?.data?.result ?? linkR?.result ?? linkR)
  expect(link).toMatch(new RegExp(`^${base}/s/[0-9a-f]{32}#[A-Za-z0-9_-]{43}$`))
  const made = evalJs("desk", `JSON.stringify({ meta: document.querySelector(".sheet .meta")?.textContent, copy: !!document.querySelector(".sheet [data-act=share-copy]") })`)
  expect(JSON.parse(String(made?.data?.result ?? made?.result ?? made))).toMatchObject({ meta: expect.stringMatching(/^until \d{4}-\d{2}-\d{2}$/), copy: true })
  ab("desk", ["screenshot", join(OUT, "desktop-11c-share-link.png")])
  evalJs("desk", `window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`)
  ab("desk", ["wait", "--fn", "!document.querySelector('.sheet')"])

  ab("reader", ["set", "viewport", "1440", "900"])
  ab("reader", ["open", link])
  ab("reader", ["wait", "--fn", `[...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="plan.txt")`])
  let m = metrics("reader")
  expect(m.rows).toEqual(["Day2", "plan.txt"])
  expect(m.place).toBe("Trip")
  evalJs("reader", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="plan.txt")?.click()`)
  ab("reader", ["wait", "--fn", "document.querySelector('.pv-text')"])
  const pv = evalJs("reader", `JSON.stringify({ text: document.querySelector(".pv-text")?.textContent ?? "", share: !!document.querySelector("[data-act=share-file]") })`)
  expect(JSON.parse(String(pv?.data?.result ?? pv?.result ?? pv))).toEqual({ text: "sea and sun", share: false })
  evalJs("reader", `window.dispatchEvent(new KeyboardEvent("keydown",{key:"k",metaKey:true,bubbles:true}))`)
  ab("reader", ["wait", "--fn", "document.querySelector('.palette')"])
  m = metrics("reader")
  expect(String(m.text)).not.toContain("Upload")
  ab("reader", ["screenshot", join(OUT, "desktop-11b-share-reader.png")])

  // Owner adds a file under the shared folder: the reader's next load carries it.
  // The owner tab republishes in the background; the ACL file on the fs store is the
  // observable signal (another process, no promise to await — polled, not timed).
  const aclPath = join(driveRoot, ".auth", "share", `${link.split("/s/")[1].split("#")[0]}.json`)
  const aclIds = () => { try { return JSON.parse(readFileSync(aclPath, "utf8")).ids as string[] } catch { return null } }
  await put("/Trip/late.txt", "added later")
  evalJs("desk", `document.dispatchEvent(new Event("visibilitychange"))`)
  ab("desk", ["wait", "--fn", `[...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="late.txt")`])
  while ((aclIds()?.length ?? 0) < 3) await Bun.sleep(20)
  evalJs("reader", "location.reload()")
  ab("reader", ["wait", "--fn", `[...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="late.txt")`])

  // Shares sheet: the link row carries its access trace; pasting the link follows it.
  evalJs("desk", `window.dispatchEvent(new KeyboardEvent("keydown",{key:"k",metaKey:true,bubbles:true}))`)
  ab("desk", ["wait", "--fn", `[...document.querySelectorAll(".palette .hit")].some(b => b.textContent?.includes("Shares (1)"))`])
  evalJs("desk", `[...document.querySelectorAll(".palette .hit")].find(b => b.textContent?.includes("Shares (1)"))?.click()`)
  ab("desk", ["wait", "--fn", `/visits? · \\d+ devices?/.test(document.querySelector(".sheet [data-stats]")?.textContent ?? "")`])
  const trace = evalJs("desk", `document.querySelector(".sheet [data-stats]").textContent`)
  expect(String(trace?.data?.result ?? trace?.result ?? trace)).toMatch(/^until \d{4}-\d{2}-\d{2} · [23] visits · 1 device · just now$/)
  ab("desk", ["screenshot", join(OUT, "desktop-11d-shares.png")])
  // The owner follows their own link: it mounts read-only under /Shared/Trip.
  ab("desk", ["fill", "#sh-follow", link])
  ab("desk", ["click", ".sheet [data-act=follow-go]"])
  ab("desk", ["wait", "--fn", `[...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="Trip") && document.querySelector(".ttl .place")?.textContent?.includes("Shared")`])
  evalJs("desk", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="Trip")?.click()`)
  ab("desk", ["wait", "--fn", `[...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="late.txt")`])
  m = metrics("desk")
  expect(m.rows.slice(-3)).toEqual(["Day2", "late.txt", "plan.txt"])
  const mountedUi = evalJs("desk", `JSON.stringify({ share: !!document.querySelector(".hdr [data-act=share-folder]"), place: document.querySelector(".ttl .place")?.textContent })`)
  expect(JSON.parse(String(mountedUi?.data?.result ?? mountedUi?.result ?? mountedUi))).toEqual({ share: false, place: "Drive›Shared›Trip" })
  ab("desk", ["screenshot", join(OUT, "desktop-12-follow.png")])
  evalJs("desk", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="late.txt")?.click()`)
  ab("desk", ["wait", "--fn", "document.querySelector('.pv-text')?.textContent === 'added later'"])

  evalJs("desk", `window.dispatchEvent(new KeyboardEvent("keydown",{key:"k",metaKey:true,bubbles:true}))`)
  ab("desk", ["wait", "--fn", `[...document.querySelectorAll(".palette .hit")].some(b => b.textContent?.includes("Shares (2)"))`])
  evalJs("desk", `[...document.querySelectorAll(".palette .hit")].find(b => b.textContent?.includes("Shares (2)"))?.click()`)
  ab("desk", ["wait", "--fn", "document.querySelector('.sheet [data-act=unshare]')"])
  evalJs("desk", `[...document.querySelectorAll(".sheet [data-act=unshare]")].find(b => b.textContent === "Delete")?.click()`)
  while (aclIds()) await Bun.sleep(20)
  evalJs("reader", "location.reload()")
  ab("reader", ["wait", "--fn", "document.querySelector('.lock .err')"])
  m = metrics("reader")
  expect(String(m.text)).toContain("This link is no longer valid")
  expect(String(m.text)).not.toContain("Unlock")

  // Password (advanced): one file shared from its preview; the reader must type it.
  ab("desk", ["open", `${base}/drive?code=${encodeURIComponent(code)}`])
  ab("desk", ["wait", "--fn", `[...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="Trip")`])
  evalJs("desk", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="Trip")?.click()`)
  ab("desk", ["wait", "--fn", `[...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="plan.txt")`])
  evalJs("desk", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="plan.txt")?.click()`)
  ab("desk", ["wait", "--fn", "document.querySelector('.pv-head [data-act=share-file]')"])
  ab("desk", ["click", ".pv-head [data-act=share-file]"])
  ab("desk", ["wait", "--fn", "document.querySelector('.sheet #sh-pw')"])
  evalJs("desk", `document.querySelector(".sheet details").open = true; document.getElementById("sh-pw").value = "hunter2"`)
  ab("desk", ["click", ".sheet [data-act=share-create]"])
  ab("desk", ["wait", "--fn", "document.querySelector('.sheet #sh-url')"])
  const pwR = evalJs("desk", `JSON.stringify({ url: document.getElementById("sh-url").value, meta: document.querySelector(".sheet .meta")?.textContent })`)
  const pwV = JSON.parse(String(pwR?.data?.result ?? pwR?.result ?? pwR))
  expect(pwV.meta).toBe("no expiry · password")
  ab("reader", ["open", pwV.url])
  ab("reader", ["wait", "--fn", "document.querySelector('.lock input.field')"])
  ab("reader", ["fill", ".lock input.field", "wrong"])
  ab("reader", ["click", "[data-act=link-pw]"])
  ab("reader", ["wait", "--fn", "document.querySelector('.lock .err')?.textContent === 'wrong password'"])
  ab("reader", ["fill", ".lock input.field", "hunter2"])
  ab("reader", ["click", "[data-act=link-pw]"])
  ab("reader", ["wait", "--fn", `[...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="plan.txt")`])
  m = metrics("reader")
  expect(m.rows).toEqual(["plan.txt"])

  // Trash: Delete from the preview → /Trash keeps the tree → Restore puts it back, same id.
  evalJs("desk", `window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`)
  ab("desk", ["wait", "--fn", "!document.querySelector('.sheet') && document.querySelector('.pv-head [data-act=rm]')"])
  ab("desk", ["click", ".pv-head [data-act=rm]"])
  ab("desk", ["wait", "--fn", `!document.querySelector('.pv') && ![...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="plan.txt")`])
  evalJs("desk", `window.dispatchEvent(new KeyboardEvent("keydown",{key:"k",metaKey:true,bubbles:true}))`)
  ab("desk", ["wait", "--fn", `[...document.querySelectorAll(".palette .hit")].some(b => b.textContent?.includes("Trash (1)"))`])
  evalJs("desk", `[...document.querySelectorAll(".palette .hit")].find(b => b.textContent?.includes("Trash (1)"))?.click()`)
  ab("desk", ["wait", "--fn", `document.querySelector(".ttl .place")?.textContent === "Drive›Trash" && [...document.querySelectorAll(".q-row .name")].some(el => el.textContent==="Trip")`])
  evalJs("desk", `[...document.querySelectorAll(".q-row")].filter(b => b.querySelector(".name")?.textContent==="Trip").at(-1)?.click()`)
  ab("desk", ["wait", "--fn", `document.querySelector(".ttl .place")?.textContent === "Drive›Trash›Trip"`])
  evalJs("desk", `[...document.querySelectorAll(".q-row")].find(b => b.querySelector(".name")?.textContent==="plan.txt")?.click()`)
  ab("desk", ["wait", "--fn", "document.querySelector('.pv-head [data-act=restore]')"])
  const trashUi = evalJs("desk", `JSON.stringify({ share: !!document.querySelector(".pv-head [data-act=share-file]"), hdrShare: !!document.querySelector(".hdr [data-act=share-folder]"), rows: [...document.querySelectorAll(".q-row .name")].map(e => e.textContent).slice(-1) })`)
  expect(JSON.parse(String(trashUi?.data?.result ?? trashUi?.result ?? trashUi))).toEqual({ share: false, hdrShare: false, rows: ["plan.txt"] })
  ab("desk", ["screenshot", join(OUT, "desktop-13-trash.png")])
  ab("desk", ["click", ".pv-head [data-act=restore]"])
  ab("desk", ["wait", "--fn", `document.querySelector(".ttl .place")?.textContent === "Drive›Trip" && document.querySelector(".pv-text")?.textContent === "sea and sun"`])
  m = metrics("desk")
  expect(m.rows.slice(-3)).toEqual(["Day2", "late.txt", "plan.txt"])
  expect(String(m.text)).not.toContain("Trash")
}, 90_000)

// Layer deletability: seek.js is an optional layer — remove it and the core app
// (files, gallery, metadata search, palette) still boots and works. Same seeded
// store; a subprocess authorizer serves www with seek.js 404ing (spawnSync blocks
// this process's event loop, so the server cannot live in-process).
test("core boots without seek.js", async () => {
  const port2 = port + 41
  const origin2 = `http://127.0.0.1:${port2}`
  const script = join(driveRoot, "no-seek-server.ts")
  writeFileSync(script, `
import { createAuthz, PAGE } from ${JSON.stringify(join(ROOT, "server/authz.ts"))}
import { openStore } from ${JSON.stringify(join(ROOT, "server/store.ts"))}
const WWW = ${JSON.stringify(join(ROOT, "www"))}
const serveWww = async (pathname: string) => {
  const rel = PAGE[pathname] ? "index.html" : decodeURIComponent(pathname.slice(1))
  if (!rel || rel.includes("..") || rel.startsWith("/") || rel === "seek.js") return null // seek.js = the deleted layer
  const file = Bun.file(WWW + "/" + rel)
  if (!(await file.exists())) return null
  return new Response(file, { headers: { "content-type": rel.endsWith(".html") ? "text/html; charset=utf-8" : "text/javascript; charset=utf-8" } })
}
Bun.serve({ port: Number(process.env.PORT), fetch: await createAuthz({ store: openStore(), origins: [process.env.ORIGIN!], serveWww }) })
`)
  const proc2 = Bun.spawn([process.execPath, script], {
    cwd: ROOT,
    env: { ...process.env, STORE: "fs", DRIVE_ROOT: driveRoot, PORT: String(port2), ORIGIN: origin2, TLS_CERT: "", TLS_KEY: "" },
    stdout: "ignore",
    stderr: "ignore",
    stdin: "ignore",
  })
  children.push(proc2)
  {
    const health = (async () => {
      while (true) {
        try { if ((await fetch(`${origin2}/health`)).ok) return } catch {}
      }
    })()
    const died = proc2.exited.then((c: number) => { throw new Error(`no-seek authz exited ${c} before health`) })
    await Promise.race([health, died])
  }
  ab("desk", ["open", `${origin2}/photos?code=${encodeURIComponent(code)}`])
  ab("desk", ["wait", "--fn", "document.querySelector('.th') && document.querySelector('#rail')"])
  let m = metrics("desk")
  expect(m.tiles).toBeGreaterThan(10) // gallery paints without the seek layer
  // Header search still answers via metadata predicates (metaHits), and never
  // offers the model opt-in: the seek layer is absent, not merely disabled.
  ab("desk", ["click", "[data-act=photo-search]"])
  ab("desk", ["wait", "--fn", "document.querySelector('.psearch .pq')"])
  ab("desk", ["fill", ".psearch .pq", "2019"])
  ab("desk", ["wait", "--fn", "document.querySelector('#seekpane .mosaic .th')"])
  m = metrics("desk")
  expect(String(m.text)).not.toContain("Enable photo search")
  evalJs("desk", `window.dispatchEvent(new KeyboardEvent("keydown",{key:"Escape",bubbles:true}))`)
  ab("desk", ["wait", "--fn", "!document.querySelector('.psearch')"])
  evalJs("desk", `window.dispatchEvent(new KeyboardEvent("keydown",{key:"k",metaKey:true,bubbles:true}))`)
  ab("desk", ["wait", "--fn", "document.querySelector('.palette')"])
  m = metrics("desk")
  expect(m.palette).toBe(true)
  expect(String(m.text)).not.toContain("Enable photo search")
}, 60_000)
