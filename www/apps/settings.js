// Settings: what is set once and read rarely. Three screens behind a root of three rows — Drive (the drive, its
// backup, its photos), Access (shares, devices, members), History (debug, activity) — each a few sections. A section
// is rows of name + meta + one act, or a few `choices` (the one in force lit). An app adds rows with `settings()` —
// { title, rows } or an array of them, onto the section of that title (Drive, Backup, Photos; a title no screen names
// joins the Drive screen) — and whole sections with `panels()`: { id: { title, meta(), open(), fill(main), html(),
// acts() } }, html being the section's rows. Every act, a choice's too, is a hit of the search (`actions`). The acts
// are the core's or the apps' (onAct): this screen only lays them out.
import { BASE, drive } from "../drive.js"
import { catchup, contributions, diag, dispatch, driveLine, esc, owned, painted, pastLabel, register, render, state, trash, update, version } from "../app.js"

const button = (act, label, data, on = false) => `<button class="alt${on ? " on" : ""}" data-act="${esc(act)}"${data ? Object.entries(data).map(([k, v]) => ` data-${k}="${esc(String(v))}"`).join("") : ""}>${esc(label)}</button>`
// A row's `after`: what it unfolds under itself (the log).
const rowHTML = (r) => `<div class="row${r.choices ? " pick" : ""}"><div class="body"><div class="name">${esc(r.name)}</div>${r.meta ? `<div class="meta"${r.id ? ` id="${r.id}"` : ""}>${esc(r.meta)}</div>` : ""}</div>${r.choices ? `<div class="choices">${r.choices.map((c) => button(c.act, c.label, null, c.on)).join("")}</div>` : r.act ? button(r.act, r.label, r.data) : ""}</div>${r.after ?? ""}`
// A meta is one line, cut with an ellipsis; a section with `wrap` (Activity) lets it run on.
const section = (title, body, wrap = false) => body ? `<div class="section${wrap ? " wrap" : ""}">${title ? `<h2>${esc(title)}</h2>` : ""}${body}</div>` : ""
const panels = () => Object.assign({}, ...contributions("panels"))
// A row with an act, and a choice as a row of its own: what the search finds under a query.
const acts = (rows) => rows.flatMap((r) => r.choices ? r.choices.map((c) => ({ name: r.name, meta: r.meta, act: c.act, label: c.label })) : [r]).filter((r) => r.act)

// --- Debug: the version this page runs, the log, how it last died, the trash ---
// A shell answers `diag` (Diag.swift, Diag.kt): CPU, RAM, thermal state, its crash and hang diagnostics, its exit
// counts, and one log of the shell's and the page's events. A browser knows less about itself: cores, the JS heap
// where it says (Chrome), and the page's own errors (app.js diag). The screen shows the log; Copy hands over the
// whole answer with the catch-up's counters, and the crash reports (apps/reporter.js) send it.
export let report = null // the last `diag` answer, or the page's own lines shaped like one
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
let logOpen = false
// "120 lines · 9 days": the log's length, and how far back its oldest line goes.
function logText() {
  if (!report) return "Reading…"
  if (report.error) return report.error
  const log = report.log ?? []
  if (!log.length) return "Nothing yet"
  const days = Math.max(1, Math.ceil((Date.now() - Date.parse(log[0].split(" ")[0])) / 864e5))
  return `${log.length} line${log.length === 1 ? "" : "s"} · ${days} day${days === 1 ? "" : "s"}`
}

// The core's own rows: the drive; Debug's version and log, then the apps' rows (crash reports), then the trash —
// emptying it resets the history too. The apps' join by title; a title no screen names lands after them on Drive.
function rowSections() {
  const trashed = Object.keys(trash).length
  const debug = { title: "Debug", rows: [
    { name: "Version", meta: version ? `${version.v} · ${pastLabel(Date.parse(version.at))}` : "—", act: "update", label: "Update" },
    { name: "Log", meta: logText(), choices: [{ label: logOpen ? "Close" : "Open", act: "log-open" }, { label: "Copy", act: "copy-diag" }], after: logOpen && report?.log?.length ? `<pre class="diag">${esc(report.log.slice().reverse().join("\n"))}</pre>` : "" },
  ] }
  const sections = [
    { title: "Drive", rows: [{ name: location.host + BASE, meta: driveLine(owned), act: "logout", label: "Log out" }] },
    { title: "Backup", rows: [] },
    { title: "Photos", rows: [] },
    debug,
  ]
  for (const s of contributions("settings").flat()) {
    const at = sections.find((x) => x.title === s.title)
    if (at) at.rows.push(...s.rows); else sections.push(s)
  }
  debug.rows.push({ name: "Trash", meta: trashed ? `${trashed} item${trashed === 1 ? "" : "s"} · gone after 30 days · emptying resets the history` : "Empty · deleted files wait here for 30 days", ...(trashed ? { act: "empty-trash", label: "Empty" } : {}) })
  return sections
}
// The three screens: the parts of each, as row sections (by title) or panels (by id), in this order.
const SCREENS = [
  { id: "drive", title: "Drive", parts: ["Drive", "Backup", "Photos"], meta: () => driveLine(owned) },
  { id: "access", title: "Access", parts: ["shares", "devices", "members"], meta: () => ["shares", "devices"].map((id) => panels()[id]?.meta()).filter(Boolean).join(" · ") },
  // Debug reads the device's report as it paints; what is in hand paints first.
  { id: "history", title: "History", parts: ["Debug", "activity"], meta: () => ["Version, the log, the trash", panels().activity?.meta()].filter(Boolean).join(" · "),
    fill() { if (Date.now() - reportAt >= 5000) readReport().then(() => { if (state.app === "settings" && state.path === "/history") { painted.app = ""; render() } }) } },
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
  // A repaint (the rows counting along, the report read again) stays where it was: the screen, and the open log in it.
  const top = main.querySelector(".view")?.scrollTop || 0, logTop = main.querySelector("pre.diag")?.scrollTop || 0
  main.innerHTML = `<div class="view settings">${screen ? screenHTML(screen) : section("", SCREENS.map((s) => rowHTML({ name: s.title, meta: s.meta(), act: `page-${s.id}`, label: "Open" })).join(""))}</div>`
  main.querySelector(".view").scrollTop = top
  const log = main.querySelector("pre.diag")
  if (log) log.scrollTop = logTop
  if (screen) { screen.fill?.(); for (const part of screen.parts) panels()[part]?.fill?.(main) }
}

register("settings", {
  title: "Settings",
  paint: paintSettings,
  place() { return screenOf()?.title ?? "" },
  actions: () => [...acts(rowSections().flatMap((s) => s.rows)), ...Object.values(panels()).flatMap((p) => p.acts?.() ?? [])],
  act(act, el) {
    if (act === "copy-diag") {
      navigator.clipboard?.writeText(JSON.stringify({ ...report, catchup }, null, 1)).then(() => { el.textContent = "Copied" }, () => { el.textContent = "Cannot copy here" })
      return true
    }
    if (act === "update") { update("asked"); return true }
    if (act === "log-open") { logOpen = !logOpen; painted.app = ""; render(); return true }
    if (!act.startsWith("page-")) return false
    const screen = SCREENS.find((s) => s.id === act.slice(5))
    if (!screen) return false
    for (const part of screen.parts) panels()[part]?.open?.()
    dispatch({ type: "go", app: "settings", path: `/${screen.id}` })
    return true
  },
})
