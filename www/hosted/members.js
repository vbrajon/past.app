// Hosted only: the worker adds this module to the app page, next to app.js. The payer sees
// the household — who is on the plan, which invitation links are out — invites, removes,
// opens Stripe's billing portal. A member sees who pays. A page behind Settings; served from
// the worker bundle, and the routes it calls (`members`, `invite`, `billing`) are the worker's too, never the core's.
import { applyRec, contributions, dispatch, driveLine, esc, owned, painted, register, render, shares, state, trash } from "./app.js"
import { BASE, drive, pretty } from "./drive.js"

const DAY = 86400e3

async function api(path, method = "GET") {
  const r = await fetch(`${BASE}/${path}`, { method, headers: { authorization: `Bearer ${drive.token}` } })
  const j = await r.json().catch(() => null)
  if (!r.ok) throw new Error(j?.error || r.statusText)
  return j
}

// The page paints what it has, then again when the worker has answered. While a drive is being walked, or files given
// to a member are on their way, it asks again every 2 s, so the figure lands on the page the user is looking at.
let household = null // { data } | { error }
let poll = 0
const onPage = () => state.app === "settings" && state.path === "/access"
const home = () => state.app === "files" && state.path === "/"
const drives = () => { const d = household?.data; return !d ? [] : d.members ?? [{ handle: BASE.slice(1), usage: d.usage }] }
// `fresh`: the user asked to measure — every drive of the household is walked now.
function load(fresh = false) {
  clearTimeout(poll)
  api(fresh ? "members?fresh=1" : "members").then((data) => { household = { data } }, (e) => { household = { error: e.message } }).then(() => {
    if (onPage() && drives().some((m) => m.usage?.measuring || (m.take && !m.take.taken && given(m)))) poll = setTimeout(load, 2000)
    if (onPage() || home()) { painted.app = ""; render() }
  })
}
const TB = 2 ** 40
const INCLUDED = TB
// The gauge: the household's stored bytes against the terabyte included — the track fades out on the right past
// where a full terabyte ends: more is a price, not a wall — one segment per drive, this one bright. A member sees
// their own drive alone (the worker tells them nothing else). The line under it is Settings' Drive row, word for
// word; what the apps still owe (the camera roll, the synced folders) follows, each a tap that starts the work.
const FULL = 0.7 // the terabyte ends where the fade starts: nothing of a drive's bytes dissolves
function gauge() {
  if (!household?.data) { if (!household) load(); return "" }
  const all = drives()
  const total = all.reduce((n, m) => n + (m.usage?.bytes ?? 0), 0)
  const me = BASE.slice(1)
  // This drive first, so the bar starts bright; the others follow at a lower opacity, 2 px apart.
  const segs = all.filter((m) => m.usage?.bytes).sort((a, b) => (b.handle === me) - (a.handle === me)).map((m) => `<i style="width:${(100 * FULL * m.usage.bytes / Math.max(total, INCLUDED)).toFixed(2)}%" class="${m.handle === me ? "me" : ""}" title="${esc(m.handle)} · ${pretty(m.usage.bytes)}"></i>`).join("")
  const line = `${driveLine(owned)}${all.length > 1 ? ` · ${all.length} drives` : ""}${total > INCLUDED ? ` · ${pretty(total - INCLUDED)} over, $4 a month per TB` : ""}`
  const owed = contributions("status").filter(Boolean).map((s) => ` · <button class="link" data-act="${esc(s.act)}">${esc(s.text)}</button>`).join("")
  return `<div class="gauge"><div class="track">${segs}</div><div class="meta">${line}${owed}</div></div>`
}

// This drive's box, listed: every key under it (`/ls`, a big object's manifest sized by the walk's `parts`) sorted
// into what the files name, what the Trash still names, thumbnails, the journal and index and search chunks, and
// leftovers: objects nothing names (a replaced version, a small upload cut short) and the parts of a big upload cut
// short (the app killed mid-video: each attempt takes a new id; `o/.p/<id>/` with no object at `o/<id>`). One rule
// for both: gone a week after, unattended (drive.maintain daily, the box walk for the parts), or an hour after on
// Clean up. A link names its source's object: one object, counted once, however many entries name it.
let listing = null // { at, rows } | { at, error }: the box as listed for the measure taken at `at`
let listingBusy = false
const DIRS = { t: "Thumbnails", j: "Journal", x: "Journal", s: "Search index", f: "Search index", ocr: "Search index" }
async function list(u) {
  listingBusy = true
  try {
    const named = new Set(Object.values(owned).map((e) => e.o)), kept = new Set(Object.values(trash).map((e) => e.o))
    const rows = { files: [0, 0], trash: [0, 0], leftovers: [0, 0], Thumbnails: [0, 0], Journal: [0, 0], "Search index": [0, 0] }
    const objects = new Set()
    for (const o of await drive.ls("/")) {
      const [, dir, id] = o.path.split("/")
      if (dir === "o") objects.add(id)
      const bytes = dir === "o" && o.size < 120 && u.parts[id] ? u.parts[id] : o.size
      const k = dir === "o" ? (named.has(id) ? "files" : kept.has(id) ? "trash" : "leftovers") : DIRS[dir]
      if (k) { rows[k][0] += bytes; rows[k][1]++ }
    }
    for (const [id, bytes] of Object.entries(u.parts)) if (!objects.has(id)) { rows.leftovers[0] += bytes; rows.leftovers[1]++ }
    listing = { at: u.at, rows }
  } catch (e) { listing = { at: u.at, error: e.message } }
  listingBusy = false
  if (onPage()) { painted.app = ""; render() }
}
function box(u) {
  const line = (name, meta, act, label) => `<div class="row"><div class="body"><div class="name">${name}</div><div class="meta">${meta}</div></div>${act ? `<button class="alt" data-act="${act}">${label}</button>` : ""}</div>`
  if (!u) return line("On the box", "Not measured yet", "measure", "Measure")
  if (u.measuring) return line("On the box", `Measuring…${u.at ? ` · ${pretty(u.bytes)} on ${new Date(u.at).toLocaleDateString()}` : ""}`)
  const head = line("On the box", `${pretty(u.bytes)} · ${u.objects} objects · measured ${new Date(u.at).toLocaleDateString()}`, "measure", "Measure")
  if (!u.parts) return head + line("Measure again", "This figure predates the breakdown: Measure sizes the big files' parts")
  // The breakdown is one `ls` of the whole box (tens of thousands of lines on a big drive: a phone's RAM): asked for, never on a visit.
  if (listing?.at !== u.at) return head + (listingBusy ? line("Breakdown", "Listing the box…") : line("Breakdown", "Files, thumbnails, journal, leftovers", "box-list", "Show"))
  if (listing.error) return head + line("Listing failed", esc(listing.error))
  const r = listing.rows, n = (k) => `${pretty(r[k][0])} · ${r[k][1]} objects`
  const rest = u.bytes - Object.values(r).reduce((s, [b]) => s + b, 0)
  return head
    + line("Files", `${n("files")} · ${driveLine(owned)}`)
    + line("Trash", r.trash[1] ? `${n("trash")} · gone 30 days after deletion` : "Empty")
    + line("Thumbnails", n("Thumbnails"))
    + line("Journal, snapshots", `${n("Journal")} · 30 days of history`)
    + line("Search index", n("Search index"))
    + line("Leftovers", r.leftovers[1] ? `${n("leftovers")} · uploads cut short, replaced versions · gone after a week` : "None", r.leftovers[1] ? "clean-up" : "", "Clean up")
    + line("Index, keys", pretty(Math.max(0, rest)))
}
// The give link this drive handed `m` with its invitation, while it is still open: the giver's page drops it once taken.
const given = (m) => Object.values(shares).find((s) => s.give && m.invites?.includes(s.invite))
function row(m) {
  const me = m.handle === BASE.slice(1)
  if (me) return box(m.usage)
  const g = given(m), t = m.take
  // How far the files given travel, and the link to send again: the invitation's, which opens the app on a phone (its
  // site association claims `/join/`) and, the account made, its drive — where the take resumes (signup.ts `again`).
  const files = g ? `<div class="meta">${t ? `${(t.moved + t.missing).toLocaleString()} / ${t.total.toLocaleString()} files received${t.error ? ` · ${esc(t.error)}` : ""}` : `${g.src.ids.length.toLocaleString()} files not received yet`}</div>` : ""
  const payer = BASE.slice(1)
  const again = g ? `<button class="alt" data-act="invite-copy" data-url="${esc(`${location.origin}/join/${payer}?invite=${g.invite}#give=${payer}.${g.sid}.${g.key}`)}">Send again</button>` : ""
  return `<div class="row"><div class="body"><div class="name">${esc(m.handle)}</div>
      <div class="meta">${!m.usage ? "Not measured yet" : m.usage.measuring ? "Measuring…" : `${pretty(m.usage.bytes)} · measured ${new Date(m.usage.at).toLocaleDateString()}`}${m.claimed ? "" : " · not unlocked yet"}</div>${files}</div>
    ${again}<button class="alt" data-act="member-remove" data-handle="${esc(m.handle)}">Remove</button></div>`
}
// The partner's photos, as Google Photos marked them (a Takeout's `from`), and every entry naming one of their objects
// (an album's): an invitation can carry them to the drive of whoever opens it (drive.share `give`, apps/transfer.js).
function partner() {
  const sizes = new Map(Object.values(owned).filter((e) => e.from === "partner").map((e) => [e.o, e.size]))
  return { ids: Object.keys(owned).filter((id) => sizes.has(owned[id].o)), n: sizes.size, bytes: [...sizes.values()].reduce((a, b) => a + b, 0) }
}
// An invitation carrying files is its link plus the give share's fragment: the key never reaches the server.
function link(i) {
  const left = Math.max(1, Math.ceil((i.at + 7 * DAY - Date.now()) / DAY))
  const g = Object.values(shares).find((s) => s.give && s.invite === new URL(i.url).searchParams.get("invite"))
  const url = g ? `${i.url}#give=${BASE.slice(1)}.${g.sid}.${g.key}` : i.url
  return `<div class="row"><div class="body"><div class="name">Invitation</div><div class="meta">${left} day${left === 1 ? "" : "s"} left · one drive${g ? ` · ${g.src.ids.length.toLocaleString()} files move with it` : ""}</div></div>
    <button class="alt" data-act="invite-copy" data-url="${esc(url)}">Copy</button>${navigator.share ? `<button class="alt" data-act="invite-share" data-url="${esc(url)}">Share…</button>` : ""}</div>`
}

function html() {
  const note = (t) => `<div class="row"><div class="meta">${t}</div></div>`
  if (!household) return note("Loading…")
  if (household.error) return note(esc(household.error))
  const d = household.data
  if (d.payer) return `${note(`${esc(d.payer)} pays. Storage counts together; each drive stays its owner's.`)}${box(d.usage)}`
  const total = d.members.reduce((n, m) => n + (m.usage?.bytes ?? 0), 0)
  const gone = d.ended ? new Date(d.ended + 14 * DAY).toLocaleDateString(undefined, { dateStyle: "long" }) : ""
  return `${gone ? note(`<b>Subscription ended.</b> Read-only; deleted on ${gone}. Download what you keep.`) : ""}
    ${note(`<b>${d.members.length} of 10</b> · ${pretty(total)} together · 1 TB included · $4 a month per TB after`)}
    ${d.members.map(row).join("")}${d.invites.map(link).join("")}
    <div class="row"><div class="body"></div>${gone ? "" : `<button class="alt" data-act="invite">Invite</button>${partner().n ? `<button class="alt" data-act="invite-give">Invite with partner photos</button>` : ""}`}${d.plan ? `<button class="alt" data-act="billing">Billing</button>` : ""}</div>`
}

register("members", {
  panels: () => (drive.token && !drive.link ? { members: { title: "Members", wrap: true, meta: () => "Plan, invitations, billing", open: load, html } } : {}),
  footer: () => (drive.token && !drive.link ? gauge() : ""),
  act(act, el) {
    if (act === "measure") { load(true); return true }
    if (act === "box-list") { const u = drives().find((m) => m.handle === BASE.slice(1))?.usage; if (u && !listingBusy) { list(u); painted.app = ""; render() } return true }
    // Leftovers an hour old go now. The box first — the parts of dead uploads are the bulk, and the walk runs on the
    // server whatever the device does next (closed, offline) — then the objects nothing names, from the store's own
    // truth (never the device cache: a young cache lacks records). That second pass is thousands of requests from a
    // phone and the daily maintenance does it again: a dropped one ends it quietly. The row says Measuring… until the
    // walk lands.
    if (act === "clean-up") {
      const pill = (text, hold = 3000) => { dispatch({ type: "busy", text }); if (hold) setTimeout(() => dispatch({ type: "busy", text: "" }), hold) }
      pill("Cleaning up…", 0)
      api("members?fresh=1&clean=1").then(() => {
        listing = null; load(); pill("Clean up running on the box")
        drive.loadDrive(null).then((t) => drive.maintain(t, 3600e3)).catch(() => {})
      }, () => pill("Clean up could not reach the box: try again"))
      return true
    }
    if (act === "invite") { api("invite", "POST").then(load, (e) => alert(e.message)); return true }
    if (act === "invite-give") {
      const p = partner()
      if (!confirm(`Invite someone and give them the ${p.n.toLocaleString()} photos and videos Google Photos marked as your partner's (${pretty(p.bytes)})? When they open the link and make their passkey, these move to their drive and leave yours.`)) return true
      dispatch({ type: "busy", text: `Preparing ${p.n.toLocaleString()} files…` })
      api("invite", "POST")
        .then(async (inv) => applyRec(owned, await drive.share({ ids: p.ids }, { give: true, invite: new URL(inv.url).searchParams.get("invite"), parts: (put) => Promise.all(contributions("giving", put, p.ids)) }, owned)))
        .then(load, (e) => alert(e.message))
        .finally(() => dispatch({ type: "busy", text: "" }))
      return true
    }
    if (act === "member-remove") {
      const h = el.dataset.handle
      if (confirm(`Remove ${h} from the plan? Their drive stops answering; nothing of yours changes.`)) api(`members/${h}`, "DELETE").then(load, (e) => alert(e.message))
      return true
    }
    if (act === "invite-copy") {
      navigator.clipboard.writeText(el.dataset.url).then(() => dispatch({ type: "busy", text: "Link copied" }), () => prompt("Copy this link", el.dataset.url))
      setTimeout(() => dispatch({ type: "busy", text: "" }), 1500)
      return true
    }
    if (act === "invite-share") { navigator.share({ title: "Your drive on Past", url: el.dataset.url }).catch(() => {}); return true }
    if (act === "billing") { api("billing", "POST").then((r) => { location.href = r.url }, (e) => alert(e.message)); return true }
    return false
  },
})
