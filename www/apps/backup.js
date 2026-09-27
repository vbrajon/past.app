// Backup: the phone's camera roll onto the drive (/photos/<year>/<name>, the iOS shell's Backup.swift mirrors it),
// free-up of what is verified there, and the shells' unattended background work. An app of the page: registers
// into app.js's registry; its rows land in Settings › Drive and › Advanced, its line under the members' gauge.
import { drive } from "../drive.js"
import { STREAM_MIN, adopt, byPath, cancelled, dispatch, exclusive, mediaBusy, owned, painted, publish, register, render, saveObject, saveStream, showcase, state, tombstones } from "../app.js"

function photoPath(a) {
  return `/photos/${new Date(a.mtime || Date.now()).getFullYear()}/${a.name}`
}
const backup = { total: 0, left: 0, at: 0 } // the camera roll against the drive, as of the last pass: what the footer says
// `auto` (unattended, see autoMedia): no dialogs — the busy pill is the only trace.
const doBackup = (auto = false) => exclusive(async () => {
  await drive.nativeCall("bgStart", { title: "Backup in progress" }).catch(() => {})
  try {
    const list = (await drive.photosCall("photosList")) || []
    const have = new Set(Object.values(state.entries).map((e) => e.path))
    const todo = list.filter((a) => { const p = photoPath(a); return !have.has(p) && !(tombstones[p] > (a.mtime || 0)) })
    Object.assign(backup, { total: list.length, left: todo.length, at: Date.now() })
    // Weak-RTT networks: latency dominates, so keep 4 items in flight (journal
    // writers never collide by design) and repaint in batches, not per photo.
    const CONC = 4
    let started = 0, done = 0
    const failed = []
    const batch = {}
    const backupOne = async (a) => {
      const mtime = a.mtime || Date.now()
      const path = photoPath(a)
      let rec
      const exp = drive.hasFiles() && (await drive.photosCall("photosExport", { id: a.id }).catch(() => null))
      if (exp) {
        try {
          if (exp.size > STREAM_MIN) {
            rec = await saveStream(exp.path, exp.size, path, mtime)
          } else {
            const r = await drive.nativeCall("filesRead", { id: exp.path })
            rec = await saveObject(drive.b64dec(typeof r === "string" ? r : r.body), path, mtime)
          }
        } finally { await drive.nativeCall("tempRm", { id: exp.id }).catch(() => {}) }
      } else {
        const r = await drive.photosCall("photosRead", { id: a.id })
        rec = await saveObject(drive.b64dec(typeof r === "string" ? r : r.body), path, mtime)
      }
      drive.apply({ entries: batch }, rec)
    }
    await Promise.all(Array.from({ length: Math.min(CONC, todo.length) }, async () => {
      while (started < todo.length) {
        const a = todo[started++]
        try { await backupOne(a); backup.left-- } catch (e) { // a failure stays owed: the gauge keeps counting it
          if (cancelled(e)) throw e
          failed.push(`${a.name}: ${e.message}`) // flaky network: keep going, report at the end
        }
        done++
        dispatch({ type: "busy", text: `Backing up ${done}/${todo.length}` })
        if (done % 8 === 0) adopt({ ...owned, ...batch })
      }
    }))
    adopt({ ...owned, ...batch })
    dispatch({ type: "busy", text: "" })
    if (auto) return
    if (failed.length) alert(`Backed up ${todo.length - failed.length}/${todo.length}.\nFailed:\n${failed.slice(0, 5).join("\n")}${failed.length > 5 ? `\n…and ${failed.length - 5} more` : ""}`)
    else alert(todo.length ? `Backed up ${todo.length} items.` : "Everything is backed up.")
  } catch (e) {
    dispatch({ type: "busy", text: "" })
    if (!auto && !cancelled(e)) alert(e.message)
  } finally {
    await drive.nativeCall("bgEnd").catch(() => {})
  }
})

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

// Phones, unattended while the app is open and visible: back up new media every AUTO_MS
// (silent), free media older than LOCAL_RETENTION every FREEUP of this device's choice — weekly, monthly
// (the default) or never: iOS and Android confirm every deletion batch with a system dialog, so a batch a
// month is the cheapest honest cadence. A WebView never runs in the background; the shells' refresh tasks call syncTick.
const LOCAL_RETENTION = 30 * 864e5
const AUTO_MS = 6 * 3600e3
const FREEUP = { off: 0, week: 7 * 864e5, month: 30 * 864e5 }
const freeupEvery = () => (Object.hasOwn(FREEUP, localStorage.driveFreeup ?? "") ? localStorage.driveFreeup : "month")
let autoAt = 0
async function autoMedia() {
  if (showcase || !drive.hasPhotos() || !drive.mk || mediaBusy || document.hidden || Date.now() - autoAt < AUTO_MS) return
  autoAt = Date.now()
  await doBackup(true)
  const every = FREEUP[freeupEvery()]
  if (!every || Date.now() - (Date.parse(localStorage.driveFreedAt ?? "") || 0) < every) return
  await doFreeup(true)
  try { localStorage.driveFreedAt = new Date().toISOString() } catch {}
}

let bgOn = true // shells: unattended backup/index/replica allowed (the key in the enclave keychain)
const N = (n) => n.toLocaleString()
register("backup", {
  opened() { if (drive.hasFiles()) drive.nativeCall("backgroundGet").then((r) => { bgOn = !!r.on }, () => {}) },
  tick() { autoMedia().catch(() => {}) }, // never awaited: a pass runs for minutes, the tick must not hold the sync
  status: () => (backup.left ? { text: `${N(backup.left)} photos to back up`, act: "backup" } : null),
  // Settings: the rows of Drive and Advanced this device has a part in (a phone with a camera roll, a shell).
  settings: () => [
    ...(drive.hasPhotos() ? [{ title: "Drive", rows: [
      { name: "Backup", meta: `Camera roll${backup.at ? ` · ${backup.left ? `${N(backup.left)} left` : "up to date"}` : ""}`, act: "backup", label: "Back up" },
      { name: "Free up", meta: backup.at ? `${N(backup.total - backup.left)} photos on the drive` : "Backed-up photos leave the phone", act: "freeup", label: "Free up" },
    ] }] : []),
    { title: "Advanced", rows: [
      ...(drive.hasFiles() ? [{ name: "Background backup", meta: bgOn ? "On · charger, app closed" : "Off · app open only", act: "background", label: bgOn ? "Turn off" : "Turn on" }] : []),
      ...(drive.hasPhotos() ? [{
        name: "Free up frequency", meta: freeupEvery() === "off" ? "Off · the Free up button only" : "Photos older than 30 days leave the phone",
        choices: [["off", "Off"], ["week", "Weekly"], ["month", "Monthly"]].map(([k, label]) => ({ label, act: `freeup-${k}`, on: freeupEvery() === k })),
      }] : []),
    ] },
  ],
  act(act) {
    if (act === "backup") { doBackup(); return true }
    if (act === "freeup") { doFreeup(); return true }
    if (act.startsWith("freeup-")) { try { localStorage.driveFreeup = act.slice(7) } catch {} painted.app = ""; render(); return true }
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
