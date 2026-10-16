// Transfer: keep a copy of a followed share — ciphertext copied as is, file keys re-wrapped under this drive's key —
// and take what another account gave: its objects moved into this drive's home, nothing copied.
import { BASE, drive, pretty } from "../drive.js"
import { adopt, applyRec, attend, attended, contributions, diag, dispatch, exclusive, failed, mediaBusy, mounted, owned, register, shares, state, trash } from "../app.js"

// A copy between two Past accounts is pull only: the owner never holds my MK.
// Resume is the drive: a destination path already present with the same size is skipped.

// The share mounted at `path` (a folder under /Shared/<name>): its sid, name and the files below `path`.
function mountAt(path) {
  const m = path.match(/^\/Shared\/([^/]+)/)
  const sid = m && Object.values(state.entries).find((e) => e.mount && e.path.startsWith(m[0] + "/"))?.mount
  if (!sid) return null
  const under = path.replace(/\/$/, "") + "/"
  const files = Object.entries(mounted[sid]).filter(([, e]) => e.path.startsWith(under)).map(([id, e]) => [id, e.path.slice("/Shared".length)])
  return { sid, name: m[1], files }
}

function keepCopy({ sid, files }) {
  attended(async (progress) => {
    const have = new Map(Object.values(owned).map((e) => [e.path, e.size]))
    const todo = files.filter(([id, path]) => have.get(path) !== mounted[sid][id].size)
    const errors = []
    let done = 0, bytes = 0
    const entries = { ...owned }
    const t0 = Date.now()
    const copy = async (reader, from, to, k) => {
      const r = await reader.xfer("GET", from)
      if (!r.ok) throw Object.assign(new Error(`GET ${from}: ${r.status}`), { status: r.status })
      const sealed = r.blob ? await r.blob() : new Blob([await r.arrayBuffer()])
      const w = await drive.xfer("PUT", to, await drive.rewrap(sealed, k))
      if (!w.ok) throw new Error(`PUT ${to}: ${w.status}`)
    }
    const run = async ([src, path]) => {
      const reader = drive.mounts[mounted[sid][src].o]
      const { path: _, o, k, tk, ...fields } = reader.link.files[src]
      try {
        const id = drive.randId()
        await copy(reader, `/o/${o}`, `/o/${id}`, k)
        let thumb = {}
        if (tk) try { await copy(reader, `/t/${o}`, `/t/${id}`, tk); thumb = { tk } } catch (e) { if (e.status !== 404) throw e }
        const rec = { op: "put", id, o: id, ...fields, ...thumb, k, path }
        await drive.journal(rec)
        applyRec(entries, rec)
        bytes += fields.size
      } catch (e) { errors.push(`${path}: ${e.message}`) }
      done++
      progress(`Copying ${done}/${todo.length} · ${pretty(bytes)}`)
      if (done % 8 === 0) adopt({ ...entries })
    }
    let next = 0
    await Promise.all(Array.from({ length: Math.min(4, todo.length) }, async () => {
      while (next < todo.length) await run(todo[next++])
    }))
    adopt(entries)
    return `Copied ${done - errors.length} files · ${pretty(bytes)} in ${Math.round((Date.now() - t0) / 1000)} s.${files.length - todo.length ? `\n${files.length - todo.length} already on the drive, skipped.` : ""}${failed(errors)}`
  })
}

// ---- give: an invitation that carries files (members.js, drive.share `give`) ----
// `#give=<giver>.<sid>.<key>` rides the invitation through the signup form and the claim link to this drive's first
// page. It waits here, per account, until the drive opens — the passkey is made in between — then the files come.
// The take leaves the link with the server, sealed under this drive's key: another device of this drive that opens
// before the sending is over resumes it (drive.pendingTake).
const GIVE = `driveGive@${BASE}`
const given = location.hash.match(/^#give=([a-z0-9-]+)\.([0-9a-f]{32})\.([\w-]+)$/)
if (given) {
  localStorage.setItem(GIVE, given.slice(1).join("."))
  history.replaceState(null, "", location.pathname + location.search)
}
let taking = false // one take per page: two would send the same headers twice
async function takeGiven() {
  if (taking) return
  const kept = localStorage.getItem(GIVE)?.split(".")
  const link = kept ? { host: `${location.origin}/${kept[0]}`, from: kept[0], sid: kept[1], key: kept[2] } : await drive.pendingTake()
  if (!link) return
  const { from } = link
  diag.note(`take from ${from}: ${kept ? "link on this device" : "link from the server"}${mediaBusy ? ", beside the run under way" : ""}`)
  taking = true
  // The sending needs no media slot — headers and records, seconds of requests — and starts now, a backup under way
  // or not: waiting for one could wait for days.
  await attend(async (progress) => {
    // The link's search rows (photos.js seek.take: tens of MB) spare this drive embedding the photos again — a saving,
    // not the take. Tried once per link: a phone short of memory dies on them, and must not die again at every open
    // before the link can close; a failure leaves the photos to be embedded here.
    const keep = (reader) => {
      if (localStorage.getItem(`${GIVE}.rows`) === link.sid) return
      localStorage.setItem(`${GIVE}.rows`, link.sid)
      return Promise.all(contributions("taking", reader)).catch((e) => diag.note(`take: search rows not kept: ${e.message}`))
    }
    // The network gone past the take's own retries: it starts again by itself, 30 s later, then a minute, up to five,
    // as long as the page is open — what was sent is with the server, each run sends only the rest.
    let r
    for (let wait = 30; !r; wait = Math.min(wait * 2, 300)) {
      try { r = await drive.take(link, owned, (p) => progress(`From ${from} · sending ${Math.floor((p.done / p.of) * 100)}%`), keep) }
      catch (e) {
        if (e.status !== 503 && e.status !== 429 && !(e instanceof TypeError)) throw e
        diag.note(`take from ${from}: ${e.message}, again in ${wait} s`)
        progress(`From ${from} · no connection, trying again in ${wait} s`)
        await new Promise((ok) => setTimeout(ok, wait * 1000))
      }
    }
    const entries = { ...owned }
    for (const rec of r.recs) applyRec(entries, rec)
    adopt(entries)
    // The server moves the files now, this page open or not. The page follows them with the media slot — thumbnails
    // are not minted from originals still on their way (photos.js waits out a long run) — or, a backup holding it,
    // leaves them be: the next open follows.
    const t = (await exclusive(async () => {
      let t = r.take
      while (!t.taken && !t.fatal) {
        progress(`From ${from} · ${Math.floor((100 * (t.moved + t.missing)) / Math.max(1, t.total))}%`)
        await new Promise((ok) => setTimeout(ok, 3000))
        t = await drive.api("/take").catch(() => t) // a poll lost to the network changes nothing: the moves run on the server
      }
      return t
    })) ?? r.take
    if (!t.taken && !t.fatal) return `The files from ${from} are on their way: the server moves them, ${(t.moved + t.missing).toLocaleString()} of ${t.total.toLocaleString()} so far. Past can close.`
    localStorage.removeItem(GIVE)
    localStorage.removeItem(`${GIVE}.rows`)
    if (t.fatal) return `The files from ${from} stopped on their way: ${t.error}. Ask ${from} to send the link again.`
    return `${t.moved.toLocaleString()} files from ${from} are in this drive now.${t.missing ? `\n${t.missing} were on neither drive.` : ""}`
  }).finally(() => { taking = false })
}
// The giver's side: once the taker's drive holds the objects (`taken` on the link), the entries naming them go — not
// to the Trash, their bytes are the other drive's now — and the link with them. Every entry naming a given object
// goes, an album's included: its bytes left with it.
async function settleGiven() {
  for (const s of Object.values(shares)) {
    if (s.op !== "share" || !s.give) continue
    const st = await drive.api(`/share?id=${s.sid}`).catch(() => null)
    if (!st?.taken) continue
    const gone = new Set(drive.shareIds(owned, s.src).map((id) => owned[id].o))
    const ids = Object.keys(owned).filter((id) => gone.has(owned[id].o))
    await drive.unshare(s.sid, s.parts)
    applyRec(owned, { op: "unshare", sid: s.sid })
    const entries = { ...owned }
    if (ids.length) {
      const rm = { op: "rm", ids }
      await drive.journal(rm)
      applyRec(entries, rm)
      applyRec(entries, await drive.purge({ entries, trash }, ids))
    }
    adopt(entries)
  }
}

const app = {
  commands() {
    const m = state.app === "files" && !drive.link && !state.past ? mountAt(state.path) : null
    return m ? [{ name: `Keep a copy of ${state.path.slice("/Shared/".length).replace(/\/$/, "")}`, act: "keep-copy" }] : []
  },
  opened() {
    if (drive.link) return
    takeGiven().catch(() => {}) // offline, or a drive without takes (self-hosted: no /take): the next open asks again
    settleGiven().catch(() => {}) // offline, or the link already gone: the next open asks again
  },
  act(act) {
    if (act !== "keep-copy") return false
    keepCopy(mountAt(state.path))
    return true
  },
}
register("transfer", app)

