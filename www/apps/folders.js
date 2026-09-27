// Folders: a shell's picked folders mirrored into the drive (/<folder>/<relpath>), new or newer local files up on
// every sync tick. An app of the page: registers into app.js's registry; its rows land in Settings › Drive and › Advanced.
import { drive } from "../drive.js"
import { STREAM_MIN, adopt, applyRec, byPath, cancelled, dispatch, owned, painted, register, render, saveObject, saveStream, state, syncTick, tombstones } from "../app.js"

// Up-sync every picked folder: new or newer local files become drive objects at /<folder>/<relpath>. The pass
// counts what it owes first, so the gauge says so while the uploads run; a failed save stays owed.
let trees = [] // the shell's picked folders as of the last pass: what Settings › Sync folders lists
let owed = 0 // folder files not on the drive yet, as of the last pass
let syncedAt = 0
async function syncFolders() {
  if (!drive.hasFiles()) return
  trees = (await drive.nativeCall("filesTrees").catch(() => null)) || []
  const have = byPath(owned)
  const todo = []
  for (const t of trees) {
    const files = (await drive.nativeCall("filesList", { treeId: t.treeId }).catch(() => null)) || []
    for (const f of files) {
      if (f.dir) continue
      const path = `/${t.name}/${f.relpath}`
      const cur = have.get(path)
      if (!cur && tombstones[path] > f.mtime) continue // deleted on the drive after this local version: stay deleted
      if (cur && (cur.size === f.size || cur.mtime >= f.mtime)) continue
      todo.push({ f, path, cur })
    }
  }
  owed = todo.length
  if (!todo.length && state.app === "files" && state.path === "/") { painted.app = ""; render() } // the gauge's count, with nothing else to repaint it
  for (const { f, path, cur } of todo) {
    const mtime = f.mtime || Date.now()
    let rec
    if (f.size > STREAM_MIN) {
      rec = await saveStream(f.id, f.size, path, mtime)
    } else {
      const r = await drive.nativeCall("filesRead", { id: f.id })
      rec = await saveObject(drive.b64dec(typeof r === "string" ? r : r.body), path, mtime)
    }
    if (cur) await drive.journal({ op: "rm", id: cur.id })
    const entries = { ...owned }
    applyRec(entries, rec) // a put over cur's path supersedes cur
    owed--
    adopt(entries)
  }
}
async function doAddFolder() {
  try {
    const t = await drive.nativeCall("filesPickTree")
    dispatch({ type: "busy", text: `Syncing ${t.name}…` })
    await syncTick(true)
  } catch (e) {
    if (!cancelled(e) && !/cancelled/i.test(String(e?.message))) alert(e.message)
  } finally {
    dispatch({ type: "busy", text: "" })
  }
}

register("folders", {
  // Every sync tick, once a minute — at once when asked (a folder just picked, Back up).
  async tick(force) {
    if (!force && Date.now() - syncedAt < 60_000) return
    syncedAt = Date.now()
    await syncFolders()
  },
  status: () => (owed ? { text: `${owed.toLocaleString()} folder files to sync`, act: "sync-now" } : null),
  settings: () => (drive.hasFiles() ? [
    ...(trees.length ? [{ title: "Drive", rows: [{ name: "Folders", meta: trees.map((t) => t.name).join(", "), act: "sync-now", label: "Sync" }] }] : []),
    { title: "Advanced", rows: [{ name: "Sync folders", meta: trees.length ? trees.map((t) => t.name).join(", ") : "A folder mirrored into the drive", act: "sync-folder", label: "Add" }] },
  ] : []),
  act(act) {
    if (act === "sync-folder") { doAddFolder(); return true }
    if (act === "sync-now") { syncTick(true); return true }
    return false
  },
})
