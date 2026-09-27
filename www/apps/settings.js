// Settings: what is set once and read rarely — the drive, its pages (Devices, Shares, and every app's: one screen
// each, Back returns here), the device's caches, and what this device says about itself. Rows of name + meta + one
// act, or a few `choices` (the one in force lit), in sections; an app adds rows with `settings()` — a section of its
// own (Photos), or one of these by title (Drive, Advanced) — and pages with `pages()`. Every act, a choice's too, is
// also a hit of the search (`actions`). The acts are the core's or the apps' (onAct): this screen only lays them out.
import { BASE, drive } from "../drive.js"
import { catchup, clock, contributions, diag, dispatch, driveLine, esc, openedText, owned, pastLabel, pins, pretty, register, state, trash, update, version } from "../app.js"

const button = (act, label, data, on = false) => `<button class="alt${on ? " on" : ""}" data-act="${esc(act)}"${data ? Object.entries(data).map(([k, v]) => ` data-${k}="${esc(String(v))}"`).join("") : ""}>${esc(label)}</button>`
const rowHTML = (r) => `<div class="row${r.choices ? " pick" : ""}"><div class="body"><div class="name">${esc(r.name)}</div>${r.meta ? `<div class="meta"${r.id ? ` id="${r.id}"` : ""}>${esc(r.meta)}</div>` : ""}</div>${r.choices ? `<div class="choices">${r.choices.map((c) => button(c.act, c.label, null, c.on)).join("")}</div>` : r.act ? button(r.act, r.label, r.data) : ""}</div>`
// A meta is one line, cut with an ellipsis; a section with `wrap` (Debug, the crash log) lets it run on.
const section = (s) => s?.rows.length ? `<div class="section${s.wrap ? " wrap" : ""}"><h2>${esc(s.title)}</h2>${s.rows.map(rowHTML).join("")}</div>` : ""
const allPages = () => Object.assign({}, ...contributions("pages"), own)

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
  if (r.crashes.length) bits.push(`${r.crashes.length} crash${r.crashes.length > 1 ? "es" : ""}, last ${when(r.crashes[0].at)}`)
  if (deaths.length) bits.push(`${deaths.length} died on screen`)
  const gone = (r.log || []).filter((l) => / webcontent gone /.test(l)).length
  if (gone) bits.push(`reclaimed ${gone}×`)
  return bits.join(" · ") || (shell() ? "None · MetricKit reports at the next launch" : "Page errors and boots")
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
        section({ title: "Crashes and hangs", wrap: true, rows: r.crashes.map((c, i) => ({ name: crashLine(c), meta: `${c.diagnosticMetaData?.appVersion ?? ""} (${c.diagnosticMetaData?.appBuildVersion ?? ""}) · iOS ${c.diagnosticMetaData?.osVersion ?? ""} · ${c.diagnosticMetaData?.deviceType ?? ""}`, act: "copy-crash", label: "Copy", data: { i } })) }),
        section({ title: "Died on screen", wrap: true, rows: foregroundDeaths(r.log || []).reverse().map((l) => ({ name: l.split(" ").slice(1).join(" "), meta: when(l.split(" ")[0]) })) }),
        section({ title: "Exits, last day", wrap: true, rows: exits ? [exitRow("Foreground", exits.foregroundExitData), exitRow("Background", exits.backgroundExitData)].filter(Boolean) : [] }),
        `<div class="section wrap"><h2>Log</h2><div class="row"><div class="meta">${esc(r.error || "Newest first · shell and page")}</div><button class="alt" data-act="copy-diag">Copy all</button></div><pre class="diag">${esc((r.log || []).slice().reverse().join("\n") || "Nothing yet.")}</pre></div>`,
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
  return [storage ? pretty(storage) : "Nothing yet", pinned.length ? `offline: ${pinned.map((p) => p.split("/").pop()).join(", ")}` : ""].filter(Boolean).join(" · ")
}

// The screen, as data: sections of rows. The apps' rows join by title (Drive, Advanced) or stand as their own section.
function model() {
  const page = (id) => { const p = allPages()[id]; return { name: p.title, meta: p.meta?.() ?? "", act: `page-${id}`, label: "Open" } }
  const trashed = Object.keys(trash).length
  const sections = [
    { title: "Drive", rows: [
      { name: location.host + BASE, meta: driveLine(owned), act: "logout", label: "Log out" },
    ] },
    { title: "More", rows: Object.keys(allPages()).filter((id) => !own[id]).map(page) },
    { title: "Advanced", rows: [
      { name: "Cache", meta: cacheText(), id: "cache", act: "clear-data", label: "Clear" },
      { name: "Trash", meta: trashed ? `${trashed} item${trashed === 1 ? "" : "s"} · 30 days` : "Empty", act: trashed ? "empty-trash" : "", label: "Empty trash" },
      { name: "Version", meta: version ? `${version.v} · ${pastLabel(Date.parse(version.at))}` : "—", act: "update", label: "Update" },
    ] },
  ]
  for (const s of contributions("settings").flat()) {
    const at = sections.find((x) => x.title === s.title)
    if (at) at.rows.push(...s.rows); else sections.push(s)
  }
  sections.push({ title: "Debug", wrap: true, rows: [
    { name: "Metrics", meta: loadText(Date.now() - reportAt < 5000 ? report : null), id: "load" },
    { name: "Timings", meta: catchupText(), id: "catchup" },
    { name: "Crashes", meta: crashesText(Date.now() - reportAt < 5000 ? report : null), id: "crashes", act: "page-crashes", label: "Open" },
  ] })
  return sections
}

function paintSettings(main) {
  const sub = state.path.slice(1)
  const page = sub && allPages()[sub]
  if (page) {
    main.innerHTML = `<div class="view settings">${page.html()}</div>`
    page.fill?.(main)
    return
  }
  const top = main.querySelector(".view")?.scrollTop || 0 // a repaint while the rows count along stays where it was
  main.innerHTML = `<div class="view settings">${model().map(section).join("")}</div>`
  main.querySelector(".view").scrollTop = top
  navigator.storage?.estimate?.().then((est) => { storage = est?.usage || 0; const el = main.querySelector("#cache"); if (el) el.textContent = cacheText() }).catch(() => {})
  if (Date.now() - reportAt >= 5000) readReport().then(() => { const load = main.querySelector("#load"), cr = main.querySelector("#crashes"); if (load) load.textContent = loadText(report); if (cr) cr.textContent = crashesText(report) })
}

register("settings", {
  title: "Settings",
  paint: paintSettings,
  place() { const p = allPages()[state.path.slice(1)]; return p ? esc(p.title) : "" },
  // Every row with an act, here and on the pages, and every choice as a row of its own: what the search finds under a query.
  actions: () => [...model().flatMap((s) => s.rows.flatMap((r) => r.choices ? r.choices.map((c) => ({ name: r.name, meta: r.meta, act: c.act, label: c.label })) : [r])), ...Object.values(allPages()).flatMap((p) => p.acts?.() ?? [])].filter((r) => r.act),
  act(act, el) {
    if (act === "copy-diag" || act === "copy-crash") {
      const text = JSON.stringify(act === "copy-diag" ? { ...report, catchup } : report?.crashes[Number(el.dataset.i)], null, 1)
      navigator.clipboard?.writeText(text).then(() => { el.textContent = "Copied" }, () => { el.textContent = "Cannot copy here" })
      return true
    }
    if (act === "update") { update("asked"); return true }
    if (!act.startsWith("page-")) return false
    const id = act.slice(5)
    allPages()[id]?.open?.()
    dispatch({ type: "go", app: "settings", path: `/${id}` })
    return true
  },
})
