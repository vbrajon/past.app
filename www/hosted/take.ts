// `/<handle>/take`: the receiver takes what a give link hands over (authz.ts `Share.give`) without a byte copied. Each
// object begins with a 64-byte header, `DRV1`, a nonce and its file key wrapped under the owner's master key; the
// receiver's device read the giver's through the link and re-wrapped every file key under its own — only it can.
// It sends, in a few requests and in this order: the link itself, sealed under its own key (`link`: another of its
// devices resumes from it, account.ts `takeLink`), its journal records for the given files, sealed (`records`, written
// into its home at once), then every new header (`heads`, queued in its account object, account.ts `takeQueue`),
// then `done`. The moves run in the account object, on its own (`moveKeys`, `takeDrain`): the device may close.
// The giver's home and the receiver's are sub-accounts of one Storage Box: the main account sees both (`/<handle>/…`),
// so each object is MOVEd across and its first 64 bytes patched in place (`Content-Range` on PUT; the box keeps the
// length). No sub-account can reach another's home, hence `BOX_MAIN`, and a pair on two boxes is refused: their bytes
// would have to travel. Every step is idempotent — a batch cut short, or sent twice, ends the same. `GET` is the
// receiver's take as it stands.
import { err, fail, peek, SHARE_ID } from "../server/authz"
import { handleOf, type Env, type Placement } from "./account"

const KEY = /^([ot])\/([0-9a-f]{32})$/
const RECORD = /^j\/\d{13}-[0-9a-f]{6}$/ // drive.js `journalKey`
const HEADS_MAX = 1024
const RECORDS_MAX = 512
const RECORD_BYTES = 256 << 10
const LINK_BYTES = 1024 // a sealed `{ host, from, sid, key }`
const PARALLEL = 8 // a Storage Box account takes ten connections
const HEAD = /^[A-Za-z0-9_-]{86}$/ // 64 bytes, base64url
type Body = { from?: unknown; sid?: unknown; link?: unknown; heads?: unknown; records?: unknown; total?: unknown; done?: unknown }
type Kind = "none" | "object" | "manifest"

// The main account behind a placement: `u123-sub4` on `u123-sub4.your-storagebox.de` is `u123` on `u123.your-storagebox.de`.
const mainOf = (p: Placement) => p.user.replace(/-sub\d+$/, "")

// Both homes under the box's main account, or why not — refused before a byte moves.
async function boxOf(env: Env, from: string, handle: string) {
  const home = (h: string) => env.AUTHZ.get(env.AUTHZ.idFromName(h))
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
  // What sits at `path`: a big object's manifest is under 120 bytes and starts with `{` (authz.ts MANIFEST_MAX, `peek`).
  async function at(path: string): Promise<Kind> {
    const r = await fetch(`${base}${path}`, { headers: { authorization: auth, range: "bytes=0-119" } })
    if (r.status === 404) { await r.body?.cancel(); return "none" }
    const got = await peek(r)
    if (!got) { await r.body?.cancel(); throw err(502, `box GET ${path}: ${r.status}`) }
    if ("body" in got) { await got.body.cancel(); return "object" }
    return "manifest"
  }
  return { base, dav, at }
}

// `n` workers over `items`, in order of taking. The first failure stops them; it is thrown once none is still at work —
// a batch never runs on after its failure was recorded.
async function each<T>(items: T[], n: number, fn: (x: T) => Promise<void>): Promise<void> {
  let next = 0, failed = false
  const runs = await Promise.allSettled(Array.from({ length: Math.min(n, items.length) }, async () => {
    try { while (!failed && next < items.length) await fn(items[next++]!) } catch (e) { failed = true; throw e }
  }))
  const no = runs.find((r) => r.status === "rejected")
  if (no) throw no.reason
}

// Moves `patches`' keys from `from`'s home into `handle`'s, each header patched: what moved, what was at neither end.
export async function moveKeys(env: Env, from: string, handle: string, sid: string, patches: Record<string, Uint8Array>): Promise<{ moved: string[]; missing: string[] }> {
  const keys = Object.keys(patches)
  if ((await env.AUTHZ.get(env.AUTHZ.idFromName(from)).given(sid, keys)).length !== keys.length) throw err(403, "not given")
  const { base, dav, at } = await boxOf(env, from, handle)
  const move = (method: "MOVE" | "COPY", src: string, dst: string, ok: number[]) => dav(method, src, ok, { destination: `${base}${dst}`, overwrite: "F" })
  // A big object's parts, in the receiver's home now or since an earlier run.
  async function parts(dir: string, id: string): Promise<void> {
    const status = await move("MOVE", `/${from}/${dir}/.p/${id}/`, `/${handle}/${dir}/.p/${id}/`, [201, 204, 404])
    if (status === 404 && (await at(`/${handle}/${dir}/.p/${id}/1`)) === "none") throw err(502, `${dir}/${id}: parts at neither end`)
  }
  // One key into the receiver's home, header patched; false when it is at neither end. A manifest travels by copy,
  // parts, then the source deleted: neither home's walk (account.ts `walk`) ever sees parts no manifest names. A thumb
  // the receiver already made (its device minted one while the original was on its way) stays; the giver's goes.
  async function one(key: string): Promise<boolean> {
    const [, dir, id] = key.match(KEY)!
    const src = `/${from}/${key}`, dst = `/${handle}/${key}`
    if (dir === "t") {
      const status = await move("MOVE", src, dst, [201, 204, 404, 412])
      if (status === 412) { await dav("DELETE", src, [200, 204, 404]); return true }
      if (status === 404 && (await at(dst)) === "none") return false
      await dav("PUT", dst, [200, 201, 204], { "content-range": "bytes 0-63/*" }, patches[key])
      return true
    }
    const was = await at(src)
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
  await each(keys, PARALLEL, async (key) => { ((await one(key)) ? moved : missing).push(key) })
  return { moved, missing }
}

// Logged with the handle: the core's request lines (authz.ts) never see this route.
export async function take(req: Request, env: Env, handle: string): Promise<Response> {
  const res = await answer(req, env, handle)
  console.log(`${new Date().toISOString()} ${req.method} /${handle}/take -> ${res.status}`)
  return res
}
async function answer(req: Request, env: Env, handle: string): Promise<Response> {
  const home = (h: string) => env.AUTHZ.get(env.AUTHZ.idFromName(h))
  try {
    if (!(await home(handle).owner(req.headers.get("authorization") ?? ""))) throw err(401, "session required")
    if (req.method === "GET") return Response.json(await home(handle).takeStatus())
    const body = await req.json().catch(() => null) as Body | null
    const from = typeof body?.from === "string" ? body.from : ""
    const sid = typeof body?.sid === "string" ? body.sid : ""
    if (handleOf(`/${from}`) !== from || from === handle || !SHARE_ID.test(sid)) throw err(400, "bad from or sid")
    if (body!.done === true) return Response.json(await home(handle).takeClose(from, sid))
    if (typeof body!.link === "string") {
      const sealed = Buffer.from(body!.link, "base64url")
      if (sealed.length < 64 || sealed.length > LINK_BYTES || sealed.toString("latin1", 0, 4) !== "DRV1") throw err(400, "bad link")
      return Response.json(await home(handle).takeLink(from, sid, body!.link))
    }
    if (Array.isArray(body!.records)) {
      const records = body!.records as unknown[]
      if (!records.length || records.length > RECORDS_MAX) throw err(400, `records: 1 to ${RECORDS_MAX}`)
      const writes = records.map((r) => {
        const key = r && typeof r === "object" && "key" in r && typeof r.key === "string" ? r.key : ""
        const bytes = r && typeof r === "object" && "body" in r && typeof r.body === "string" ? Buffer.from(r.body, "base64url") : null
        if (!RECORD.test(key) || !bytes || bytes.length < 64 || bytes.length > RECORD_BYTES || bytes.toString("latin1", 0, 4) !== "DRV1") throw err(400, `bad record ${key}`)
        return { key, bytes }
      })
      // Into the receiver's own journal, which its session may write anyway: the give needs no checking here.
      const { dav } = await boxOf(env, from, handle)
      await dav("MKCOL", `/${handle}/j/`, [201, 405])
      await each(writes, PARALLEL, async (w) => { await dav("PUT", `/${handle}/${w.key}`, [200, 201, 204], {}, w.bytes) })
      return Response.json({ written: writes.length })
    }
    const heads = body!.heads && typeof body!.heads === "object" ? Object.entries(body!.heads) : []
    if (!heads.length || heads.length > HEADS_MAX) throw err(400, `heads: 1 to ${HEADS_MAX} keys`)
    const total = typeof body!.total === "number" && Number.isInteger(body!.total) && body!.total > 0 ? body!.total : 0
    // Only a page from before the queued take sends headers without the files' count: the app runs its last copy once
    // after a deploy, and the next open runs the new one — the reader is told just that.
    if (!total) throw err(400, "this copy of Past is out of date. Close the app completely, then open the link again")
    const patches: Record<string, Uint8Array> = {}
    for (const [k, v] of heads) {
      const bytes = typeof v === "string" && HEAD.test(v) ? Buffer.from(v, "base64url") : null
      if (!KEY.test(k) || !bytes || bytes.toString("latin1", 0, 4) !== "DRV1") throw err(400, `bad head ${k}`)
      patches[k] = bytes
    }
    if ((await home(from).given(sid, Object.keys(patches))).length !== heads.length) throw err(403, "not given")
    await boxOf(env, from, handle)
    return Response.json({ take: await home(handle).takeQueue(from, sid, patches, total) })
  } catch (e) { return fail(e) }
}
