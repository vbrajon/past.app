// Hosted only: the worker adds this module to the app page, next to app.js. The payer sees
// the household — who is on the plan, which invitation links are out — invites, removes,
// opens Stripe's billing portal. A member sees who pays. Served from the worker bundle;
// the routes it calls (`members`, `invite`, `billing`) are the worker's too, never the core's.
import { dispatch, esc, register } from "./app.js"
import { BASE, drive } from "./drive.js"

const DAY = 86400e3
const size = (n) => (n >= 2 ** 40 ? `${(n / 2 ** 40).toFixed(2)} TB` : n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(1)} GB` : `${Math.round(n / 2 ** 20)} MB`)

async function api(path, method = "GET") {
  const r = await fetch(`${BASE}/${path}`, { method, headers: { authorization: `Bearer ${drive.token}` } })
  const j = await r.json().catch(() => null)
  if (!r.ok) throw new Error(j?.error || r.statusText)
  return j
}

// Paint the sheet as it is, then again when the worker has answered.
function open() {
  const sheet = { kind: "members" }
  dispatch({ type: "sheet", sheet })
  api("members").then((data) => dispatch({ type: "sheet", sheet: { ...sheet, data } }), (e) => dispatch({ type: "sheet", sheet: { ...sheet, error: e.message } }))
}

function row(m) {
  const me = m.handle === BASE.slice(1)
  return `<div class="row"><div class="body"><div class="name">${esc(m.handle)}${me ? " · you" : ""}</div>
      <div class="meta">${m.usage ? size(m.usage.bytes) : "not measured yet"}${m.claimed ? "" : " · waiting for a first unlock"}</div></div>
    ${me ? "" : `<button class="alt" data-act="member-remove" data-handle="${esc(m.handle)}">Remove</button>`}</div>`
}
function link(i) {
  const left = Math.max(1, Math.ceil((i.at + 7 * DAY - Date.now()) / DAY))
  return `<div class="row"><div class="body"><div class="name">Invitation</div><div class="meta">${left} day${left === 1 ? "" : "s"} left · one person, their own drive</div></div>
    <button class="alt" data-act="invite-copy" data-url="${esc(i.url)}">Copy</button>${navigator.share ? `<button class="alt" data-act="invite-share" data-url="${esc(i.url)}">Share…</button>` : ""}</div>`
}

register("members", {
  commands: () => (drive.token && !drive.link ? [{ name: "Members", act: "members" }] : []),
  sheet(s) {
    if (s.kind !== "members") return null
    if (s.error) return `<h2>Members</h2><div class="meta">${esc(s.error)}</div><div class="row"><button class="alt" data-act="sheet-off">Done</button></div>`
    if (!s.data) return `<h2>Members</h2><div class="meta">Loading…</div>`
    if (s.data.payer) return `<h2>Members</h2><div class="meta">${esc(s.data.payer)} pays for this drive. Storage counts together; each drive stays its owner's.</div><div class="row"><button class="alt" data-act="sheet-off">Done</button></div>`
    const total = s.data.members.reduce((n, m) => n + (m.usage?.bytes ?? 0), 0)
    const gone = s.data.ended ? new Date(s.data.ended + 14 * DAY).toLocaleDateString(undefined, { dateStyle: "long" }) : ""
    return `<h2>Members</h2>
      ${gone ? `<div class="meta"><b>Subscription ended.</b> Every drive is read-only and will be deleted on ${gone}. Download what you keep before then.</div>` : ""}
      <div class="meta">${s.data.members.length} of 10 · ${size(total)} together, 1 TB included, then $4 a month per TB.</div>
      ${s.data.members.map(row).join("")}${s.data.invites.map(link).join("")}
      <div class="row">${gone ? "" : `<button class="go" data-act="invite">Invite someone</button>`}${s.data.plan ? `<button class="alt" data-act="billing">Billing</button>` : ""}<button class="alt" data-act="sheet-off">Done</button></div>`
  },
  act(act, el) {
    if (act === "members") { dispatch({ type: "palette", open: false }); open(); return true }
    if (act === "invite") { api("invite", "POST").then(open, (e) => alert(e.message)); return true }
    if (act === "member-remove") {
      const h = el.dataset.handle
      if (confirm(`Remove ${h} from the plan? Their drive stops answering; nothing of yours changes.`)) api(`members/${h}`, "DELETE").then(open, (e) => alert(e.message))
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
