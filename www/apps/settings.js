// Settings: what is set once and read rarely — the drive and its keys, the shell's background work, the device's
// caches — and the pages behind it: Activity, Shares, Members, one screen each, Back returns here. Rows of name +
// meta + one act, in sections; an app adds its own section with `settings()` (Photos: the index) and its own pages
// with `pages` (members.js). The acts are the core's (app.js onAct): this screen only lays them out.
import { BASE, drive } from "../drive.js"
import { backup, bgOn, catchup, contributions, diag, dispatch, esc, owned, pages, pins, pretty, register, state } from "../app.js"

const row = (name, meta, act, label) => `<div class="row"><div class="body"><div class="name">${esc(name)}</div>${meta ? `<div class="meta">${esc(meta)}</div>` : ""}</div>${act ? `<button class="alt" data-act="${esc(act)}">${esc(label)}</button>` : ""}</div>`
const section = (title, rows) => rows.length ? `<div class="section"><h2>${esc(title)}</h2>${rows.join("")}</div>` : ""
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
// The catch-up since the drive opened: unlock to paint, the thumbnails fetched, the originals read, what the mint
// made of them. Numbers, one line, from `catchup` (app.js); "Nothing yet" until the drive is open.
const clock = (ms) => ms < 60_000 ? `${(ms / 1000).toFixed(1)} s` : `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)}`
const catchupText = () => {
  const c = catchup, parts = []
  if (c.paintAt) parts.push(`Opened in ${clock(c.paintAt - c.unlockAt)}`)
  if (c.fetch.n) parts.push(`${c.fetch.n.toLocaleString()} thumbnails fetched, ${pretty(c.fetch.bytes)}${c.fetch.end ? ` in ${clock(c.fetch.end - c.fetch.at)}` : ", fetching"}`)
  if (c.originals.n) parts.push(`${c.originals.n.toLocaleString()} reads of originals, ${pretty(c.originals.bytes)}`)
  if (c.make.at) parts.push(`${c.make.made.toLocaleString()} made, ${c.make.failed.toLocaleString()} failed${c.make.end ? ` in ${clock(c.make.end - c.make.at)}` : ", making"}`)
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
      const exitRow = (label, d) => d ? row(label, Object.entries(d).filter(([, n]) => n).map(([k, n]) => `${k.replace(/^cumulative|ExitCount$/g, "")} ${n}`).join(" · ") || "none", "", "") : ""
      return [
        section("Crashes and hangs", r.crashes.map((c, i) => `<div class="row"><div class="body"><div class="name">${esc(crashLine(c))}</div><div class="meta">${esc(`${c.diagnosticMetaData?.appVersion ?? ""} (${c.diagnosticMetaData?.appBuildVersion ?? ""}) · iOS ${c.diagnosticMetaData?.osVersion ?? ""} · ${c.diagnosticMetaData?.deviceType ?? ""}`)}</div></div><button class="alt" data-act="copy-crash" data-i="${i}">Copy</button></div>`)),
        section("Runs that ended on screen", foregroundDeaths(r.log || []).reverse().map((l) => row(l.split(" ").slice(1).join(" "), when(l.split(" ")[0]), "", ""))),
        exits ? section("Exits, last day (MetricKit)", [exitRow("In the foreground", exits.foregroundExitData), exitRow("In the background", exits.backgroundExitData)]) : "",
        `<div class="section"><h2>Log</h2><div class="row"><div class="meta">${esc(r.error || "Newest first. The shell's lines and the page's; a run that ends without \"scene background\" died on screen.")}</div><button class="alt" data-act="copy-diag">Copy everything</button></div><pre class="diag">${esc((r.log || []).slice().reverse().join("\n") || "Nothing yet.")}</pre></div>`,
      ].join("")
    },
    fill(main) { readReport().then(() => { if (state.app === "settings" && state.path === "/crashes") main.innerHTML = `<div class="view settings">${own.crashes.html()}</div>` }) }, // as of now: what is in hand painted first
  },
}
// The Load row follows the phone while Settings is up: one `diag` every 2 s, the meta rewritten in place.
setInterval(() => {
  if (state.app !== "settings" || state.path !== "/" || document.hidden) return
  readReport().then(() => { const load = document.getElementById("load"), cr = document.getElementById("crashes"), cu = document.getElementById("catchup"); if (load) load.textContent = loadText(report); if (cr) cr.textContent = crashesText(report); if (cu) cu.textContent = catchupText() })
}, 2000)

function paintSettings(main) {
  const sub = state.path.slice(1)
  const page = sub && allPages()[sub]
  if (page) {
    main.innerHTML = `<div class="view settings">${page.html()}</div>`
    page.fill?.(main)
    return
  }
  const shell = drive.hasFiles()
  const pinned = pins()
  const s = [
    section("Drive", [
      row(location.host + BASE, `${Object.keys(owned).length.toLocaleString()} files · ${pretty(Object.values(owned).reduce((n, e) => n + (e.size || 0), 0))}`, "logout", "Log out"),
      row("Passkeys", state.creds ? `${state.creds} on this drive` : "None yet", "enroll", "Add this device"),
      row("Computers", "A code for `past login` on a Mac or a PC, tied to this device's passkey", "computer", "Add a computer"),
      row("Recovery code", "The only way in without a passkey; rotating it voids the old one", "recovery", "New code"),
    ]),
    section("More", Object.entries(allPages()).filter(([id]) => !own[id]).map(([id, p]) => row(p.title, p.meta?.() ?? "", `page-${id}`, "Open"))),
    ...contributions("settings"),
    section("This device", [
      ...(drive.hasPhotos() ? [
        row("Backup", backup.at ? (backup.left ? `${backup.left} of ${backup.total} photos still to back up` : `Every photo backed up · ${backup.total}`) : "The camera roll into the drive, encrypted", "backup", "Back up now"),
        row("Free up", "Photos safely on the drive leave the phone — verified first, one by one", "freeup", "Free up space"),
      ] : []),
      ...(shell ? [row("Background backup & index", bgOn ? "On: the phone works on the charger, unlocked or not" : "Off: nothing runs unless the app is open", "background", bgOn ? "Turn off" : "Turn on")] : []),
      ...(shell ? [row("Sync folders", "A folder on this device mirrored into the drive", "sync-folder", "Add")] : []),
      row("Offline originals", pinned.length ? `Kept: ${pinned.join(", ")}` : "Files opened here stay on the device; a folder can be kept whole from the search", "clear-data", "Clear"),
      `<div class="row"><div class="body"><div class="name">Load</div><div class="meta" id="load">${esc(loadText(Date.now() - reportAt < 5000 ? report : null))}</div></div></div>`,
      `<div class="row"><div class="body"><div class="name">Catch-up</div><div class="meta" id="catchup">${esc(catchupText())}</div></div></div>`,
      `<div class="row"><div class="body"><div class="name">Crashes</div><div class="meta" id="crashes">${esc(crashesText(Date.now() - reportAt < 5000 ? report : null))}</div></div><button class="alt" data-act="page-crashes">Open</button></div>`,
    ]),
  ]
  main.innerHTML = `<div class="view settings">${s.join("")}<div id="storage" class="meta"></div></div>`
  navigator.storage?.estimate?.().then((est) => { const el = main.querySelector("#storage"); if (el && est?.usage) el.textContent = `${pretty(est.usage)} of this device's storage in use by Past` }).catch(() => {})
  if (Date.now() - reportAt >= 5000) readReport().then(() => { const load = main.querySelector("#load"), cr = main.querySelector("#crashes"); if (load) load.textContent = loadText(report); if (cr) cr.textContent = crashesText(report) })
}

register("settings", {
  title: "Settings",
  paint: paintSettings,
  place() { const p = allPages()[state.path.slice(1)]; return p ? esc(p.title) : "" },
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
