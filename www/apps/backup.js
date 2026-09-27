// Backup: what lives on this device onto the drive — the camera roll (/photos/<year>/<name>, the iOS shell's
// Backup.swift and Android's BackupJob mirror it with the app closed) and a shell's picked folders
// (/<folder>/<relpath>) — in one pass, one rule, one count; free-up of what is verified there; the shells'
// unattended background work. An app of the page: registers into app.js's registry; its rows land in
// Settings › Drive and › Advanced, its count on the members' gauge.
import { drive } from "../drive.js"
import { STREAM_MIN, adopt, applyRec, byPath, cancelled, dispatch, exclusive, mediaBusy, owned, painted, publish, register, render, saveObject, saveStream, showcase, state, tombstones } from "../app.js"

const photoPath = (a) => `/photos/${new Date(a.mtime || Date.now()).getFullYear()}/${a.name}`
const body = (r) => drive.b64dec(typeof r === "string" ? r : r.body)
// The sources: every local file as { path, mtime, size, save() → rec }. A photo's size is unknown to the bridge (0)
// and its mtime is its creation date, so the rule below only ever sends it once; a folder file comes again when newer.
async function photoItems() {
  return ((await drive.photosCall("photosList")) || []).map((a) => ({
    path: photoPath(a), mtime: a.mtime || 0, size: 0, photo: true,
    async save(path, mtime) {
      const exp = drive.hasFiles() && (await drive.photosCall("photosExport", { id: a.id }).catch(() => null))
      if (!exp) return saveObject(body(await drive.photosCall("photosRead", { id: a.id })), path, mtime)
      try { return exp.size > STREAM_MIN ? await saveStream(exp.path, exp.size, path, mtime) : await saveObject(body(await drive.nativeCall("filesRead", { id: exp.path })), path, mtime) }
      finally { await drive.nativeCall("tempRm", { id: exp.id }).catch(() => {}) }
    },
  }))
}
let trees = [] // the shell's picked folders as of the last pass: what Settings lists
async function folderItems(t) {
  return ((await drive.nativeCall("filesList", { treeId: t.treeId })) || []).filter((f) => !f.dir).map((f) => ({
    path: `/${t.name}/${f.relpath}`, mtime: f.mtime || 0, size: f.size,
    save: async (path, mtime) => (f.size > STREAM_MIN ? saveStream(f.id, f.size, path, mtime) : saveObject(body(await drive.nativeCall("filesRead", { id: f.id })), path, mtime)),
  }))
}

// What the device still owes the drive, as of the last look: the gauge's count and Settings' metas. `errors`: the
// sources that could not be listed (Photos access denied, a folder gone) — never "up to date" while one is down.
const backup = { left: 0, photos: 0, at: 0, errors: [] }
// The one rule: a path the drive lacks, unless deleted there after this local version; or a path it has, when the
// local file is newer and another size. Each source is listed on its own: one down leaves the others to run.
async function plan() {
  const have = byPath(owned)
  const items = [], errors = []
  const list = async (name, fn) => { try { items.push(...(await fn())) } catch (e) { errors.push(`${name}: ${e.message}`) } }
  if (drive.hasPhotos()) await list("Camera roll", photoItems)
  if (drive.hasFiles()) {
    trees = (await drive.nativeCall("filesTrees").catch(() => null)) || []
    for (const t of trees) await list(t.name, () => folderItems(t))
  }
  const todo = []
  for (const it of items) {
    const cur = have.get(it.path)
    if (!cur && tombstones[it.path] > it.mtime) continue
    if (cur && (cur.size === it.size || cur.mtime >= it.mtime)) continue
    todo.push({ ...it, cur })
  }
  Object.assign(backup, { left: todo.length, photos: items.filter((it) => it.photo).length - todo.filter((it) => it.photo).length, at: Date.now(), errors })
  if (state.app === "files" && state.path === "/") { painted.app = ""; render() } // the gauge's count, even when nothing uploads
  return todo
}

// A pass: four in flight (weak-RTT networks: latency dominates), a repaint every eight, a failure kept owed and
// reported at the end. `auto` (unattended): no dialogs — the busy pill is the only trace.
const doBackup = (auto = false) => exclusive(async () => {
  await drive.nativeCall("bgStart", { title: "Backup in progress" }).catch(() => {})
  try {
    const todo = await plan()
    const CONC = 4
    let started = 0, done = 0
    const failed = [...backup.errors] // a source that could not be listed, then every save that failed
    let landed = []
    const flush = () => { const entries = { ...owned }; for (const rec of landed) applyRec(entries, rec); landed = []; adopt(entries) } // a put over a path supersedes what was there
    await Promise.all(Array.from({ length: Math.min(CONC, todo.length) }, async () => {
      while (started < todo.length) {
        const it = todo[started++]
        try {
          const rec = await it.save(it.path, it.mtime || Date.now())
          if (it.cur) await drive.journal({ op: "rm", id: it.cur.id })
          landed.push(rec)
          backup.left--
        } catch (e) {
          if (cancelled(e)) throw e
          failed.push(`${it.path.split("/").pop()}: ${e.message}`) // flaky network: keep going, report at the end
        }
        dispatch({ type: "busy", text: `Backing up ${++done}/${todo.length}` })
        if (done % 8 === 0) flush()
      }
    }))
    flush()
    dispatch({ type: "busy", text: "" })
    if (auto) return
    if (failed.length) alert(`Backed up ${todo.length - failed.length + backup.errors.length}/${todo.length}.\nFailed:\n${failed.slice(0, 5).join("\n")}${failed.length > 5 ? `\n…and ${failed.length - 5} more` : ""}`)
    else alert(todo.length ? `Backed up ${todo.length} items.` : "Everything is backed up.")
  } catch (e) {
    dispatch({ type: "busy", text: "" })
    if (!auto && !cancelled(e)) alert(e.message)
  } finally {
    await drive.nativeCall("bgEnd").catch(() => {})
  }
})
async function doAddFolder() {
  try {
    await drive.nativeCall("filesPickTree")
    await doBackup()
  } catch (e) {
    if (!cancelled(e) && !/cancelled/i.test(String(e?.message))) alert(e.message)
  }
}

// Delete local media ONLY after the drive object is re-checked present (GET).
// `auto` keeps the last LOCAL_RETENTION days on the phone and stays silent.
const doFreeup = (auto = false) => exclusive(async () => {
  try {
    const list = (await drive.photosCall("photosList")) || []
    const have = byPath(owned)
    const safe = []
    let n = 0
    const keepAfter = Date.now() - LOCAL_RETENTION
    for (const a of list) {
      const cur = have.get(photoPath(a))
      if (!cur || (auto && (a.mtime || 0) > keepAfter)) continue
      dispatch({ type: "busy", text: `Verifying ${++n}/${list.length}` })
      if (await drive.exists(`/o/${cur.o}`).catch(() => false)) safe.push(a.id)
    }
    dispatch({ type: "busy", text: "" })
    if (!safe.length) { if (!auto) alert("Nothing to free: no local item is verified on the drive."); return }
    const r = await drive.photosCall("photosDelete", { ids: safe })
    if (!auto) alert(`Freed ${r?.deleted ?? safe.length} items.`)
  } catch (e) {
    dispatch({ type: "busy", text: "" })
    if (!auto && !cancelled(e)) alert(e.message)
  }
})

// Unattended while the app is open and visible: a pass every EVERY of this device's choice (hourly by default;
// manual counts what is owed once and uploads nothing), free media older than LOCAL_RETENTION every FREEUP —
// weekly, monthly (the default) or never: iOS and Android confirm every deletion batch with a system dialog, so a
// batch a month is the cheapest honest cadence. A WebView never runs in the background; the shells' refresh tasks
// call syncTick, and their native jobs back up the camera roll with the app closed.
const LOCAL_RETENTION = 30 * 864e5
const EVERY = { "15m": 15 * 60e3, hour: 3600e3, "6h": 6 * 3600e3, off: 0 }
const FREEUP = { off: 0, week: 7 * 864e5, month: 30 * 864e5 }
const choice = (table, key, fallback) => (Object.hasOwn(table, localStorage[key] ?? "") ? localStorage[key] : fallback)
const backupEvery = () => choice(EVERY, "driveBackupEvery", "hour")
const freeupEvery = () => choice(FREEUP, "driveFreeup", "month")
let autoAt = 0
async function autoBackup() {
  if (showcase || !(drive.hasPhotos() || drive.hasFiles()) || !drive.mk || mediaBusy || document.hidden) return
  const every = EVERY[backupEvery()]
  if (every ? Date.now() - autoAt < every : backup.at) return
  autoAt = Date.now()
  if (!every) { await plan(); return }
  await doBackup(true)
  const free = FREEUP[freeupEvery()]
  if (!drive.hasPhotos() || !free || Date.now() - (Date.parse(localStorage.driveFreedAt ?? "") || 0) < free) return
  await doFreeup(true)
  try { localStorage.driveFreedAt = new Date().toISOString() } catch {}
}

let bgOn = true // shells: unattended backup/index/replica allowed (the key in the enclave keychain)
const N = (n) => n.toLocaleString()
const choose = (key, value) => { try { localStorage[key] = value } catch {} painted.app = ""; render() }
register("backup", {
  opened() { if (drive.hasFiles()) drive.nativeCall("backgroundGet").then((r) => { bgOn = !!r.on }, () => {}) },
  tick() { autoBackup().catch(() => {}) }, // never awaited: a pass runs for minutes, the tick must not hold the sync
  status: () => (backup.left ? { text: `${backup.left} to back up`, act: "backup" } : null),
  // Settings: the rows of Drive and Advanced this device has a part in (a phone with a camera roll, a shell).
  settings: () => (drive.hasPhotos() || drive.hasFiles() ? [
    { title: "Drive", rows: [
      { name: "Backup", meta: [[drive.hasPhotos() ? "Camera roll" : "", ...trees.map((t) => t.name)].filter(Boolean).join(", ") || "Nothing picked yet", backup.at ? (backup.left ? `${N(backup.left)} left` : backup.errors.length ? "" : "up to date") : "", ...backup.errors].filter(Boolean).join(" · "), act: "backup", label: "Back up" },
      ...(drive.hasPhotos() ? [{ name: "Free up", meta: backup.at ? `${N(backup.photos)} photos on the drive` : "Backed-up photos leave the phone", act: "freeup", label: "Free up" }] : []),
    ] },
    { title: "Advanced", rows: [
      {
        name: "Backup frequency", meta: backupEvery() === "off" ? "Manual · the Back up button only" : "While the app is open",
        choices: [["15m", "15 min"], ["hour", "Hourly"], ["6h", "6 hours"], ["off", "Manual"]].map(([k, label]) => ({ label, act: `every-${k}`, on: backupEvery() === k })),
      },
      ...(drive.hasFiles() ? [
        { name: "Backup folders", meta: trees.length ? trees.map((t) => t.name).join(", ") : "A folder backed up into the drive", act: "backup-folder", label: "Add" },
        { name: "Background backup", meta: bgOn ? "On · charger, app closed" : "Off · app open only", act: "background", label: bgOn ? "Turn off" : "Turn on" },
      ] : []),
      ...(drive.hasPhotos() ? [{
        name: "Free up frequency", meta: freeupEvery() === "off" ? "Off · the Free up button only" : "Photos older than 30 days leave the phone",
        choices: [["off", "Off"], ["week", "Weekly"], ["month", "Monthly"]].map(([k, label]) => ({ label, act: `freeup-${k}`, on: freeupEvery() === k })),
      }] : []),
    ] },
  ] : []),
  act(act) {
    if (act === "backup") { doBackup(); return true }
    if (act === "backup-folder") { doAddFolder(); return true }
    if (act === "freeup") { doFreeup(); return true }
    if (act.startsWith("every-")) { choose("driveBackupEvery", act.slice(6)); return true }
    if (act.startsWith("freeup-")) { choose("driveFreeup", act.slice(7)); return true }
    // Shells: on = the key sits in the enclave keychain for backup, index and the Files replica to run unattended;
    // off = Face ID is the only way to it, nothing runs without the app open. Republish so the toggle lands now.
    if (act === "background") {
      bgOn = !bgOn
      drive.nativeCall("backgroundSet", { on: bgOn }).then(publish).catch(() => {})
      painted.app = ""; render()
      return true
    }
    return false
  },
})
