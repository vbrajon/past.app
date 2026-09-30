// History: the journal is the log; a snapshot + the journal is any past state. The Activity page behind Settings —
// the journal's days from its keys alone, a day opening into bursts once its records are read — time travel (the
// drive painted as it was, read-only, with per-file Restore) and a whole-drive Revert. An app of the page: registers
// into app.js's registry; the core paints `state.past` as a read-only view and knows no more.
import { drive } from "../drive.js"
import { adopt, applyRec, byDay, deviceName, dispatch, esc, owned, painted, pastLabel, register, render, shareName, state, timeSpan, trash } from "../app.js"

const BURST_MS = 10 * 60_000 // records this close together, from one device, are one line
const ms = (k) => Number(k.split("-")[0]) // a journal key starts with its wall-clock ms

// What a record did: the verb, the first name it touched, how many (a delete names many), and a tail only a lone
// line keeps (a move's destination). rm names come from the trash (still there within retention); a purge carries
// its own, the trash has forgotten them. Meta patches (placeholders, keys) are plumbing, not events: null.
const forgotten = new Map() // id → path, from the purge records read so far: the trash forgot them, their Delete lines still name them
const name = (p) => (p || "").split("/").pop()
function describe(rec) {
  if (rec.op === "put") return { verb: "Added", name: name(rec.path) }
  if (rec.op === "rm") { const ids = rec.ids || [rec.id]; return { verb: "Deleted", id: ids[0], n: ids.length } } // named at paint: a purge read after this may still name it
  if (rec.op === "purge") return { verb: "Deleted permanently", name: name(rec.paths?.[0]) || "a file", n: rec.ids.length }
  if (rec.op === "mv") return { verb: "Moved", name: name(rec.from), tail: `→ ${rec.to}` }
  if (rec.op === "share") return { verb: "Shared", name: shareName(rec) }
  if (rec.op === "unshare") return { verb: "Deleted", name: "a link" }
  if (rec.op === "follow") return { verb: "Followed", name: rec.name }
  if (rec.op === "unfollow") return { verb: "Unfollowed", name: "a link" }
  const rows = rec.op === "meta" ? Object.values(rec.d || {}) : []
  if (rows.includes(null)) return { verb: "Forgot", name: "a device" }
  const named = rows.find((r) => r.name)
  return named ? { verb: "Named a device", name: named.name } : null
}
// A day's records, oldest first, folded into lines newest first: a burst is records with no BURST_MS gap between two,
// from one device where they say (`by`, on a put; a re-import's rm + put pairs fold together). An import of a
// thousand photos is one line; a rename is its own.
function bursts(recs) {
  for (const [, rec] of recs) if (rec.op === "purge") rec.ids.forEach((id, i) => rec.paths?.[i] && forgotten.set(id, rec.paths[i]))
  const out = []
  for (const [k, rec] of recs) {
    const d = describe(rec)
    if (!d) continue
    const at = ms(k), by = rec.by ?? "", last = out[out.length - 1]
    if (last && at - last.end < BURST_MS && (!by || !last.by || by === last.by)) { last.end = at; last.by ||= by; last.items.push(d); continue }
    out.push({ at, end: at, by, items: [d] })
  }
  return out.reverse()
}
const count = (items) => items.reduce((n, d) => n + (d.n ?? 1), 0)
// Per verb, most first: a day's meta, a mixed burst's line.
const verbs = (items) => { const c = new Map(); for (const d of items) c.set(d.verb, (c.get(d.verb) ?? 0) + (d.n ?? 1)); return [...c].sort((a, b) => b[1] - a[1]).map(([v, n]) => `${v} ${n.toLocaleString()}`).join(" · ") || "Plumbing only" }
// One verb keeps the first name — "Added IMG_0001.HEIC and 1,239 more". A mix of a few records is spelled out —
// "Deleted b.jpg · Deleted permanently b.jpg" — a longer one counts.
const one = (d, n = d.n ?? 1) => `${d.verb} ${d.name ?? (name(trash[d.id]?.path ?? owned[d.id]?.path ?? forgotten.get(d.id)) || "a file")}${n > 1 ? ` and ${(n - 1).toLocaleString()} more` : d.tail ? ` ${d.tail}` : ""}`
const line = (b) => b.items.every((x) => x.verb === b.items[0].verb) ? one(b.items[0], count(b.items)) : b.items.length <= 3 ? b.items.map((d) => one(d)).join(" · ") : verbs(b.items)

let days = null // the journal's last JOURNAL_DAYS by day, newest first: { day, label, span, items: keys, lines?: bursts }; read on entry to the screen
let snaps = [] // the older days, one per snapshot (x/<day>, kept RETENTION): the UTC day it is named by — history is by the day there
let error = ""
const open = new Set() // the days unfolded, by their start; kept across visits
let activityBusy = false
// The keys alone: one listing, no record read. A day's records come when it opens (readDay); a day left open reads again.
async function fillActivity() {
  if (activityBusy) return
  activityBusy = true
  try {
    const since = Date.now() - drive.JOURNAL_DAYS * 864e5
    const [journal, snapshots] = await Promise.all([drive.ls("/j", `/j/${since}`), drive.ls("/x")]) // keys start with their ms: the listing starts at the window
    days = byDay(journal.map((o) => o.path.slice(3)).sort(), ms)
    snaps = snapshots.map((o) => o.path.slice(3)).filter((d) => Date.parse(d) + 864e5 < since).sort().reverse()
    error = ""
    for (const d of days) if (open.has(d.day)) readDay(d)
  } catch (e) { days = []; snaps = []; error = e.message }
  finally { activityBusy = false }
  if (state.path === "/history") { painted.app = ""; render() } // the screen, if it is up
}
async function readDay(d) {
  try { d.lines = bursts(await drive.journalRead(d.items)) } catch (e) { open.delete(d.day); alert(e.message) }
  if (state.path === "/history") { painted.app = ""; render() }
}
function toggleDay(day) {
  const d = days?.find((x) => x.day === day)
  if (!d) return
  if (!open.delete(day)) { open.add(day); if (!d.lines) readDay(d) }
  painted.app = ""; render()
}

// Time travel: paint the drive as it was at `at`, read-only, with per-file Restore and a whole-drive Revert. Bytes
// live only under an `o` some entry, live or trashed, names now (purge and maintain delete the rest): a past file
// whose object nothing names is gone for good, however old the purge — it shows, and comes back for no one. Owned
// state keeps syncing underneath; leaving repaints now.
const named = () => new Set([...Object.values(owned), ...Object.values(trash)].map((e) => e.o))
async function viewAt(at) {
  dispatch({ type: "busy", text: "Reading history…" })
  try {
    const st = await drive.stateAt(at)
    // What the core paints and offers while the past is up: the read-only view, the root's name, the palette's acts, a file's.
    state.past = {
      at, entries: st.entries, label: pastLabel(at),
      view: Object.fromEntries(Object.entries(st.entries).map(([id, e]) => [id, { ...e, past: true }])),
      commands: [{ name: "Back to now", act: "back-now" }, { name: `Revert everything to ${pastLabel(at)}`, act: "revert" }],
      acts: (id) => (named().has(st.entries[id].o) ? `<button class="alt" data-act="restore-past" data-id="${esc(id)}">Restore</button>` : `<button class="alt" disabled>Gone</button>`), // "Gone": the header has room for a word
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

// What a revert can bring back: the past's entries whose bytes are still there.
const restorable = (past) => { const live = named(); return Object.fromEntries(Object.entries(past.entries).filter(([, e]) => live.has(e.o))) }
// A past file comes back as a put with its old fields — the object is still there within retention.
async function doRestorePast(id) {
  const e = state.past.entries[id]
  if (!named().has(e.o)) throw new Error(`${e.path.split("/").pop()} was deleted permanently since; its bytes are gone`)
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

const note = (text) => `<div class="row"><div class="meta">${esc(text)}</div></div>`
// A row per day — what it holds (the count from the keys; the verbs once read), its span, Before the day, Open —
// and under an open day a row per burst, Before it. Then the older days, one row each: the drive as its snapshot left it.
const dayHTML = (d) => {
  const on = open.has(d.day)
  const row = `<div class="row pick"><div class="body"><div class="name">${esc(d.label)}</div><div class="meta">${esc(`${d.lines ? verbs(d.lines.flatMap((b) => b.items)) : `${d.items.length.toLocaleString()} change${d.items.length === 1 ? "" : "s"}`} · ${d.span}`)}</div></div>
    <div class="choices"><button class="alt" data-act="view-at" data-at="${d.day - 1}">Before</button><button class="alt" data-act="day" data-day="${d.day}">${on ? "Close" : "Open"}</button></div></div>`
  if (!on) return row
  if (!d.lines) return row + note("Reading…")
  return row + (d.lines.map((b) => `<div class="row sub"><div class="body"><div class="name">${esc(line(b))}</div><div class="meta">${esc([timeSpan(b.at, b.end), b.by && deviceName(b.by)].filter(Boolean).join(" · "))}</div></div>
    <button class="alt" data-act="view-at" data-at="${b.at - 1}">Before</button></div>`).join("") || note("Plumbing only: placeholders, keys."))
}
const snapHTML = (d) => `<div class="row"><div class="body"><div class="name">${esc(new Date(Date.parse(d) + 432e5).toLocaleDateString(undefined, { dateStyle: "medium" }))}</div><div class="meta">The day's snapshot</div></div><button class="alt" data-act="view-at" data-at="${Date.parse(d) + 864e5 - 1}">View</button></div>`
const activityPanel = {
  title: "Activity",
  wrap: true, // a day's meta beside two buttons: the verbs may take two lines
  meta: () => `Last ${drive.RETENTION / 864e5} days`,
  open() { fillActivity() }, // the log as of now; what is in hand paints first
  html() { return !days ? note("Loading…") : error ? note(error) : days.map(dayHTML).join("") + snaps.map(snapHTML).join("") || note("Nothing yet.") },
  fill() { if (!days) fillActivity() }, // a direct landing (reload): nothing in hand yet
}

register("history", {
  panels: () => ({ activity: activityPanel }),
  reset() { open.clear(); fillActivity() }, // Empty trash took the history with it (app.js doEmptyTrash): the list as it is now
  sheet(s) {
    if (s.kind !== "revert") return ""
    const recs = drive.revertRecords(owned, s.entries)
    const puts = recs.filter((r) => r.op === "put").length
    const rms = recs[0]?.op === "rm" ? recs[0].ids.length : 0
    return `<h2>Revert to ${esc(pastLabel(s.at))}</h2>
      <div class="meta">${puts} file${puts === 1 ? "" : "s"} restored or moved back, ${rms} moved to Trash${s.gone ? `; ${s.gone} deleted permanently since stay${s.gone === 1 ? "s" : ""} gone` : ""}. Everything stays in Activity; nothing is destroyed.</div>
      <div class="row"><button class="go" data-act="revert-go">Revert</button><button class="alt" data-act="sheet-off">Cancel</button></div>`
  },
  act(act, el) {
    if (act === "view-at") { viewAt(Number(el.dataset.at)); return true }
    if (act === "day") { toggleDay(Number(el.dataset.day)); return true }
    if (act === "back-now") { leavePast(); return true }
    if (act === "revert") { const entries = restorable(state.past); dispatch({ type: "sheet", sheet: { kind: "revert", at: state.past.at, entries, gone: Object.keys(state.past.entries).length - Object.keys(entries).length } }); return true }
    if (act === "revert-go") { doRevert(state.sheet); return true }
    if (act === "restore-past") { doRestorePast(el.dataset.id).catch((e) => alert(e.message)); return true }
    return false
  },
})
