// Hosted only: the worker adds this module to the app page, next to app.js. The payer sees
// the household — who is on the plan, which invitation links are out — invites, removes,
// opens Stripe's billing portal. A member sees who pays. A page behind Settings; served from
// the worker bundle, and the routes it calls (`members`, `invite`, `billing`) are the worker's too, never the core's.
import { contributions, dispatch, driveLine, esc, owned, painted, register, render, state, trash } from "./app.js"
import { BASE, drive } from "./drive.js"

const DAY = 86400e3
const size = (n) => (n >= 2 ** 40 ? `${(n / 2 ** 40).toFixed(1)} TB` : n >= 2 ** 30 ? `${Math.round(n / 2 ** 30)} GB` : `${Math.round(n / 2 ** 20)} MB`)
const sum = (entries) => Object.values(entries).reduce((s, e) => s + (e.size || 0), 0)

async function api(path, method = "GET") {
  const r = await fetch(`${BASE}/${path}`, { method, headers: { authorization: `Bearer ${drive.token}` } })
  const j = await r.json().catch(() => null)
  if (!r.ok) throw new Error(j?.error || r.statusText)
  return j
}

// The page paints what it has, then again when the worker has answered. While a drive is being walked it asks
// again every 2 s, so the figure lands on the page the user is looking at.
let household = null // { data } | { error }
let poll = 0
const onPage = () => state.app === "settings" && state.path === "/members"
const home = () => state.app === "files" && state.path === "/"
const drives = () => { const d = household?.data; return !d ? [] : d.members ?? [{ handle: BASE.slice(1), usage: d.usage }] }
// `fresh`: the user asked to measure — every drive of the household is walked now.
function load(fresh = false) {
  clearTimeout(poll)
  api(fresh ? "members?fresh=1" : "members").then((data) => { household = { data } }, (e) => { household = { error: e.message } }).then(() => {
    if (onPage() && drives().some((m) => m.usage?.measuring)) poll = setTimeout(load, 2000)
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
  const segs = all.filter((m) => m.usage?.bytes).sort((a, b) => (b.handle === me) - (a.handle === me)).map((m) => `<i style="width:${(100 * FULL * m.usage.bytes / Math.max(total, INCLUDED)).toFixed(2)}%" class="${m.handle === me ? "me" : ""}" title="${esc(m.handle)} · ${size(m.usage.bytes)}"></i>`).join("")
  const line = `${driveLine(owned)}${all.length > 1 ? ` · ${all.length} drives` : ""}${total > INCLUDED ? ` · ${size(total - INCLUDED)} over, $4 a month per TB` : ""}`
  const owed = contributions("status").filter(Boolean).map((s) => ` · <button class="link" data-act="${esc(s.act)}">${esc(s.text)}</button>`).join("")
  return `<div class="gauge"><div class="track">${segs}</div><div class="meta">${line}${owed}</div></div>`
}

// What the box holds: for this drive, split into what Settings counts (the files), what waits in the Trash for 30
// days, and the rest — thumbs, the journal and index, and objects the drive no longer names until `maintain` reaps
// them. Another drive's bytes are known whole only.
function measured(u, mine) {
  if (!u) return "Not measured yet"
  if (u.measuring) return `Measuring…${u.at ? ` · ${size(u.bytes)} on ${new Date(u.at).toLocaleDateString()}` : ""}`
  const files = sum(owned), trashed = sum(trash)
  const parts = mine ? [`${size(u.bytes)} on the box`, `${size(files)} in files`, trashed ? `${size(trashed)} in Trash` : "", `${size(Math.max(0, u.bytes - files - trashed))} thumbs, index, leftovers`] : [size(u.bytes)]
  return `${parts.filter(Boolean).join(" · ")} · measured ${new Date(u.at).toLocaleDateString()}`
}
function row(m) {
  const me = m.handle === BASE.slice(1)
  return `<div class="row"><div class="body"><div class="name">${esc(m.handle)}${me ? " · you" : ""}</div>
      <div class="meta">${measured(m.usage, me)}${m.claimed ? "" : " · not unlocked yet"}</div></div>
    ${me ? "" : `<button class="alt" data-act="member-remove" data-handle="${esc(m.handle)}">Remove</button>`}</div>`
}
function link(i) {
  const left = Math.max(1, Math.ceil((i.at + 7 * DAY - Date.now()) / DAY))
  return `<div class="row"><div class="body"><div class="name">Invitation</div><div class="meta">${left} day${left === 1 ? "" : "s"} left · one drive</div></div>
    <button class="alt" data-act="invite-copy" data-url="${esc(i.url)}">Copy</button>${navigator.share ? `<button class="alt" data-act="invite-share" data-url="${esc(i.url)}">Share…</button>` : ""}</div>`
}

function html() {
  const note = (t) => `<div class="section wrap"><div class="row"><div class="meta">${t}</div></div></div>`
  if (!household) return note("Loading…")
  if (household.error) return note(esc(household.error))
  const d = household.data
  if (d.payer) return `${note(`${esc(d.payer)} pays. Storage counts together; each drive stays its owner's.`)}
    <div class="section"><h2>Your drive</h2><div class="row"><div class="body"><div class="name">${esc(BASE.slice(1))}</div><div class="meta">${measured(d.usage, true)}</div></div><button class="alt" data-act="measure">Measure</button></div></div>`
  const total = d.members.reduce((n, m) => n + (m.usage?.bytes ?? 0), 0)
  const gone = d.ended ? new Date(d.ended + 14 * DAY).toLocaleDateString(undefined, { dateStyle: "long" }) : ""
  return `${gone ? note(`<b>Subscription ended.</b> Read-only; deleted on ${gone}. Download what you keep.`) : ""}
    <div class="section"><h2>${d.members.length} of 10 · ${size(total)} together</h2>${d.members.map(row).join("")}${d.invites.map(link).join("")}
      <div class="row"><div class="body"><div class="meta">1 TB included · $4 a month per TB after</div></div><button class="alt" data-act="measure">Measure</button>${gone ? "" : `<button class="alt" data-act="invite">Invite</button>`}${d.plan ? `<button class="alt" data-act="billing">Billing</button>` : ""}</div></div>`
}

register("members", {
  pages: () => (drive.token && !drive.link ? { members: { title: "Members", meta: () => "Plan, invitations, billing", open: load, html } } : {}),
  footer: () => (drive.token && !drive.link ? gauge() : ""),
  act(act, el) {
    if (act === "measure") { load(true); return true }
    if (act === "invite") { api("invite", "POST").then(load, (e) => alert(e.message)); return true }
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
