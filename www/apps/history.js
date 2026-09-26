// History: the journal is the log; a snapshot + the journal is any past state. The Activity page behind Settings,
// time travel (the drive painted as it was, read-only, with per-file Restore) and a whole-drive Revert. An app of the
// page: registers into app.js's registry; the core paints `state.past` as a read-only view and knows no more.
import { drive } from "../drive.js"
import { adopt, applyRec, dispatch, esc, owned, painted, pastLabel, register, render, shareName, state, trash } from "../app.js"

const ACTIVITY_DAYS = 7
const ACTIVITY_MAX = 200 // the newest records of the window: an import is thousands, a page is a screen or two

// One line per record. rm names come from the trash (still there within retention).
function describe(rec) {
  const name = (p) => (p || "").split("/").pop()
  if (rec.op === "put") return `Added ${name(rec.path)}`
  if (rec.op === "rm") {
    const ids = rec.ids || [rec.id]
    const first = name(trash[ids[0]]?.path ?? owned[ids[0]]?.path) || "a file"
    return ids.length === 1 ? `Deleted ${first}` : `Deleted ${first} and ${ids.length - 1} more`
  }
  if (rec.op === "mv") return `Moved ${name(rec.from)} → ${rec.to}`
  if (rec.op === "share") return `Shared ${shareName(rec)}`
  if (rec.op === "unshare") return "Deleted a link"
  if (rec.op === "follow") return `Followed ${rec.name}`
  if (rec.op === "unfollow") return "Unfollowed a link"
  const named = rec.op === "meta" && Object.values(rec.d || {}).find((r) => r.name)
  if (named) return `Named a device ${named.name}`
  return ""
}

let activityBusy = false
async function fillActivity() {
  if (activityBusy) return
  activityBusy = true
  try {
    const recs = await drive.journalSince(String(Date.now() - ACTIVITY_DAYS * 864e5), ACTIVITY_MAX)
    activity = []
    for (const [k, rec] of recs.reverse()) {
      const text = describe(rec)
      if (!text) continue // meta patches (placeholders, keys) are plumbing, not events
      const at = Number(k.split("-")[0])
      activity.push({ at, text, when: pastLabel(at) })
    }
  } catch (e) { activity = [{ at: 0, text: e.message, when: "" }] }
  finally { activityBusy = false }
  if (state.path === "/activity") { painted.app = ""; render() } // the page, if it is up
}

// Time travel: paint the drive as it was at `at`, read-only, with per-file Restore and a
// whole-drive Revert. Owned state keeps syncing underneath; leaving repaints now.
async function viewAt(at) {
  dispatch({ type: "busy", text: "Reading history…" })
  try {
    const st = await drive.stateAt(at)
    // What the core paints and offers while the past is up: the read-only view, the root's name, the palette's acts, a file's.
    state.past = {
      at, entries: st.entries, label: pastLabel(at),
      view: Object.fromEntries(Object.entries(st.entries).map(([id, e]) => [id, { ...e, past: true }])),
      commands: [{ name: "Back to now", act: "back-now" }, { name: `Revert everything to ${pastLabel(at)}`, act: "revert" }],
      acts: (id) => `<button class="alt" data-act="restore-past" data-id="${esc(id)}">Restore</button>`,
    }
    adopt(owned)
    dispatch({ type: "go", app: "files", path: "/" })
  } catch (e) { alert(e.message) }
  finally { dispatch({ type: "busy", text: "" }) }
}

function leavePast() {
  state.past = null
  adopt(owned)
  dispatch({ type: "go", app: "files", path: "/" })
}

// A past file comes back as a put with its old fields — the object is still there within retention.
async function doRestorePast(id) {
  const e = state.past.entries[id]
  const rec = { op: "put", id, ...e }
  await drive.journal(rec)
  const entries = { ...owned }
  applyRec(entries, rec)
  state.past = null
  adopt(entries)
  dispatch({ type: "go", app: "files", path: e.path.slice(0, e.path.lastIndexOf("/")) || "/" })
  dispatch({ type: "sel", id })
}

async function doRevert(past) {
  dispatch({ type: "sheet", sheet: null })
  dispatch({ type: "busy", text: "Reverting…" })
  try {
    const entries = { ...owned }
    for (const rec of drive.revertRecords(owned, past.entries)) {
      await drive.journal(rec)
      applyRec(entries, rec)
    }
    state.past = null
    adopt(entries)
    dispatch({ type: "go", app: "files", path: "/" })
  } catch (e) { alert(e.message) }
  finally { dispatch({ type: "busy", text: "" }) }
}

let activity = null // the last ACTIVITY_DAYS' events, read on entry to the page
const activityPage = {
  title: "Activity",
  meta: () => `Last ${ACTIVITY_DAYS} days · the drive at any moment`,
  open() { fillActivity() }, // the log as of now; what is in hand paints first
  html() {
    const rows = (activity ?? []).map((e) => `<div class="row"><div class="body"><div class="name">${esc(e.text)}</div><div class="meta">${esc(e.when)}</div></div>
      <button class="alt" data-act="view-at" data-at="${e.at - 1}">Before</button></div>`)
    return `<div class="section"><h2>Last ${ACTIVITY_DAYS} days${activity?.length >= ACTIVITY_MAX ? " · the newest" : ""}</h2>${activity ? rows.join("") || `<div class="row"><div class="meta">Nothing yet.</div></div>` : `<div class="row"><div class="meta">Loading…</div></div>`}</div>
      <div class="section"><h2>As it was</h2><div class="row"><input id="ac-at" type="datetime-local" /><button class="alt" data-act="view-at-input">View at</button></div></div>`
  },
  fill() { if (!activity) fillActivity() }, // a direct landing (reload): nothing in hand yet
}

register("history", {
  pages: () => ({ activity: activityPage }),
  sheet(s) {
    if (s.kind !== "revert") return ""
    const recs = drive.revertRecords(owned, s.entries)
    const puts = recs.filter((r) => r.op === "put").length
    const rms = recs[0]?.op === "rm" ? recs[0].ids.length : 0
    return `<h2>Revert to ${esc(pastLabel(s.at))}</h2>
      <div class="meta">${puts} file${puts === 1 ? "" : "s"} restored or moved back, ${rms} moved to Trash. Everything stays in Activity; nothing is destroyed.</div>
      <div class="row"><button class="go" data-act="revert-go">Revert</button><button class="alt" data-act="sheet-off">Cancel</button></div>`
  },
  act(act, el) {
    if (act === "view-at") { viewAt(Number(el.dataset.at)); return true }
    if (act === "view-at-input") { const v = document.getElementById("ac-at").value; if (v) viewAt(new Date(v).getTime()); return true }
    if (act === "back-now") { leavePast(); return true }
    if (act === "revert") { dispatch({ type: "sheet", sheet: { kind: "revert", at: state.past.at, entries: state.past.entries } }); return true }
    if (act === "revert-go") { doRevert(state.sheet); return true }
    if (act === "restore-past") { doRestorePast(el.dataset.id).catch((e) => alert(e.message)); return true }
    return false
  },
})
