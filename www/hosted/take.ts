// `POST /<handle>/take`: the receiver's device takes what a give link hands over (authz.ts `Share.give`) without a
// byte copied. Each object begins with a 64-byte header, `DRV1`, a nonce and its file key wrapped under the owner's
// master key; the device read the giver's through the link, re-wrapped the file key under its own, and sends the new
// headers here. The giver's home and the receiver's are sub-accounts of one Storage Box: the main account sees both
// (`/<handle>/…`), so the worker MOVEs each object across and patches its first 64 bytes in place (`Content-Range`
// on PUT; the box keeps the length). No sub-account can reach another's home, hence `BOX_MAIN`, and a pair on two
// boxes is refused: their bytes would have to travel. Every step is idempotent — a batch cut short, or sent twice,
// ends the same. `{ done: true }` closes the link on the giver's side (`taken`).
import { peek, SHARE_ID } from "../server/authz"
import { handleOf, type Env, type Placement } from "./account"
import { err, fail } from "./fleet"

const KEY = /^([ot])\/([0-9a-f]{32})$/
const KEYS_MAX = 64 // five verbs a key at most: a batch stays well under a worker's subrequest cap
const PARALLEL = 8
const HEAD = /^[A-Za-z0-9_-]{86}$/ // 64 bytes, base64url
type Body = { from?: unknown; sid?: unknown; heads?: unknown; done?: unknown }
type Kind = "none" | "object" | "manifest"

// The main account behind a placement: `u123-sub4` on `u123-sub4.your-storagebox.de` is `u123` on `u123.your-storagebox.de`.
const mainOf = (p: Placement) => p.user.replace(/-sub\d+$/, "")

export async function take(req: Request, env: Env, handle: string): Promise<Response> {
  const home = (h: string) => env.AUTHZ.get(env.AUTHZ.idFromName(h))
  try {
    if (!(await home(handle).owner(req.headers.get("authorization") ?? ""))) throw err(401, "session required")
    const body = await req.json().catch(() => null) as Body | null
    const from = typeof body?.from === "string" ? body.from : ""
    const sid = typeof body?.sid === "string" ? body.sid : ""
    if (handleOf(`/${from}`) !== from || from === handle || !SHARE_ID.test(sid)) throw err(400, "bad from or sid")
    if (body!.done === true) {
      const t = await home(from).taken(sid)
      if (t !== "taken") throw t === "no give" ? err(404, "no such give") : err(409, "its objects are still in the giver's home")
      return Response.json({ ok: true })
    }
    const heads = body!.heads && typeof body!.heads === "object" ? Object.entries(body!.heads) : []
    if (!heads.length || heads.length > KEYS_MAX) throw err(400, `heads: 1 to ${KEYS_MAX} keys`)
    const patches: Record<string, Uint8Array> = {}
    for (const [k, v] of heads) {
      const bytes = typeof v === "string" && HEAD.test(v) ? Buffer.from(v, "base64url") : null
      if (!KEY.test(k) || !bytes || bytes.toString("latin1", 0, 4) !== "DRV1") throw err(400, `bad head ${k}`)
      patches[k] = bytes
    }
    const keys = Object.keys(patches)
    if ((await home(from).given(sid, keys)).length !== keys.length) throw err(403, "not given")
    const [giver, recv] = await Promise.all([home(from).route(from), home(handle).route(handle)])
    if (!giver || !recv) throw err(404, "no such drive")
    const main = mainOf(recv.placement)
    if (mainOf(giver.placement) !== main) throw err(409, "not on the same box")
    const pass = (JSON.parse(env.BOX_MAIN ?? "{}") as Record<string, string>)[main]
    if (!pass) throw err(503, `no main-account password for ${main}`)

    const base = `https://${main}.${new URL(recv.placement.url).hostname.split(".").slice(1).join(".")}`
    const auth = `Basic ${btoa(`${main}:${pass}`)}`
    // One verb on the main account; the answer's status must be one of `ok`, its body is dropped.
    async function dav(method: string, path: string, ok: number[], headers: Record<string, string> = {}, body?: Uint8Array): Promise<number> {
      const r = await fetch(`${base}${path}`, { method, headers: { authorization: auth, ...headers }, body })
      await r.body?.cancel()
      if (!ok.includes(r.status)) throw err(502, `box ${method} ${path}: ${r.status}`)
      return r.status
    }
    const move = (method: "MOVE" | "COPY", src: string, dst: string, ok: number[]) => dav(method, src, ok, { destination: `${base}${dst}`, overwrite: "F" })
    // What sits at `path`: a big object's manifest is under 120 bytes and starts with `{` (authz.ts MANIFEST_MAX, `peek`).
    async function at(path: string): Promise<Kind> {
      const r = await fetch(`${base}${path}`, { headers: { authorization: auth, range: "bytes=0-119" } })
      if (r.status === 404) { await r.body?.cancel(); return "none" }
      const got = await peek(r)
      if (!got) { await r.body?.cancel(); throw err(502, `box GET ${path}: ${r.status}`) }
      if ("body" in got) { await got.body.cancel(); return "object" }
      return "manifest"
    }
    // A big object's parts, in the receiver's home now or since an earlier run.
    async function parts(dir: string, id: string): Promise<void> {
      const status = await move("MOVE", `/${from}/${dir}/.p/${id}/`, `/${handle}/${dir}/.p/${id}/`, [201, 204, 404])
      if (status === 404 && (await at(`/${handle}/${dir}/.p/${id}/1`)) === "none") throw err(502, `${dir}/${id}: parts at neither end`)
    }
    // One key into the receiver's home, header patched; false when it is at neither end. A manifest travels by copy,
    // parts, then the source deleted: neither home's walk (account.ts `alarm`) ever sees parts no manifest names.
    async function one(key: string): Promise<boolean> {
      const [, dir, id] = key.match(KEY)!
      const src = `/${from}/${key}`, dst = `/${handle}/${key}`
      const was: Kind = dir === "o" ? await at(src) : "object" // a thumb is never parted
      let is: Kind
      if (was === "manifest") {
        await move("COPY", src, dst, [201, 204, 412])
        await parts(dir!, id!)
        await dav("DELETE", src, [200, 204, 404])
        is = "manifest"
      } else if (was === "object" && (await move("MOVE", src, dst, [201, 204, 404])) !== 404) is = "object"
      else is = await at(dst) // gone from the giver's home: taken before, or never there
      if (is === "none") return false
      if (is === "manifest" && was !== "manifest") await parts(dir!, id!)
      // A PUT on a missing file would create it: the target exists by now. Its header is the first 64 bytes of part 1.
      await dav("PUT", is === "manifest" ? `/${handle}/${dir}/.p/${id}/1` : dst, [200, 201, 204], { "content-range": "bytes 0-63/*" }, patches[key])
      return true
    }

    // The parents a MOVE needs: the box answers 500 without them, 405 when they exist.
    for (const dir of ["o", "o/.p", "t"]) await dav("MKCOL", `/${handle}/${dir}/`, [201, 405])
    const moved: string[] = [], missing: string[] = []
    let next = 0
    await Promise.all(Array.from({ length: Math.min(PARALLEL, keys.length) }, async () => {
      while (next < keys.length) {
        const key = keys[next++]!
        ;((await one(key)) ? moved : missing).push(key)
      }
    }))
    return Response.json({ moved, missing })
  } catch (e) { return fail(e) }
}
