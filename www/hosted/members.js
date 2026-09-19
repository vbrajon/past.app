// Hosted only: the worker adds this module to the app page, next to app.js. The payer sees
// the household — who is on the plan, which invitation links are out — invites, removes,
// opens Stripe's billing portal. A member sees who pays. A page behind Settings; served from
// the worker bundle, and the routes it calls (`members`, `invite`, `billing`) are the worker's too, never the core's.
import { backup, dispatch, esc, painted, register, render, state } from "./app.js"
import { BASE, drive } from "./drive.js"

const DAY = 86400e3
const size = (n) => (n >= 2 ** 40 ? `${(n / 2 ** 40).toFixed(2)} TB` : n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(1)} GB` : `${Math.round(n / 2 ** 20)} MB`)

async function api(path, method = "GET") {
  const r = await fetch(`${BASE}/${path}`, { method, headers: { authorization: `Bearer ${drive.token}` } })
  const j = await r.json().catch(() => null)
  if (!r.ok) throw new Error(j?.error || r.statusText)
  return j
}

// The page paints what it has, then again when the worker has answered.
let household = null // { data } | { error }
const onPage = () => state.app === "settings" && state.path === "/members"
const home = () => state.app === "files" && state.path === "/"
// `fresh`: the user asked to measure — every drive of the household is walked now.
function load(fresh = false) {
  if (!fresh) household = null
  api(fresh ? "members?fresh=1" : "members").then((data) => { household = { data } }, (e) => { household = { error: e.message } }).then(() => { if (onPage() || home()) { painted.app = ""; render() } })
}
const TB = 2 ** 40
const INCLUDED = TB
// The gauge: the household's bytes against what is included, one segment per drive, this one bright. A member sees
// their own drive alone (the worker tells them nothing else). Under it, the backup as the last pass left it.
function gauge() {
  if (!household?.data) { if (!household) load(); return "" }
  const d = household.data
  const drives = d.members ?? [{ handle: BASE.slice(1), usage: d.usage }]
  const total = drives.reduce((n, m) => n + (m.usage?.bytes ?? 0), 0)
  const me = BASE.slice(1)
  // This drive first, so the bar starts bright; the others follow at a lower opacity, 2 px apart.
  const segs = drives.filter((m) => m.usage?.bytes).sort((a, b) => (b.handle === me) - (a.handle === me)).map((m) => `<i style="width:${(100 * m.usage.bytes / Math.max(total, INCLUDED)).toFixed(2)}%" class="${m.handle === me ? "me" : ""}" title="${esc(m.handle)} · ${size(m.usage.bytes)}"></i>`).join("")
  const line = `${size(total)} of ${size(INCLUDED)}${drives.length > 1 ? ` · ${drives.length} drives` : ""}${total > INCLUDED ? ` · ${size(total - INCLUDED)} over, $4 a month per TB` : ""}`
  const bk = backup.at ? (backup.left ? `${backup.left} of ${backup.total} photos to back up` : `${backup.total} photos backed up`) : ""
  return `<div class="gauge"><div class="track">${segs}</div><div class="meta">${line}${bk ? ` · ${bk}` : ""}</div></div>`
}

function row(m) {
  const me = m.handle === BASE.slice(1)
  return `<div class="row"><div class="body"><div class="name">${esc(m.handle)}${me ? " · you" : ""}</div>
      <div class="meta">${m.usage ? `${size(m.usage.bytes)} · ${m.usage.files.toLocaleString()} files · measured ${new Date(m.usage.at).toLocaleDateString()}` : "not measured yet"}${m.claimed ? "" : " · waiting for a first unlock"}</div></div>
    ${me ? "" : `<button class="alt" data-act="member-remove" data-handle="${esc(m.handle)}">Remove</button>`}</div>`
}
function link(i) {
  const left = Math.max(1, Math.ceil((i.at + 7 * DAY - Date.now()) / DAY))
  return `<div class="row"><div class="body"><div class="name">Invitation</div><div class="meta">${left} day${left === 1 ? "" : "s"} left · one person, their own drive</div></div>
    <button class="alt" data-act="invite-copy" data-url="${esc(i.url)}">Copy</button>${navigator.share ? `<button class="alt" data-act="invite-share" data-url="${esc(i.url)}">Share…</button>` : ""}</div>`
}

function html() {
  const note = (t) => `<div class="section"><div class="row"><div class="meta">${t}</div></div></div>`
  if (!household) return note("Loading…")
  if (household.error) return note(esc(household.error))
  const d = household.data
  if (d.payer) return `${note(`${esc(d.payer)} pays for this drive. Storage counts together; each drive stays its owner's.`)}
    <div class="section"><h2>Your drive</h2><div class="row"><div class="body"><div class="name">${esc(BASE.slice(1))}</div><div class="meta">${d.usage ? `${size(d.usage.bytes)} · ${d.usage.files.toLocaleString()} files · measured ${new Date(d.usage.at).toLocaleDateString()}` : "not measured yet"}</div></div><button class="alt" data-act="measure">Measure</button></div></div>`
  const total = d.members.reduce((n, m) => n + (m.usage?.bytes ?? 0), 0)
  const gone = d.ended ? new Date(d.ended + 14 * DAY).toLocaleDateString(undefined, { dateStyle: "long" }) : ""
  return `${gone ? note(`<b>Subscription ended.</b> Every drive is read-only and will be deleted on ${gone}. Download what you keep before then.`) : ""}
    <div class="section"><h2>${d.members.length} of 10 · ${size(total)} together</h2>${d.members.map(row).join("")}${d.invites.map(link).join("")}
      <div class="row"><div class="body"><div class="meta">1 TB included, then $4 a month per TB. Measured once a day, or now.</div></div><button class="alt" data-act="measure">Measure</button>${gone ? "" : `<button class="alt" data-act="invite">Invite someone</button>`}${d.plan ? `<button class="alt" data-act="billing">Billing</button>` : ""}</div></div>`
}

register("members", {
  pages: () => (drive.token && !drive.link ? { members: { title: "Members", meta: () => "Who is on the plan, invitations, billing", open: load, html } } : {}),
  footer: () => (drive.token && !drive.link ? gauge() : ""),
  act(act, el) {
    if (act === "measure") { dispatch({ type: "busy", text: "Measuring…" }); load(true); setTimeout(() => dispatch({ type: "busy", text: "" }), 1500); return true }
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
