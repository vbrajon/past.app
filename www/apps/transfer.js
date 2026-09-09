// Transfer: keep a copy of a followed share — ciphertext copied as is, file keys re-wrapped under this drive's key.
import { drive } from "../drive.js"
import { adopt, applyRec, attended, dispatch, failed, mounted, owned, pretty, register, state } from "../app.js"

// A move between two Past accounts is this plus the owner deleting: pull only, the owner never holds my MK.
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

const app = {
  commands() {
    const m = state.app === "files" && !drive.link && !state.past ? mountAt(state.path) : null
    return m ? [{ name: `Keep a copy of ${state.path.slice("/Shared/".length).replace(/\/$/, "")}`, act: "keep-copy" }] : []
  },
  act(act) {
    if (act !== "keep-copy") return false
    dispatch({ type: "palette", open: false })
    keepCopy(mountAt(state.path))
    return true
  },
}
register("transfer", app)

