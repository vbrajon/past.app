// Settings: what is set once and read rarely. Three screens behind a root of three rows — Drive (the drive, its
// backup, its photos), Access (shares, devices, members), History (activity, debug, reports) — each a few sections. A section
// is rows of name + meta + one act, or a few `choices` (the one in force lit). An app adds rows with `settings()` —
// { title, rows } or an array of them, onto the section of that title (Drive, Backup, Photos; a title no screen names
// joins the Drive screen) — and whole sections with `panels()`: { id: { title, meta(), open(), fill(main), html(),
// acts() } }, html being the section's rows. Every act, a choice's too, is a hit of the search (`actions`). The acts
// are the core's or the apps' (onAct): this screen only lays them out.
import { BASE, drive } from "../drive.js"
import { byDay, catchup, clock, contributions, diag, dispatch, driveLine, esc, openedText, owned, painted, pastLabel, pins, pretty, register, render, state, trash, update, version } from "../app.js"

const button = (act, label, data, on = false) => `<button class="alt${on ? " on" : ""}" data-act="${esc(act)}"${data ? Object.entries(data).map(([k, v]) => ` data-${k}="${esc(String(v))}"`).join("") : ""}>${esc(label)}</button>`
const rowHTML = (r) => `<div class="row${r.choices ? " pick" : ""}"><div class="body"><div class="name">${esc(r.name)}</div>${r.meta ? `<div class="meta"${r.id ? ` id="${r.id}"` : ""}>${esc(r.meta)}</div>` : ""}</div>${r.choices ? `<div class="choices">${r.choices.map((c) => button(c.act, c.label, null, c.on)).join("")}</div>` : r.act ? button(r.act, r.label, r.data) : ""}</div>`
// A meta is one line, cut with an ellipsis; a section with `wrap` (Debug) lets it run on.
const section = (title, body, wrap = false) => body ? `<div class="section${wrap ? " wrap" : ""}">${title ? `<h2>${esc(title)}</h2>` : ""}${body}</div>` : ""
const panels = () => Object.assign({}, ...contributions("panels"), own)
// A row with an act, and a choice as a row of its own: what the search finds under a query.
const acts = (rows) => rows.flatMap((r) => r.choices ? r.choices.map((c) => ({ name: r.name, meta: r.meta, act: c.act, label: c.label })) : [r]).filter((r) => r.act)

// --- Debug: what this device is doing now, and how it died ---
// A shell answers `diag` (Diag.swift): CPU, RAM, thermal state, MetricKit's crash and hang diagnostics, its exit
// counts, and one log of the shell's and the page's events. A browser knows less about itself: cores, the JS heap
// where it says (Chrome), and the page's own errors (app.js diag).
let report = null // the last `diag` answer, or the page's own lines shaped like one
let reportAt = 0
const shell = () => drive.hasFiles()
export async function readReport() {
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
  if (r.cpu?.app != null) parts.push(`CPU ${r.cpu.app} % app${r.cpu.device != null ? `, ${r.cpu.device} % device` : ""}`)
  else if (r.cpu?.cores) parts.push(`${r.cpu.cores} cores`)
  if (r.ram?.app != null) parts.push(shell() ? `RAM ${r.ram.app} MB, ${r.ram.available} MB left` : `heap ${r.ram.app} MB${r.ram.device ? ` of ${(r.ram.device / 1024).toFixed(0)} GB` : ""}`)
  const gpu = r.metrics?.gpuMetrics?.cumulativeGPUTime
  if (gpu) parts.push(`GPU ${gpu} today`)
  if (r.thermal) parts.push(`${r.thermal}${r.lowPower ? ", low power" : ""}`)
  return parts.join(" · ")
}
// The catch-up since the drive opened: the open in phases, the thumbnails fetched, the originals read, what the mint
// made of them. Numbers, one line, from `catchup` (app.js); "Nothing yet" until the drive is open.
const catchupText = () => {
  const c = catchup, parts = []
  if (c.paintAt) parts.push(openedText())
  if (c.fetch.n) parts.push(`${c.fetch.n} thumbs, ${pretty(c.fetch.bytes)}${c.fetch.end ? ` in ${clock(c.fetch.end - c.fetch.at)}` : ", fetching"}`)
  if (c.originals.n) parts.push(`${c.originals.n} originals, ${pretty(c.originals.bytes)}`)
  if (c.make.at) parts.push(`${c.make.made} made, ${c.make.failed} failed${c.make.end ? ` in ${clock(c.make.end - c.make.at)}` : ", making"}`)
  return parts.join(" · ") || "Nothing yet"
}
// A run that ends without a "scene background" or a "terminate" line before the next "launch" died on screen.
const CLEAN = /scene (background|inactive)|terminate/
export function foregroundDeaths(log) {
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
  if (r.crashes.length) bits.push(`${r.crashes.length} crash${r.crashes.length > 1 ? "es" : ""}, last ${when(r.crashes[0].at)}`)
  if (deaths.length) bits.push(`${deaths.length} died on screen`)
  const gone = (r.log || []).filter((l) => / webcontent gone /.test(l)).length
  if (gone) bits.push(`reclaimed ${gone}×`)
  return bits.join(" · ") || (shell() ? "None · MetricKit reports at the next launch" : "Page errors and boots")
}
// The device's storage, as the browser estimates it: read on each paint of Debug, the Cache row rewritten when it lands.
let storage = 0
const cacheText = () => {
  const pinned = pins()
  return [storage ? pretty(storage) : "Nothing yet", pinned.length ? `offline: ${pinned.map((p) => p.split("/").pop()).join(", ")}` : ""].filter(Boolean).join(" · ")
}
const own = {
  debug: {
    title: "Debug",
    wrap: true,
    meta: () => (shell() ? "CPU, RAM, crashes, cache, version, the log" : "Timings, cache, version, the log"),
    rows() {
      const r = report
      const exits = r?.metrics?.applicationExitMetrics
      const exitRow = (name, d) => d ? { name: `Exits, last day · ${name}`, meta: Object.entries(d).filter(([, n]) => n).map(([k, n]) => `${k.replace(/^cumulative|ExitCount$/g, "")} ${n}`).join(" · ") || "none" } : null
      return [
        { name: "Metrics", meta: loadText(r), id: "load" },
        { name: "Timings", meta: catchupText(), id: "catchup" },
        { name: "Crashes", meta: crashesText(r), id: "crashes" },
        { name: "Cache", meta: cacheText(), id: "cache", act: "clear-data", label: "Clear" },
        { name: "Version", meta: version ? `${version.v} · ${pastLabel(Date.parse(version.at))}` : "—", act: "update", label: "Update" },
        ...(r?.crashes ?? []).map((c, i) => ({ name: crashLine(c), meta: `${c.diagnosticMetaData?.appVersion ?? ""} (${c.diagnosticMetaData?.appBuildVersion ?? ""}) · iOS ${c.diagnosticMetaData?.osVersion ?? ""} · ${c.diagnosticMetaData?.deviceType ?? ""}`, act: "copy-crash", label: "Copy", data: { i } })),
        ...foregroundDeaths(r?.log ?? []).reverse().map((l) => ({ name: `Died on screen · ${l.split(" ").slice(1).join(" ")}`, meta: when(l.split(" ")[0]) })),
        ...(exits ? [exitRow("foreground", exits.foregroundExitData), exitRow("background", exits.backgroundExitData)].filter(Boolean) : []),
        { name: "Log", meta: r?.error || "Shell and page · a day opens newest first", act: "copy-diag", label: "Copy all" },
      ]
    },
    // Under the rows, the log by day (app.js byDay), as Activity's: a row per day, its lines under it once opened.
    html() {
      const log = report ? byDay(report.log ?? [], (l) => Date.parse(l.split(" ")[0])) : []
      return this.rows().map(rowHTML).join("") + (report ? log.map((d) => rowHTML({ name: d.label, meta: `${d.items.length} line${d.items.length === 1 ? "" : "s"} · ${d.span}`, act: "log-day", label: logOpen.has(d.day) ? "Close" : "Open", data: { day: d.day } }) + (logOpen.has(d.day) ? `<pre class="diag">${esc(d.items.slice().reverse().join("\n"))}</pre>` : "")).join("") || `<div class="row"><div class="meta">Nothing yet.</div></div>` : `<div class="row"><div class="meta">Reading…</div></div>`)
    },
    acts() { return acts(this.rows()) },
    fill(main) {
      navigator.storage?.estimate?.().then((est) => { storage = est?.usage || 0; const el = main.querySelector("#cache"); if (el) el.textContent = cacheText() }).catch(() => {})
      if (Date.now() - reportAt >= 5000) readReport().then(() => { if (state.app === "settings" && state.path === "/history") { painted.app = ""; render() } }) // what is in hand paints first
    },
  },
}
const logOpen = new Set() // the log's days unfolded, by their start
// The Debug rows follow the device while History is up: one `diag` every 2 s, the metas rewritten in place.
setInterval(() => {
  if (state.app !== "settings" || state.path !== "/history" || document.hidden) return
  readReport().then(() => { for (const [id, text] of [["load", loadText(report)], ["crashes", crashesText(report)], ["catchup", catchupText()]]) { const el = document.getElementById(id); if (el) el.textContent = text } })
}, 2000)

// The core's own rows: the drive, and its trash — on History, after Activity: emptying it resets the history too.
// The apps' join by title; a title no screen names lands after them on Drive.
function rowSections() {
  const trashed = Object.keys(trash).length
  const sections = [
    { title: "Drive", rows: [{ name: location.host + BASE, meta: driveLine(owned), act: "logout", label: "Log out" }] },
    { title: "Backup", rows: [] },
    { title: "Photos", rows: [] },
    { title: "Trash", rows: [trashed ? { name: `${trashed} item${trashed === 1 ? "" : "s"}`, meta: "Gone for good after 30 days · emptying resets the history too", act: "empty-trash", label: "Empty trash" } : { name: "Empty", meta: "Deleted files wait here for 30 days" }] },
  ]
  for (const s of contributions("settings").flat()) {
    const at = sections.find((x) => x.title === s.title)
    if (at) at.rows.push(...s.rows); else sections.push(s)
  }
  return sections
}
// The three screens: the parts of each, as row sections (by title) or panels (by id), in this order.
const SCREENS = [
  { id: "drive", title: "Drive", parts: ["Drive", "Backup", "Photos"], meta: () => driveLine(owned) },
  { id: "access", title: "Access", parts: ["shares", "devices", "members"], meta: () => ["shares", "devices"].map((id) => panels()[id]?.meta()).filter(Boolean).join(" · ") },
  { id: "history", title: "History", parts: ["activity", "Trash", "debug", "Reports"], meta: () => ["activity", "debug"].map((id) => panels()[id]?.meta()).filter(Boolean).join(" · ") },
]
const screenOf = () => SCREENS.find((s) => s.id === state.path.slice(1))
function screenHTML(screen) {
  const rows = rowSections(), all = panels()
  const named = new Set(SCREENS.flatMap((s) => s.parts))
  const parts = screen.id === "drive" ? [...screen.parts, ...rows.filter((s) => !named.has(s.title)).map((s) => s.title)] : screen.parts
  return parts.map((part) => {
    const s = rows.find((x) => x.title === part)
    if (s) return section(s.title, s.rows.map(rowHTML).join(""))
    const p = all[part]
    return p ? section(p.title, p.html(), p.wrap) : ""
  }).join("")
}

function paintSettings(main) {
  const screen = screenOf()
  const top = main.querySelector(".view")?.scrollTop || 0 // a repaint while the rows count along stays where it was
  main.innerHTML = `<div class="view settings">${screen ? screenHTML(screen) : section("", SCREENS.map((s) => rowHTML({ name: s.title, meta: s.meta(), act: `page-${s.id}`, label: "Open" })).join(""))}</div>`
  main.querySelector(".view").scrollTop = top
  if (screen) for (const part of screen.parts) panels()[part]?.fill?.(main)
}

register("settings", {
  title: "Settings",
  paint: paintSettings,
  place() { return screenOf()?.title ?? "" },
  actions: () => [...acts(rowSections().flatMap((s) => s.rows)), ...Object.values(panels()).flatMap((p) => p.acts?.() ?? [])],
  act(act, el) {
    if (act === "copy-diag" || act === "copy-crash") {
      const text = JSON.stringify(act === "copy-diag" ? { ...report, catchup } : report?.crashes[Number(el.dataset.i)], null, 1)
      navigator.clipboard?.writeText(text).then(() => { el.textContent = "Copied" }, () => { el.textContent = "Cannot copy here" })
      return true
    }
    if (act === "update") { update("asked"); return true }
    if (act === "log-day") { const day = Number(el.dataset.day); if (!logOpen.delete(day)) logOpen.add(day); painted.app = ""; render(); return true }
    if (!act.startsWith("page-")) return false
    const screen = SCREENS.find((s) => s.id === act.slice(5))
    if (!screen) return false
    for (const part of screen.parts) panels()[part]?.open?.()
    dispatch({ type: "go", app: "settings", path: `/${screen.id}` })
    return true
  },
})
