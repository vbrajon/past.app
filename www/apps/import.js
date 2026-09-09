// Import: Google Takeout zips, read locally, sealed, uploaded (import-zip.js does the reading and planning).
import { drive } from "../drive.js"
import * as gdrive from "./import-gdrive.js"
import { VIDEO, attended, dispatch, esc, failed, mediaBusy, owned, pretty, refreshDrive, register, render, state } from "../app.js"

// Pick or drop zips → plan from the central directories (no bytes read) → a sheet lists
// Photos/<year>, Drive and the rest with counts and bytes; ticked groups import in that
// order, photos first. Records land in the journal like another device's writes and
// refreshDrive replays them. Delete this block and the directory: nothing else names them.
// Shells: the native picker copies the zips into the app (`importPick`), the plan reads them by
// ranges (`importRead`), and the shell runs the uploads itself (`importStart`) — now, then as a
// background task once the app is put away, an OS notification at the end. Restores are journaled
// here at once; album links wait in localStorage until their photo has landed (`importTick`).

let takeout = null // { plan, zips, groups: [{ key, items, bytes, restore, on }] } behind the sheet
let importState = null // shell: { total, done, failed, zips: [{ name, state, text }], left } while a native import or a Takeout queue runs
let importSig = "", importPoll = null, importShown = false, importWants = false

const nativeZip = ({ id, name, size }) => ({
  id, name, size,
  slice(a = 0, b = size) {
    const length = Math.max(0, Math.min(b, size) - a)
    const arrayBuffer = async () => drive.b64dec((await drive.nativeCall("importRead", { id, offset: a, length })).body).buffer
    return { size: length, arrayBuffer, stream: () => new ReadableStream({ async pull(c) { c.enqueue(new Uint8Array(await arrayBuffer())); c.close() } }) }
  },
})
async function pickNative() {
  if (mediaBusy) return
  dispatch({ type: "busy", text: "Copying zips…" })
  try {
    await previewTakeout((await drive.nativeCall("importPick")).map(nativeZip))
    if (!takeout) await drive.nativeCall("importCancel") // no sheet: the copies go
  } catch (e) { if (!/cancel/i.test(e.message)) alert(e.message) }
  finally { dispatch({ type: "busy", text: "" }) }
}
async function startNative(plan, items, quiet = false) {
  dispatch({ type: "busy", text: "Keeping sidecars…" })
  try {
    const { nativePlan, putBundles } = await import("./import-zip.js")
    await putBundles(drive, plan) // before the shell may delete the zip
    dispatch({ type: "busy", text: "Starting import…" })
    const { uploads, links } = await nativePlan(drive, plan, items)
    localStorage.driveImportLinks = JSON.stringify([...JSON.parse(localStorage.driveImportLinks || "[]"), ...links])
    await drive.nativeCall(uploads.length || quiet ? "importStart" : "importCancel", { items: uploads }) // quiet: a Takeout zip, appended to the shell's queue - nothing new means nothing appended, never a cancel
    await refreshDrive()
    await importTick()
    if (uploads.length && !quiet) alert(`Importing ${uploads.length} files. It goes on in the background; you will be notified when it is done.`)
  } catch (e) { if (quiet) throw e; alert(e.message) }
  finally { dispatch({ type: "busy", text: "" }) }
}
// Mac shell: Takeout download links go to the shell, which fetches zips a few ahead of the import (Takeout.swift) and
// raises `drive-import` for each as its turn comes — planned here with every group ticked, then imported like a picked batch.
// `takeoutNext` tells the shell this zip is planned (or had nothing new), or why not: the shell shows `why` and offers it again.
async function queueLinks(text) {
  const urls = text.match(/https?:\/\/[^\s"'<>,\]\[]+/g) ?? [] // a plain list, a JSON array, a page's worth of prose: only the links matter
  if (!urls.length) return
  if (state.app !== "import") dispatch({ type: "go", app: "import" })
  await drive.nativeCall("importLinks", { urls }).catch((e) => alert(e.message))
  await importTick() // the rows appear now, not at the next sync tick
}
addEventListener("drive-import", async (e) => {
  let why = null, stats = null
  try {
    const { planTakeout } = await import("./import-zip.js")
    const plan = await planTakeout(drive, e.detail.map(nativeZip))
    const media = plan.items.filter((it) => !it.link && !it.restore)
    stats = { files: plan.items.length, photos: media.filter((it) => /^\/photos\//.test(it.path) && !VIDEO.test(it.path)).length, videos: media.filter((it) => VIDEO.test(it.path)).length, bytes: media.reduce((s, it) => s + it.e.size, 0) }
    await startNative(plan, plan.items, true) // no new file: still keeps the sidecars; takeoutNext then frees the zip
  } catch (err) { why = err.message || String(err) } // locked, offline, a bad zip: the shell shows it and offers the zip again
  finally { drive.nativeCall("takeoutNext", { id: e.detail[0]?.id, ...(why ? { ok: false, why } : { ok: true, stats }) }).catch(() => {}) }
})
// Every sync tick on a shell: progress for the palette, links whose photo has landed, the final word.
async function importTick() {
  if (!drive.hasFiles()) return
  const st = await drive.nativeCall("importState").catch(() => null)
  if (st?.finished) await refreshDrive() // the last records landed after this tick's refresh
  const pending = JSON.parse(localStorage.driveImportLinks || "null")
  if (pending) {
    const { resolveLinks } = await import("./import-zip.js")
    const { found, left } = resolveLinks(owned, pending)
    for (const { src, path } of found) await drive.journal(drive.linkRec(src, path))
    if (left.length && st && !st.finished) localStorage.driveImportLinks = JSON.stringify(left)
    else delete localStorage.driveImportLinks // the rest never got their photo: in the errors below
    if (found.length) await refreshDrive()
  }
  if (st?.finished) {
    await drive.nativeCall("importCancel").catch(() => {})
    if (!st.zips) alert(`Imported ${st.done - st.failed} files.${failed(st.errors)}`) // a queue of zips: the shell notifies at the end, an alert here would freeze the page
  }
  const now = st && (st.zips || !st.finished) ? st : null
  const sig = now ? JSON.stringify(now) : ""
  if (sig !== importSig) { importSig = sig; importState = now; render() }
  // The Takeout page comes up by itself: once per load while a run is on, and each time Google wants the user.
  const wants = !!now?.google?.wantsUser
  if (now?.busy && state.app !== "import" && !drive.link && (!importShown || (wants && !importWants))) dispatch({ type: "go", app: "import" })
  if (now?.busy) importShown = true
  importWants = wants
  clearTimeout(importPoll)
  if (now?.busy) importPoll = setTimeout(importTick, 2000) // the page follows the run, not the sync tick: it is what brings Google's window up
}

const pickZip = Object.assign(document.createElement("input"), { type: "file", multiple: true, accept: ".zip,application/zip", hidden: true })
const dropzone = Object.assign(document.createElement("div"), { className: "dropzone", textContent: "Drop Takeout zips" })
document.body.append(pickZip, dropzone)
pickZip.addEventListener("change", () => {
  const files = [...pickZip.files]
  pickZip.value = ""
  previewTakeout(files)
})
// Dropzone: the whole window while unlocked — zips, or Takeout links where the shell can fetch them.
// dragleave with no relatedTarget = left the window.
const dropKind = (e) => (e.dataTransfer?.types.includes("Files") ? "files" : e.dataTransfer?.types.includes("text/uri-list") && drive.hasLinks() ? "links" : null)
const dropOk = (e) => dropKind(e) && state.session === "unlocked" && !drive.link
addEventListener("dragover", (e) => { if (!dropOk(e)) return; e.preventDefault(); document.body.classList.add("dropping") })
addEventListener("dragleave", (e) => { if (!e.relatedTarget) document.body.classList.remove("dropping") })
addEventListener("drop", (e) => {
  document.body.classList.remove("dropping")
  if (!dropOk(e)) return
  e.preventDefault()
  if (dropKind(e) === "links") queueLinks(e.dataTransfer.getData("text/uri-list"))
  else previewTakeout([...e.dataTransfer.files])
})

// Groups are what the sheet ticks: photos and videos of a year apart (a first pass without the videos, a second for
// them - only the ticked bytes are read, a zip already imported costs its directory), then Albums, Drive, the rest.
const groupOf = (path) => { const y = path.match(/^\/photos\/(\d{4})\//)?.[1]; return y ? `${VIDEO.test(path) ? "Videos" : "Photos"}/${y}` : path.startsWith("/Albums/") ? "Albums" : path.startsWith("/gdrive/") ? "Drive" : "Other" }
const groupRank = (k) => (k.startsWith("Photos/") ? 0 : k.startsWith("Videos/") ? 1 : k === "Albums" ? 2 : k === "Drive" ? 3 : 4)
async function previewTakeout(files) {
  files = files.filter((f) => /\.zip$/i.test(f.name))
  if (!files.length) { alert("Drop Google Takeout .zip archives."); return }
  if (mediaBusy) return
  dispatch({ type: "busy", text: "Reading zips…" })
  try {
    const { planTakeout } = await import("./import-zip.js")
    const plan = await planTakeout(drive, files)
    const by = new Map()
    for (const it of plan.items) {
      const key = groupOf(it.path)
      if (!by.has(key)) by.set(key, { key, items: [], bytes: 0, restore: 0, on: true })
      const g = by.get(key)
      g.items.push(it)
      if (it.restore) g.restore++
      else if (!it.link) g.bytes += it.e.size // a restore or a link uploads nothing
    }
    // Photos newest year first, then Albums (links to them), Drive, the rest: the import runs in this order.
    const groups = [...by.values()].sort((a, b) => groupRank(a.key) - groupRank(b.key) || b.key.localeCompare(a.key))
    takeout = { plan, zips: files.length, groups }
    if (state.app !== "import") dispatch({ type: "go", app: "import" })
    dispatch({ type: "sheet", sheet: { kind: "import" } })
  } catch (e) { alert(e.message) }
  finally { dispatch({ type: "busy", text: "" }) }
}
document.addEventListener("change", (e) => {
  const key = e.target.dataset?.group
  if (!key || !takeout) return
  takeout.groups.find((g) => g.key === key).on = e.target.checked
  dispatch({ type: "sheet", sheet: { kind: "import" } })
})

// What the palette and the page say about a running shell import: files of this zip, zips still to come.
const importLine = (st) => [st.total != null && `${st.done}/${st.total} files${st.failed ? ` · ${st.failed} failed` : ""}`, st.left && `${st.left} zip${st.left === 1 ? "" : "s"} to go`].filter(Boolean).join(" · ")
// The Takeout page: Upload a zip, the archive page's address + Import (Mac shell) — the field holds the running address and
// its button says Cancel while a run is on — and the run as the shell reports it: what is happening now, the clock, the
// size of the job, what was planned so far, Google's session, the disk and "Download all now", the zips behind a summary.
function paintTakeout(main) {
  main.innerHTML = `<div class="takeout">
    <div class="row"><button class="alt" data-act="takeout-pick">Upload a zip</button><span class="meta">or drop it anywhere on this window</span></div>
    ${gdrive.configured && !drive.hasFiles() ? `<div class="row"><button class="alt" data-act="takeout-gdrive">Import from Google Drive</button><span class="meta">Takeout can save the export to your Drive: pick the zips there, they are read and sealed here, about an hour per 100 GB.</span></div>
    <div id="tk-google"></div>` : ""}
    ${drive.hasLinks() ? `<form class="row" id="tk-form"><input id="tk-link" type="url" placeholder="https://accounts.google.com/AccountChooser?continue=https://takeout.google.com/..." spellcheck="false" autocomplete="off"><button class="go" type="submit">Import</button></form>
    <div class="meta">The archive page from Takeout's email. Google may ask you to sign in, in its own window.</div>` : ""}
    <div id="tk-run"></div>
  </div>`
  paintRun()
  paintGoogle()
}
// Google's hourly token renewal needs a click when the popup blocker refused it: the import waits on this button.
function paintGoogle() {
  const q = document.getElementById("tk-google")
  if (q) q.innerHTML = gdrive.paused() ? `<div class="row"><span class="meta">Google needs a click to go on</span><button class="go" data-act="takeout-google">Continue with Google</button></div>` : ""
}
function googleWait() {
  if (state.app !== "import") dispatch({ type: "go", app: "import" })
  paintGoogle()
}
const dur = (ms) => {
  const m = Math.round(ms / 60000), h = Math.floor(m / 60)
  return h >= 24 ? `${Math.floor(h / 24)} d ${h % 24} h` : h ? `${h} h ${String(m % 60).padStart(2, "0")}` : m ? `${m} min` : `${Math.round(ms / 1000)} s`
}
function paintRun() {
  const q = document.getElementById("tk-run")
  if (!q) return
  const st = importState
  // The field: the running address, and Cancel, while the run is on. Touched only when that changes: typing survives the 2 s repaint.
  const form = document.getElementById("tk-form")
  if (form && form.dataset.busy !== String(!!st?.busy)) {
    form.dataset.busy = String(!!st?.busy)
    const f = form.querySelector("input"), b = form.querySelector("button")
    f.readOnly = !!st?.busy
    if (st?.busy) { f.value = st.source ?? ""; b.textContent = "Cancel"; b.type = "button"; b.dataset.act = "import-abort"; b.className = "alt" }
    else { f.value = ""; b.textContent = "Import"; b.type = "submit"; delete b.dataset.act; b.className = "go" }
  }
  if (!st?.zips) { q.innerHTML = ""; return }
  const zips = st.zips, n = zips.length
  const sum = (k) => zips.reduce((s, z) => s + (z[k] ?? 0), 0) // the page's stats per zip, merged into its row
  const eta = st.eta ?? null // the shell: the pace of the last eight zips, none right after a relaunch or an idle spell
  const over = zips.filter((z) => z.state === "done" || z.state === "failed").length
  const cur = zips.find((z) => z.state === "importing"), dl = zips.find((z) => z.state === "downloading")
  const now = [cur && `${cur.name} of ${n} · ${cur.text}`, dl && `${dl.name} downloading ${dl.text}`, !cur && !dl && (st.busy ? `${over} of ${n} zips` : `${over} of ${n} zips · finished`)].filter(Boolean).join(" · ")
  const elapsed = st.startedAt ? (st.endedAt ?? Date.now()) - st.startedAt : 0
  const g = st.google ?? {}
  const since = g.checkedAt ? Date.now() - g.checkedAt : null
  const check = since != null ? ` · checked ${dur(since)} ago${since < g.checkEvery ? `, asks again in ~${dur(g.checkEvery - since)}` : ", may ask at the next download"}` : ""
  const google = g.wantsUser ? `Google wants you: sign in or confirm in its window` : g.signedIn ? `Google signed in${g.expires ? ` until ${new Date(g.expires).toLocaleDateString()}` : ""}${check}` : `Google signed out: its window will ask`
  // Rates: each zip's download and import as it happened, and the mean of the ones over.
  const rate = (r) => (r && r.s > 0 && r.bytes > 0 ? `${pretty(r.bytes / r.s)}/s · ${dur(r.s * 1000)}` : "")
  const mean = (k) => { const rs = zips.map((z) => z[k]).filter((r) => r && r.s > 0 && r.bytes > 0); const b = rs.reduce((s, r) => s + r.bytes, 0), t = rs.reduce((s, r) => s + r.s, 0); return b && t ? `${pretty(b / t)}/s over ${rs.length}` : "" }
  const rates = [mean("down") && `↓ ${mean("down")}`, mean("up") && `↑ ${mean("up")}`].filter(Boolean).join(" · ")
  const p = st.prefetch ?? {}
  const rows = zips.map((z) => `<div class="row"><div class="body"><div class="name">${esc(z.name)}${z.file ? ` <span class="meta">${esc(z.file)}</span>` : ""}</div><div class="meta${z.state === "failed" ? " err" : ""}">${esc(z.text)}${z.down ? ` · ↓ ${rate(z.down)}` : ""}${z.up ? ` · ↑ ${rate(z.up)}` : ""}</div></div></div>`)
  q.innerHTML = `<div class="bar"><b>${Math.round(st.pct * 100)} %</b><i style="width:${Math.round(st.pct * 100)}%"></i></div>
    <div class="meta">${now}</div>
    <div class="meta">${dur(elapsed)}${eta != null ? ` · about ${dur(eta)} left` : ""}</div>
    ${st.zip ? `<div class="meta">${n} zip${n === 1 ? "" : "s"} · ${pretty(st.zip)} each · ~${pretty(st.zip * n)}</div>` : ""}
    ${sum("files") ? `<div class="meta">${sum("files")} files · ${sum("photos")} photos · ${sum("videos")} videos · ${pretty(sum("bytes"))} planned so far</div>` : ""}
    ${rates ? `<div class="meta">${rates}</div>` : ""}
    <div class="meta">${google}</div>
    <div class="row"><span class="meta">Disk ${pretty(p.free)} free</span><button class="alt" data-act="takeout-prefetch"${p.on ? "" : " disabled"}>Download all now</button>${st.left && !p.on ? `<span class="meta">needs ${pretty(p.need)}</span>` : ""}</div>
    <details${open ? " open" : ""}><summary class="meta">${n} zip${n === 1 ? "" : "s"}</summary><div class="list">${rows.join("")}</div></details>`
}
document.addEventListener("submit", (e) => { if (e.target.id === "tk-form") { e.preventDefault(); app.act("takeout-links") } })
const app = {
  title: "Takeout",
  paint: paintTakeout,
  extra: paintRun,
  commands: () => (drive.link || state.app === "import" ? [] : [{ name: importState?.busy ? `Importing · ${importLine(importState)}` : "Import Takeout", act: "import-takeout" }]),
  tick: importTick,
  sheet(s) {
    if (s.kind !== "import") return null
    const { plan, zips, groups } = takeout
    const on = groups.filter((g) => g.on)
    const n = on.reduce((s, g) => s + g.items.length, 0), bytes = on.reduce((s, g) => s + g.bytes, 0)
    const count = (g) => (g.key === "Albums" ? `${g.items.length} links · ${new Set(g.items.map((it) => it.path.split("/")[2])).size} albums` : g.key.startsWith("Photos/") ? `${g.items.length} photos` : g.key.startsWith("Videos/") ? `${g.items.length} videos` : `${g.items.length} files`)
    const rows = groups.map((g) => `<label class="row"><input type="checkbox" data-group="${esc(g.key)}"${g.on ? " checked" : ""}>
      <div class="body"><div class="name">${esc(g.key)}</div><div class="meta">${count(g)} · ${pretty(g.bytes)}${g.restore ? ` · ${g.restore} back from Trash` : ""}</div></div></label>`)
    const notes = [`${zips} zip${zips === 1 ? "" : "s"}`, plan.present && `${plan.present} already on the drive`].filter(Boolean)
    return `<h2>Import Takeout</h2>
      <div class="meta">${notes.join(" · ")}</div>
      ${rows.join("") || `<div class="meta">Nothing new in these archives.</div>`}
      <div class="row"><button class="go" data-act="import-go"${n ? "" : " disabled"}>Import ${n} files · ${pretty(bytes)}</button><button class="alt" data-act="import-cancel">Cancel</button></div>`
  },
  act(act) {
    if (act === "import-takeout") { dispatch({ type: "go", app: "import" }); importTick(); return true }
    if (act === "takeout-links") {
      const f = document.getElementById("tk-link")
      queueLinks(f.value)
      f.value = ""
      return true
    }
    if (act === "takeout-prefetch") { drive.nativeCall("takeoutPrefetch").then(importTick).catch((e) => alert(e.message)); return true }
    if (act === "takeout-pick") { if (drive.hasFiles()) pickNative(); else pickZip.click(); return true }
    if (act === "takeout-gdrive") { gdrive.pickZips(googleWait).then((zips) => { if (zips.length) previewTakeout(zips) }).catch((e) => alert(e.message)); return true }
    if (act === "takeout-google") { gdrive.resume().catch((e) => alert(e.message)).then(paintGoogle); return true }
    if (act === "import-cancel") {
      takeout = null
      dispatch({ type: "sheet", sheet: null })
      if (drive.hasFiles()) drive.nativeCall("importCancel").catch(() => {})
      return true
    }
    if (act === "import-abort") {
      delete localStorage.driveImportLinks
      importState = null; importSig = ""
      drive.nativeCall("importCancel", { all: true }).catch(() => {})
      render()
      return true
    }
    if (act !== "import-go") return false
    const { plan, groups } = takeout
    const items = groups.filter((g) => g.on).flatMap((g) => g.items)
    takeout = null
    dispatch({ type: "sheet", sheet: null })
    if (drive.hasFiles()) { startNative(plan, items); return true }
    attended(async (progress) => {
      progress("Importing…")
      const { importTakeout } = await import("./import-zip.js")
      const r = await importTakeout(drive, plan, { items, onProgress: ({ done, total, bytes }) => progress(`Importing ${done}/${total} · ${pretty(bytes)}`) })
      await refreshDrive()
      return `Imported ${r.imported} files · ${pretty(r.bytes)} in ${Math.round(r.seconds)} s.${r.restored ? `\n${r.restored} restored from Trash.` : ""}${r.same ? `\n${r.same} already on the drive under another name, same bytes.` : ""}${r.linked ? `\n${r.linked} album links.` : ""}${r.bundled ? `\n${r.bundled} sidecar bundle${r.bundled === 1 ? "" : "s"} under /takeout/sidecars.` : ""}${failed(r.errors)}`
    })
    return true
  },
}
register("import", app)

