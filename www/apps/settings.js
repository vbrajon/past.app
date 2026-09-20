// Settings: what is set once and read rarely — the drive, its pages (Members, Devices, Shares, Activity: one screen
// each, Back returns here), the shell's background work, the device's caches, the photo pipeline, and what this
// device says about itself. Rows of name + meta + one act, in sections; an app adds its own section with
// `settings()` (Photos) and its own pages with `pages` (members.js, import.js). Every row with an act is also a hit
// of the search (`actions`). The acts are the core's (app.js onAct): this screen only lays them out.
import { BASE, drive } from "../drive.js"
import { backup, bgOn, catchup, clock, contributions, diag, dispatch, esc, openedText, owned, pages, pins, pretty, register, state, trash, trees } from "../app.js"

const N = (n) => n.toLocaleString()
export const rowHTML = (r) => `<div class="row"><div class="body"><div class="name">${esc(r.name)}</div>${r.meta ? `<div class="meta"${r.id ? ` id="${r.id}"` : ""}>${esc(r.meta)}</div>` : ""}</div>${r.act ? `<button class="alt" data-act="${esc(r.act)}"${r.data ? Object.entries(r.data).map(([k, v]) => ` data-${k}="${esc(String(v))}"`).join("") : ""}>${esc(r.label)}</button>` : ""}</div>`
export const section = (s) => s?.rows.length ? `<div class="section"${s.app ? ` data-app="${s.app}"` : ""}><h2>${esc(s.title)}</h2>${s.rows.map(rowHTML).join("")}</div>` : ""
const allPages = () => Object.assign({}, pages, ...contributions("pages"), own)

// --- this device: what it is doing now, and how it died ---
// A shell answers `diag` (Diag.swift): CPU, RAM, thermal state, MetricKit's crash and hang diagnostics, its exit
// counts, and one log of the shell's and the page's events. A browser knows less about itself: cores, the JS heap
// where it says (Chrome), and the page's own errors (app.js diag).
let report = null // the last `diag` answer, or the page's own lines shaped like one
let reportAt = 0
const shell = () => drive.hasFiles()
async function readReport() {
  if (shell()) {
    try { report = await drive.nativeCall("diag") } catch (e) { report = { error: e.message, crashes: [], log: [] } }
  } else {
    const mem = performance.memory
    report = {
      cpu: { cores: navigator.hardwareConcurrency },
      ram: mem ? { app: Math.round(mem.usedJSHeapSize / 1048576), device: navigator.deviceMemory ? navigator.deviceMemory * 1024 : 0 } : null,
      crashes: [],
      log: diag.lines().map((l) => `${new Date(l.at).toISOString()} page ${l.msg}`),
    }
  }
  reportAt = Date.now()
  return report
}
const loadText = (r) => {
  if (!r) return "Measuring…"
  if (r.error) return r.error
  const parts = []
  if (r.cpu?.app != null) parts.push(`CPU ${r.cpu.app} % this app${r.cpu.device != null ? `, ${r.cpu.device} % the device` : ""} (${r.cpu.cores} cores)`)
  else if (r.cpu?.cores) parts.push(`${r.cpu.cores} cores; a browser does not tell its CPU share`)
  if (r.ram?.app != null) parts.push(shell() ? `RAM ${r.ram.app} MB here, ${r.ram.available} MB still allowed, ${(r.ram.device / 1024).toFixed(1)} GB in the phone — the page's own process is not counted` : `JS heap ${r.ram.app} MB${r.ram.device ? ` of ${(r.ram.device / 1024).toFixed(0)} GB` : ""}`)
  else if (!shell()) parts.push("RAM: not told by this browser")
  const gpu = r.metrics?.gpuMetrics?.cumulativeGPUTime
  if (gpu) parts.push(`GPU ${gpu} over the last day (MetricKit)`)
  else if (shell()) parts.push("GPU: only MetricKit's daily figure, none received yet")
  if (r.thermal) parts.push(`thermal ${r.thermal}${r.lowPower ? ", low power mode" : ""}`)
  return parts.join(" · ")
}
// The catch-up since the drive opened: the open in phases, the thumbnails fetched, the originals read, what the mint
// made of them. Numbers, one line, from `catchup` (app.js); "Nothing yet" until the drive is open.
const catchupText = () => {
  const c = catchup, parts = []
  if (c.paintAt) parts.push(openedText())
  if (c.fetch.n) parts.push(`${N(c.fetch.n)} thumbnails fetched, ${pretty(c.fetch.bytes)}${c.fetch.end ? ` in ${clock(c.fetch.end - c.fetch.at)}` : ", fetching"}`)
  if (c.originals.n) parts.push(`${N(c.originals.n)} reads of originals, ${pretty(c.originals.bytes)}`)
  if (c.make.at) parts.push(`${N(c.make.made)} made, ${N(c.make.failed)} failed${c.make.end ? ` in ${clock(c.make.end - c.make.at)}` : ", making"}`)
  return parts.join(" · ") || "Nothing yet"
}
// A run that ends without a "scene background" or a "terminate" line before the next "launch" died on screen.
const CLEAN = /scene (background|inactive)|terminate/
function foregroundDeaths(log) {
  const out = []
  let prev = ""
  for (const l of log) {
    if (/^\S+ launch /.test(l) && prev && !CLEAN.test(prev)) out.push(prev)
    prev = l
  }
  return out
}
const when = (iso) => { const t = Date.parse(iso); return Number.isNaN(t) ? iso : new Date(t).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" }) }
const crashLine = (c) => `${c.kind} · ${when(c.at)} · ${c.diagnosticMetaData?.exceptionType != null ? `exception ${c.diagnosticMetaData.exceptionType} code ${c.diagnosticMetaData.exceptionCode} signal ${c.diagnosticMetaData.signal}` : "hang"}${c.diagnosticMetaData?.terminationReason ? ` · ${c.diagnosticMetaData.terminationReason}` : ""}${c.diagnosticMetaData?.virtualMemoryRegionInfo ? ` · ${c.diagnosticMetaData.virtualMemoryRegionInfo.slice(0, 120)}` : ""}`
const crashesText = (r) => {
  if (!r) return "Reading…"
  const deaths = foregroundDeaths(r.log || [])
  const bits = []
  if (r.crashes.length) bits.push(`${r.crashes.length} from MetricKit, last ${when(r.crashes[0].at)}`)
  if (deaths.length) bits.push(`${deaths.length} run${deaths.length > 1 ? "s" : ""} ended on screen, last: ${deaths[deaths.length - 1].slice(0, 80)}`)
  const gone = (r.log || []).filter((l) => / webcontent gone /.test(l)).length
  if (gone) bits.push(`the page's process was reclaimed ${gone}×`)
  return bits.join(" · ") || (shell() ? "None recorded; MetricKit hands a crash over at the next launch" : "The page's own errors and boots")
}
const own = {
  crashes: {
    title: "Crashes",
    html() {
      const r = report
      if (!r) return `<div class="section"><div class="row"><div class="meta">Reading…</div></div></div>`
      const exits = r.metrics?.applicationExitMetrics
      const exitRow = (name, d) => d ? { name, meta: Object.entries(d).filter(([, n]) => n).map(([k, n]) => `${k.replace(/^cumulative|ExitCount$/g, "")} ${n}`).join(" · ") || "none" } : null
      return [
        section({ title: "Crashes and hangs", rows: r.crashes.map((c, i) => ({ name: crashLine(c), meta: `${c.diagnosticMetaData?.appVersion ?? ""} (${c.diagnosticMetaData?.appBuildVersion ?? ""}) · iOS ${c.diagnosticMetaData?.osVersion ?? ""} · ${c.diagnosticMetaData?.deviceType ?? ""}`, act: "copy-crash", label: "Copy", data: { i } })) }),
        section({ title: "Runs that ended on screen", rows: foregroundDeaths(r.log || []).reverse().map((l) => ({ name: l.split(" ").slice(1).join(" "), meta: when(l.split(" ")[0]) })) }),
        section({ title: "Exits, last day (MetricKit)", rows: exits ? [exitRow("In the foreground", exits.foregroundExitData), exitRow("In the background", exits.backgroundExitData)].filter(Boolean) : [] }),
        `<div class="section"><h2>Log</h2><div class="row"><div class="meta">${esc(r.error || "Newest first. The shell's lines and the page's; a run that ends without \"scene background\" died on screen.")}</div><button class="alt" data-act="copy-diag">Copy everything</button></div><pre class="diag">${esc((r.log || []).slice().reverse().join("\n") || "Nothing yet.")}</pre></div>`,
      ].join("")
    },
    fill(main) { readReport().then(() => { if (state.app === "settings" && state.path === "/crashes") main.innerHTML = `<div class="view settings">${own.crashes.html()}</div>` }) }, // as of now: what is in hand painted first
  },
}
// The Debug rows follow the device while Settings is up: one `diag` every 2 s, the metas rewritten in place.
setInterval(() => {
  if (state.app !== "settings" || state.path !== "/" || document.hidden) return
  readReport().then(() => { for (const [id, text] of [["load", loadText(report)], ["crashes", crashesText(report)], ["catchup", catchupText()]]) { const el = document.getElementById(id); if (el) el.textContent = text } })
}, 2000)

// The device's storage, as the browser estimates it: read on each paint, the Cache row rewritten when it lands.
let storage = 0
const cacheText = () => {
  const pinned = pins()
  return [storage ? `${pretty(storage)} on this device` : "Files opened here stay on the device", pinned.length ? `kept offline: ${pinned.join(", ")}` : ""].filter(Boolean).join(" · ")
}

// The screen, as data: sections of rows. What a device has no part in (photos, a shell's folders) is not a row.
function model() {
  const isShell = shell(), photos = drive.hasPhotos()
  const page = (id) => { const p = allPages()[id]; return p ? { name: p.title, meta: p.meta?.() ?? "", act: `page-${id}`, label: "Open" } : null }
  const folders = trees.length + (photos ? 1 : 0)
  const trashed = Object.keys(trash).length
  const takeout = allPages().takeout
  return [
    { title: "Drive", rows: [
      { name: location.host + BASE, meta: `${pretty(Object.values(owned).reduce((n, e) => n + (e.size || 0), 0))} · ${N(Object.keys(owned).length)} files`, act: "logout", label: "Log out" },
      ...(folders ? [{ name: "Backup", meta: [`${folders} synced folder${folders === 1 ? "" : "s"}${photos ? " (photos among them)" : ""}`, backup.at ? (backup.left ? `${N(backup.left)} files left` : "every file on the drive") : ""].filter(Boolean).join(" · "), act: "backup", label: "Back up" }] : []),
      ...(photos ? [{ name: "Free up", meta: backup.at ? `${N(backup.total - backup.left)} photos on the phone and on the drive` : "Photos safely on the drive leave the phone — verified first, one by one", act: "freeup", label: "Free up" }] : []),
    ] },
    { title: "More", rows: ["members", "devices", "shares", "activity"].map(page).filter(Boolean) },
    { title: "Advanced", rows: [
      ...(isShell ? [
        { name: "Sync folders", meta: trees.length ? trees.map((t) => t.name).join(", ") : "A folder on this device mirrored into the drive", act: "sync-folder", label: "Add" },
        { name: "Background backup", meta: bgOn ? "On: the phone works on the charger, unlocked or not" : "Off: nothing runs unless the app is open", act: "background", label: bgOn ? "Turn off" : "Turn on" },
      ] : []),
      ...(photos ? [{ name: "Free up frequency", meta: "Monthly: photos older than 30 days, on the first open of the month" }] : []),
      { name: "Cache", meta: cacheText(), id: "cache", act: "clear-data", label: "Clear" },
      { name: "Trash", meta: trashed ? `${N(trashed)} item${trashed === 1 ? "" : "s"}, kept 30 days` : "Empty", act: trashed ? "empty-trash" : "", label: "Empty trash" },
      ...(takeout ? [{ name: "Takeout", meta: takeout.meta(), act: "takeout-pick", label: "Import zip" }] : []),
    ] },
    ...contributions("settings"),
    { title: "Debug", rows: [
      { name: "Metrics", meta: loadText(Date.now() - reportAt < 5000 ? report : null), id: "load" },
      { name: "Timings", meta: catchupText(), id: "catchup" },
      { name: "Crashes", meta: crashesText(Date.now() - reportAt < 5000 ? report : null), id: "crashes", act: "page-crashes", label: "Open" },
    ] },
  ]
}

function paintSettings(main) {
  const sub = state.path.slice(1)
  const page = sub && allPages()[sub]
  if (page) {
    main.innerHTML = `<div class="view settings">${page.html()}</div>`
    page.fill?.(main)
    return
  }
  main.innerHTML = `<div class="view settings">${model().map(section).join("")}</div>`
  navigator.storage?.estimate?.().then((est) => { storage = est?.usage || 0; const el = main.querySelector("#cache"); if (el) el.textContent = cacheText() }).catch(() => {})
  if (Date.now() - reportAt >= 5000) readReport().then(() => { const load = main.querySelector("#load"), cr = main.querySelector("#crashes"); if (load) load.textContent = loadText(report); if (cr) cr.textContent = crashesText(report) })
}

register("settings", {
  title: "Settings",
  paint: paintSettings,
  place() { const p = allPages()[state.path.slice(1)]; return p ? esc(p.title) : "" },
  // Every row with an act, here and on the pages: what the search finds under a query.
  actions: () => [...model().flatMap((s) => s.rows), ...Object.values(allPages()).flatMap((p) => p.acts?.() ?? [])].filter((r) => r.act),
  act(act, el) {
    if (act === "copy-diag" || act === "copy-crash") {
      const text = JSON.stringify(act === "copy-diag" ? { ...report, catchup } : report?.crashes[Number(el.dataset.i)], null, 1)
      navigator.clipboard?.writeText(text).then(() => { el.textContent = "Copied" }, () => { el.textContent = "Cannot copy here" })
      return true
    }
    if (!act.startsWith("page-")) return false
    const id = act.slice(5)
    allPages()[id]?.open?.()
    dispatch({ type: "go", app: "settings", path: `/${id}` })
    return true
  },
})
