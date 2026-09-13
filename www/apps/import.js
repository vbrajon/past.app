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
let importState = null // shell: { total, done, failed } while a native import runs
let importSig = ""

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
async function startNative(plan, items) {
  dispatch({ type: "busy", text: "Keeping sidecars…" })
  try {
    const { nativePlan, putBundles } = await import("./import-zip.js")
    await putBundles(drive, plan) // before the shell may delete the zip
    dispatch({ type: "busy", text: "Starting import…" })
    const { uploads, links } = await nativePlan(drive, plan, items)
    localStorage.driveImportLinks = JSON.stringify([...JSON.parse(localStorage.driveImportLinks || "[]"), ...links])
    await drive.nativeCall(uploads.length ? "importStart" : "importCancel", { items: uploads })
    await refreshDrive()
    await importTick()
    if (uploads.length) alert(`Importing ${uploads.length} files. It goes on in the background; you will be notified when it is done.`)
  } catch (e) { alert(e.message) }
  finally { dispatch({ type: "busy", text: "" }) }
}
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
    alert(`Imported ${st.done - st.failed} files.${failed(st.errors)}`)
  }
  const now = st && !st.finished ? st : null
  const sig = now ? JSON.stringify(now) : ""
  if (sig !== importSig) { importSig = sig; importState = now; render() }
}

const pickZip = Object.assign(document.createElement("input"), { type: "file", multiple: true, accept: ".zip,application/zip", hidden: true })
const dropzone = Object.assign(document.createElement("div"), { className: "dropzone", textContent: "Drop Takeout zips" })
document.body.append(pickZip, dropzone)
pickZip.addEventListener("change", () => {
  const files = [...pickZip.files]
  pickZip.value = ""
  previewTakeout(files)
})
// Dropzone: the whole window while unlocked. dragleave with no relatedTarget = left the window.
const dropOk = (e) => e.dataTransfer?.types.includes("Files") && state.session === "unlocked" && !drive.link
addEventListener("dragover", (e) => { if (!dropOk(e)) return; e.preventDefault(); document.body.classList.add("dropping") })
addEventListener("dragleave", (e) => { if (!e.relatedTarget) document.body.classList.remove("dropping") })
addEventListener("drop", (e) => {
  document.body.classList.remove("dropping")
  if (!dropOk(e)) return
  e.preventDefault()
  previewTakeout([...e.dataTransfer.files])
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

// What the palette says about a running shell import.
const importLine = (st) => `${st.done}/${st.total} files${st.failed ? ` · ${st.failed} failed` : ""}`
// The Takeout page: Upload a zip, or pick the export from Google Drive.
function paintTakeout(main) {
  main.innerHTML = `<div class="takeout">
    <div class="row"><button class="alt" data-act="takeout-pick">Upload a zip</button><span class="meta">or drop it anywhere on this window</span></div>
    ${gdrive.configured && !drive.hasFiles() ? `<div class="row"><button class="alt" data-act="takeout-gdrive">Import from Google Drive</button><span class="meta">Takeout can save the export to your Drive: pick the zips there, they are read and sealed here, about an hour per 100 GB.</span></div>
    <div id="tk-google"></div>` : ""}
  </div>`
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
const app = {
  title: "Takeout",
  paint: paintTakeout,
  commands: () => (drive.link || state.app === "import" ? [] : [{ name: importState ? `Importing · ${importLine(importState)}` : "Import Takeout", act: "import-takeout" }]),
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
    if (act === "takeout-pick") { if (drive.hasFiles()) pickNative(); else pickZip.click(); return true }
    if (act === "takeout-gdrive") { gdrive.pickZips(googleWait).then((zips) => { if (zips.length) previewTakeout(zips) }).catch((e) => alert(e.message)); return true }
    if (act === "takeout-google") { gdrive.resume().catch((e) => alert(e.message)).then(paintGoogle); return true }
    if (act === "import-cancel") {
      takeout = null
      dispatch({ type: "sheet", sheet: null })
      if (drive.hasFiles()) drive.nativeCall("importCancel").catch(() => {})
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

