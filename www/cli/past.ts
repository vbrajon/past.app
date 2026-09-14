#!/usr/bin/env bun
// past: the drive from a terminal, and the self-host server. `drive.js` under Bun, the page's own code: recover, index + journal, decrypt.
//   past login <origin> <code>   the code from the page: palette › Add a computer. Kept in ~/.config/past, 0600.
//   past ls [path]               folders and files under a path
//   past get <path> [dest]       one file, decrypted here
//   past put <file> [path]       one file, sealed here; a path already taken is replaced (the old one waits in the trash)
//   past rm <path>               a file or a folder, to the trash
//   past mv <from> <to>          a file or a folder; `to` an existing folder = into it
//   past sync <dir>              a local mirror of the drive, decrypted; run again for the changes. What Leaving promises
//   past backup <dir> [prefix]   a local folder into the drive; run again for the new and changed files
//   past import [zip|url…]       Takeout archives into the drive, photos and sidecars first, videos last (--no-videos: not at all).
//                                --plan reads the directories only and says, per zip, what the drive still lacks. No argument: waits for the bookmarklet (`past import --bookmarklet`) clicked on takeout.google.com
//   past mount [dir]             the drive as a local WebDAV volume: Finder, Explorer, Nautilus. macOS mounts it at dir (a temp dir, removed on Ctrl-C).
//                                Whole reads stay in ~/.cache/past, sealed: with the authorizer unreachable the volume still opens, read-only, on what is there
//   past trash [--empty]         what waits in the trash (30 days); --empty deletes it for good
//   past restore <path>          a trashed file back, by its path
//   past share <path> [password] [devices]   a link to a file or a folder, opened by at most `devices` devices; `shares` lists, `unshare <sid>` revokes
//   past logout                  forget the code (revoke it from Devices too)
//   past serve                   the authorizer + the page on this machine: STORE=fs|s3|webdav, DRIVE_ROOT, PORT, ORIGINS, TLS_CERT/TLS_KEY
// The code is a recovery code tied to the passkey that minted it: full access, like an ssh key. Tokens last an hour;
// drive.js re-mints them from the code on 401 (`_deviceCode`), so a long sync never stops.
// `serve` never reaches the hosting layer: what past.app adds (accounts, fleet, signup) is a directory this binary does not know.
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync } from "node:fs"
import { lookup } from "node:dns/promises"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join, resolve, sep } from "node:path"
import { drive } from "../drive.js"
import { createAuthz, PAGE } from "../server/authz"
import { openStore } from "../server/store"

type Entry = { o: string; path: string; size: number; mtime: number; k?: string }
type Share = { op: string; sid: string; key: string; src: { prefix?: string; ids?: string[] }; pw?: boolean; uses?: number; exp?: number }
type State = { entries: Record<string, Entry>; tomb: Record<string, number>; shares: Record<string, Share>; trash: Record<string, Entry & { at: number }>; maintAt: string; version: string }
const HOME = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "past")
const SESSION = join(HOME, "session.json")
// The page's breaker holds every call after a failed one until `online` or a backoff lapses; a command has no later.
// Here a call fails with its own error, now.
drive.paused = () => false

function usage(): never {
  console.error("usage: past login <origin> <code> | ls [path] | get <path> [dest] | put <file> [path] | rm <path> | mv <from> <to> | sync <dir> | backup <dir> [prefix] | mount [dir]\n       past import [zip|url…] [--no-videos] [--plan] | import --bookmarklet | trash [--empty] | restore <path> | share <path> [password] [devices] | shares | unshare <sid> | fsck [--fix] | logout | serve")
  process.exit(2)
}

// Drive paths: `/trip/a.txt`; a leading slash is optional on the command line, a trailing one is dropped.
const drivePath = (p: string) => `/${p.replace(/^\/+|\/+$/g, "")}`

async function serve() {
  const PORT = Number(process.env.PORT ?? 8090)
  const ORIGINS = (process.env.ORIGINS ?? `http://localhost:${PORT},https://localhost,https://drive.localhost`).split(",").map((s) => s.trim())
  const store = openStore()
  const WWW = new URL("../", import.meta.url).pathname
  const MIME: Record<string, string> = {
    html: "text/html; charset=utf-8",
    js: "text/javascript; charset=utf-8",
    css: "text/css; charset=utf-8",
    svg: "image/svg+xml",
    json: "application/json",
    webp: "image/webp",
  }
  async function serveWww(pathname: string) {
    if (PAGE[pathname]) pathname = "/"
    if (pathname.endsWith("/")) pathname += "index.html" // /design/deck/, /design/marketing/
    const rel = decodeURIComponent(pathname.slice(1))
    if (!rel || rel.includes("..") || rel.startsWith("/") || rel.includes("\0")) return null
    const file = Bun.file(`${WWW}${rel}`)
    if (!(await file.exists())) return null
    const ext = rel.split(".").pop() ?? ""
    return new Response(file, { headers: { "content-type": MIME[ext] ?? "application/octet-stream", "cache-control": "no-cache" } })
  }
  const { fetch } = await createAuthz({ store, origins: ORIGINS, serveWww })
  console.log(`authz listening on :${PORT} (rp=${[...new Set(ORIGINS.map((o) => new URL(o).hostname))].join("|")}, store=${store.kind} ${store.label})`)
  Bun.serve({
    port: PORT,
    hostname: "0.0.0.0",
    ...(process.env.TLS_CERT ? { tls: { cert: Bun.file(process.env.TLS_CERT), key: Bun.file(process.env.TLS_KEY!) } } : {}),
    fetch,
  })
}

// The device cache, per drive: the state as last seen and the sealed objects a full read went through. With no
// authorizer to answer, the master key kept at login (sealed under the code, as the server keeps it) opens it:
// listings and reads from what is here, writes refused.
const CACHE = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "past")
let cacheDir = ""
let offline = false
function remember(st: State) {
  mkdirSync(cacheDir, { recursive: true })
  writeFileSync(join(cacheDir, "state.json"), JSON.stringify({ entries: st.entries, tomb: st.tomb, shares: st.shares, trash: st.trash, maintAt: st.maintAt, version: st.version }))
}

async function open(): Promise<State> {
  if (!existsSync(SESSION)) { console.error("not logged in: past login <origin> <code>"); process.exit(1) }
  const { origin, code, envelope } = JSON.parse(readFileSync(SESSION, "utf8"))
  drive.origin = origin
  drive._deviceCode = code
  try { await drive.recover(code) }
  catch (e) {
    if (!(e instanceof Error && "status" in e && e.status === 503) || !envelope) throw e
    drive.mk = await drive.unwrapMK(envelope, new TextEncoder().encode(drive.normalizeCode(code)))
    cacheDir = join(CACHE, await drive.fingerprint())
    if (!existsSync(join(cacheDir, "state.json"))) { console.error(`${origin} does not answer, and nothing is cached here yet`); process.exit(1) }
    offline = true
    console.error(`${origin} does not answer: what this device has, read-only`)
    return JSON.parse(readFileSync(join(cacheDir, "state.json"), "utf8"))
  }
  cacheDir = join(CACHE, await drive.fingerprint())
  const res = await drive.loadDrive()
  // The same rule as the page: compact when the delta grew, at least once a day. Every device keeps the drive healthy.
  const today = new Date().toISOString().slice(0, 10)
  if (!res.hadIndex || res.delta >= 50 || res.maintAt !== today) {
    await drive.compact({ entries: res.entries, tomb: res.tomb, shares: res.shares, trash: res.trash, maintAt: res.maintAt }, res.version).catch(() => {})
  }
  remember(res)
  return res
}

// Sealed bytes of an object: the cache when a whole read landed there, else the store. A whole read is kept on its way
// through (a Range is not); the cached header answers the key with no head read.
const cached = (e: Entry) => { const f = Bun.file(join(cacheDir, "o", e.o)); return f.size === drive.sealedLen(e.size) ? f : null }
const caching = new Set<Promise<void>>() // cache writes in flight: a command waits for them before it exits
async function sealedStream(e: Entry): Promise<ReadableStream<Uint8Array>> {
  const c = cached(e)
  if (c) return c.stream()
  if (offline) throw Object.assign(new Error(`${e.path}: not on this device`), { status: 503 })
  const r = await fetch(await drive.url("GET", `/o/${e.o}`))
  if (!r.ok || !r.body) throw Object.assign(new Error(`GET o/${e.o}: ${r.status}`), { status: 502 })
  const [out, keep] = r.body.tee()
  const part = join(cacheDir, "o", `${e.o}.${crypto.randomUUID()}.part`)
  const write = (async () => {
    mkdirSync(dirname(part), { recursive: true })
    const w = Bun.file(part).writer()
    try { for await (const chunk of keep) w.write(chunk); await w.end(); renameSync(part, join(cacheDir, "o", e.o)) }
    catch { try { await w.end() } catch {} rmSync(part, { force: true }) }
    caching.delete(write)
  })()
  caching.add(write)
  return out
}
async function sealedRange(e: Entry, a: number, b: number): Promise<Uint8Array> {
  const c = cached(e)
  if (c) return new Uint8Array(await c.slice(a, b).arrayBuffer())
  if (offline) throw Object.assign(new Error(`${e.path}: not on this device`), { status: 503 })
  const r = await fetch(await drive.url("GET", `/o/${e.o}`), { headers: { range: `bytes=${a}-${b - 1}` } })
  if (!r.ok) throw Object.assign(new Error(`GET o/${e.o}: ${r.status}`), { status: 502 })
  return new Uint8Array(await r.arrayBuffer())
}

function files(st: State) {
  return Object.values(st.entries).sort((a, b) => a.path.localeCompare(b.path))
}

function pretty(n: number) {
  return n < 1024 ? `${n} B` : n < 1048576 ? `${(n / 1024).toFixed(1)} KB` : n < 1073741824 ? `${(n / 1048576).toFixed(1)} MB` : `${(n / 1073741824).toFixed(2)} GB`
}

const keys = new Map<string, Promise<Uint8Array>>() // o → raw file key, once per object
function rawKey(e: Entry) {
  let p = keys.get(e.o)
  if (!p) {
    const c = cached(e)
    p = e.k ? Promise.resolve(new Uint8Array(Buffer.from(e.k, "base64url"))) : c ? c.slice(0, 64).arrayBuffer().then((h: ArrayBuffer) => drive.unwrapKey(new Uint8Array(h))) : drive.headerKey(`/o/${e.o}`)
    keys.set(e.o, p)
    p.catch(() => keys.delete(e.o))
  }
  return p
}

const FRAME = drive.CHUNK + 16
// Sealed body → plaintext, frame by frame: the last frame is told by count, not by end of stream.
async function decryptStream(body: ReadableStream<Uint8Array>, raw: Uint8Array, size: number) {
  const fk = await crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["decrypt"])
  const chunks = Math.max(1, Math.ceil(size / drive.CHUNK))
  let buf = new Uint8Array(0), i = 0, head = 64
  const dec = (frame: Uint8Array, final: boolean) => crypto.subtle.decrypt({ name: "AES-GCM", iv: drive.nonce(i++, final) }, fk, frame)
  return body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    async transform(chunk, ctl) {
      if (head) { const n = Math.min(head, chunk.length); head -= n; chunk = chunk.subarray(n); if (!chunk.length) return }
      const next = new Uint8Array(buf.length + chunk.length); next.set(buf); next.set(chunk, buf.length); buf = next
      while (i < chunks - 1 && buf.length >= FRAME) { ctl.enqueue(new Uint8Array(await dec(buf.slice(0, FRAME), false))); buf = buf.slice(FRAME) }
    },
    async flush(ctl) { ctl.enqueue(new Uint8Array(await dec(buf, true))) },
  }))
}

// One file to disk, streamed: a `.part` beside it, renamed once every frame verified. A cut download leaves no half file.
async function save(e: Entry, dest: string) {
  const body = await sealedStream(e)
  mkdirSync(dirname(dest), { recursive: true })
  const part = join(dirname(dest), `.${basename(dest)}.part`)
  const w = Bun.file(part).writer()
  try {
    const reader = (await decryptStream(body, await rawKey(e), e.size)).getReader()
    for (let c = await reader.read(); !c.done; c = await reader.read()) w.write(c.value)
    await w.end()
    renameSync(part, dest)
  } catch (err) { try { await w.end() } catch {} rmSync(part, { force: true }); throw err }
  if (e.mtime) utimesSync(dest, new Date(), new Date(e.mtime))
}

// n workers over a list. An item that fails gets one more try after a pause (a dropped connection, a 503 on a busy
// box); a second failure stops the command — the next run resumes from what landed.
async function parallel<T>(list: T[], n: number, fn: (x: T) => Promise<void>) {
  const q = [...list]
  await Promise.all(Array.from({ length: n }, async () => {
    for (let x = q.shift(); x !== undefined; x = q.shift()) {
      try { await fn(x) }
      catch (e) { console.error(`\n${e instanceof Error ? e.message : e}: retrying in 3 s`); await Bun.sleep(3000); await fn(x) }
    }
  }))
}

// Seal a stream to a temp file, PUT it as a fresh object: the `put` record to journal. Sealing before the upload
// gives the store a Content-Length (a WebDAV box refuses chunked bodies) at the cost of the file's size on disk once.
async function putStream(path: string, body: ReadableStream<Uint8Array>) {
  const tmp = join(tmpdir(), `past-${crypto.randomUUID()}`)
  const w = Bun.file(tmp).writer()
  try {
    const { size, key, h } = await drive.sealStream(body, (b: Uint8Array) => { w.write(b) })
    await w.end()
    const r = await drive.xfer("PUT", path, Bun.file(tmp))
    if (!r.ok) throw new Error(`PUT ${path}: ${r.status}`)
    return { size, k: key, h }
  } finally { unlinkSync(tmp) }
}
drive.putStream = putStream // the Takeout engine (apps/import-zip.js) seals through here: a video never sits in RAM
async function upload(body: ReadableStream<Uint8Array>, path: string, mtime: number) {
  const id = drive.randId()
  const { size, k, h } = await putStream(`/o/${id}`, body)
  return { op: "put", id, o: id, path, size, h, mtime, k }
}

// A Takeout archive by URL: the bookmarklet's signed link, read by Range like a local zip. The first request tells
// whether the link works without the session and answers ranges (206): what selective reading depends on.
async function urlZip(url: string, name: string) {
  const r = await fetch(url, { headers: { range: "bytes=0-0" } })
  await r.body?.cancel()
  if (/accounts\.google\.com/.test(r.url)) throw new Error("the link needs the Google session: download the zip in the browser instead")
  if (r.status !== 206) throw new Error(`no Range support (${r.status}): download the zip in the browser instead`)
  const size = Number(r.headers.get("content-range")?.split("/")[1])
  const file = name || r.headers.get("content-disposition")?.match(/filename="?([^";]+)/)?.[1] || new URL(url).pathname.split("/").pop() || "takeout.zip"
  const slice = (a = 0, b = size) => ({
    size: b - a,
    stream: () => new ReadableStream<Uint8Array>({ async start(c) { const s = await fetch(url, { headers: { range: `bytes=${a}-${b - 1}` } }); if (s.status !== 206 || !s.body) { c.error(new Error(`GET ${file}: ${s.status}`)); return } for await (const x of s.body) c.enqueue(x); c.close() } }),
    arrayBuffer: async () => { const s = await fetch(url, { headers: { range: `bytes=${a}-${b - 1}` } }); if (s.status !== 206) throw new Error(`GET ${file}: ${s.status}`); return s.arrayBuffer() },
  })
  return { name: file, size, slice }
}

const VIDEO = /\.(mov|mp4|m4v|avi|3gp|mkv|webm)$/i
// Takeout zips into the drive: local files, or the bookmarklet's links. Photos, sidecars and Drive files first, videos
// last (`--no-videos` leaves them for another run); what the drive has is skipped, so a killed run resumes.
async function importTakeout(zips: { name: string; size: number; slice: (a?: number, b?: number) => unknown }[], { videos, plan: dry }: { videos: boolean; plan: boolean }) {
  const { planTakeout, importTakeout, zipList } = await import("../apps/import-zip.js")
  const plan = await planTakeout(drive, zips)
  const items = plan.items.filter((it: { path: string }) => videos || !VIDEO.test(it.path)).sort((a: { path: string }, b: { path: string }) => Number(VIDEO.test(a.path)) - Number(VIDEO.test(b.path)))
  const skipped = plan.items.length - items.length
  console.error(`${zips.length} zip${zips.length === 1 ? "" : "s"}: ${items.length} to import, ${plan.present} already on the drive${skipped ? `, ${skipped} videos left for later` : ""}`)
  if (dry) { // per zip: media, album links and the sidecar bundle the drive lacks (by path and size, not by content). "done" = nothing left in it
    for (const z of zips) {
      const listed = await zipList(z), key = (e: { name: string; lho: number }) => `${e.lho} ${e.name}`
      const keys = new Set(listed.map(key)), mine = plan.items.filter((it: { e: { name: string; lho: number } }) => keys.has(key(it.e)))
      const media = mine.filter((it: { link?: boolean }) => !it.link), links = mine.length - media.length
      const bundle = plan.bundles.some((b: { blob: unknown }) => b.blob === z)
      const files = listed.filter((e: { name: string }) => !e.name.endsWith("/") && !/\.json$/i.test(e.name)).length
      const what = [media.length && `${media.length} of ${files} files (${pretty(media.reduce((s: number, it: { e: { size: number } }) => s + it.e.size, 0))})`, links && `${links} album links`, bundle && "the sidecar bundle"].filter(Boolean)
      console.log(`${(what.length ? `missing ${what.join(", ")}` : "done").padEnd(64)}  ${z.name}`)
    }
    return
  }
  const r = await importTakeout(drive, plan, { items, onProgress: ({ done, total, bytes, name }: { done: number; total: number; bytes: number; name: string }) => process.stderr.write(`\r${done}/${total} · ${pretty(bytes)} · ${name.split("/").pop()?.slice(0, 40).padEnd(40)}`) })
  console.error(`\n${r.imported} imported · ${pretty(r.bytes)} in ${Math.round(r.seconds)} s${r.restored ? ` · ${r.restored} restored` : ""}${r.same ? ` · ${r.same} same bytes` : ""}${r.linked ? ` · ${r.linked} album links` : ""}${r.bundled ? ` · ${r.bundled} sidecar bundles` : ""}`)
  for (const e of r.errors) console.error(`  ${e}`)
}

// A WebDAV server on the loopback, the drive decrypted on the way through: the OS's own client (Finder, the Windows
// redirector, gvfs) is the explorer. Paths are the drive's paths, folders are what paths imply. Truth stays the
// journal: every listing older than FRESH_MS replays the delta first (one /ls), every write journals before it answers,
// and the records this process wrote are skipped on replay (`mine`), so a `mv` is never applied twice.
// Finder's `._*` and `.DS_Store` live in this process only; a folder made empty lives here until a file lands in it.
// Reads stream (a 4 GB video never sits in memory); a Range asks only for the chunks that cover it.
const FRESH_MS = 2000
const SHADOW = /(^|\/)(\._[^/]*|\.DS_Store|\.Spotlight-V100|\.Trashes|\.metadata_never_index|desktop\.ini|Thumbs\.db)$/
async function mount(dir?: string) {
  const PORT = Number(process.env.PORT ?? 8091)
  const st = await open()
  const dirs = new Map<string, number>() // empty folders: path → created at
  const shadow = new Map<string, Uint8Array>()
  const locks = new Map<string, string>()
  const mine = new Set<string>()
  let at = Date.now(), inflight: Promise<void> | null = null, writes: Promise<unknown> = Promise.resolve()
  // Journal records in order, applied here as they land; `fresh` waits for them so a key is in `mine` before any listing.
  const journal = (rec: Record<string, unknown>) => {
    const run = async () => { mine.add(await drive.journal(rec)); drive.apply(st, rec, Date.now()) }
    const p = writes.then(run, run)
    writes = p.catch(() => {})
    return p
  }
  const fresh = () => {
    if (offline || Date.now() - at < FRESH_MS) return inflight ?? Promise.resolve()
    return inflight ??= (async () => {
      await writes
      try {
        const delta = await drive.journalSince(st.version)
        for (const [k, rec] of delta) {
          if (!mine.delete(k)) drive.apply(st, rec, Number(k.split("-")[0]) || 0)
          st.version = k
        }
        if (delta.length) remember(st)
      } catch (e) { console.error(`sync: ${e instanceof Error ? e.message : e}`) } finally { at = Date.now(); inflight = null }
    })()
  }

  const isDir = (p: string) => p === "" || dirs.has(p) || Object.values(st.entries).some((e) => e.path.startsWith(p + "/"))
  const byPath = (p: string) => Object.values(st.entries).find((e) => e.path === p)
  const under = (p: string) => Object.entries(st.entries).filter(([, e]) => e.path === p || e.path.startsWith(p + "/"))
  // Direct children of a folder ("" = root): files, and sub-folders with their deepest mtime (Finder drops its cache on it).
  const children = (d: string) => {
    const pre = d + "/", out: Entry[] = [], sub = new Map<string, number>()
    for (const e of Object.values(st.entries)) {
      if (!e.path.startsWith(pre)) continue
      const rest = e.path.slice(pre.length), i = rest.indexOf("/")
      if (i < 0) out.push(e); else { const n = rest.slice(0, i); sub.set(n, Math.max(sub.get(n) ?? 0, e.mtime || 0)) }
    }
    for (const [p, t] of dirs) if (p.startsWith(pre) && !p.slice(pre.length).includes("/")) sub.set(p.slice(pre.length), sub.get(p.slice(pre.length)) ?? t)
    for (const [p, b] of shadow) if (p.startsWith(pre) && !p.slice(pre.length).includes("/")) out.push({ o: "", path: p, size: b.length, mtime: Date.now() })
    return { files: out, sub }
  }
  const mtimeOf = (d: string) => Math.max(dirs.get(d) ?? 0, ...under(d).map(([, e]) => e.mtime || 0)) || Date.now()

  const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
  const href = (p: string, dir: boolean) => (p ? p.split("/").map(encodeURIComponent).join("/") : "") + (dir ? "/" : "")
  const response = (p: string, dir: boolean, size: number, mtime: number, etag = "") => {
    const name = p.split("/").pop() || "Past"
    const iso = new Date(mtime).toISOString(), http = new Date(mtime).toUTCString()
    const kind = dir
      ? `<D:resourcetype><D:collection/></D:resourcetype>`
      : `<D:resourcetype/><D:getcontentlength>${size}</D:getcontentlength><D:getcontenttype>${Bun.file(name).type.split(";")[0] || "application/octet-stream"}</D:getcontenttype><D:getetag>"${etag}"</D:getetag>`
    return `<D:response><D:href>${href(p, dir)}</D:href><D:propstat><D:prop><D:displayname>${esc(name)}</D:displayname>${kind}<D:creationdate>${iso}</D:creationdate><D:getlastmodified>${http}</D:getlastmodified><D:supportedlock><D:lockentry><D:lockscope><D:exclusive/></D:lockscope><D:locktype><D:write/></D:locktype></D:lockentry></D:supportedlock></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>`
  }
  const multistatus = (body: string, status = 207) => new Response(`<?xml version="1.0" encoding="utf-8"?><D:multistatus xmlns:D="DAV:">${body}</D:multistatus>`, { status, headers: { "content-type": "application/xml; charset=utf-8" } })
  const fileResponse = (e: Entry) => response(e.path, false, e.size, e.mtime || 0, e.o || String(e.size))
  const dirResponse = (p: string) => response(p, true, 0, mtimeOf(p))

  const pathOf = (u: string) => {
    const p = decodeURIComponent(new URL(u).pathname).replace(/\/+$/, "")
    if (p.split("/").some((s) => s === "." || s === "..") || p.includes("\0")) throw Object.assign(new Error("bad path"), { status: 400 })
    return p
  }
  const headers = (e: Entry, extra: Record<string, string> = {}) => ({
    "content-type": Bun.file(e.path).type.split(";")[0] || "application/octet-stream",
    "last-modified": new Date(e.mtime || 0).toUTCString(),
    etag: `"${e.o || e.size}"`,
    "accept-ranges": "bytes",
    ...extra,
  })

  async function handle(req: Request): Promise<Response> {
    const method = req.method, path = pathOf(req.url)
    if (method === "OPTIONS") return new Response(null, { status: 200, headers: { dav: "1, 2", "ms-author-via": "DAV", allow: "OPTIONS, GET, HEAD, PUT, DELETE, PROPFIND, PROPPATCH, MKCOL, COPY, MOVE, LOCK, UNLOCK" } })
    if (method === "LOCK") {
      const token = locks.get(path) ?? `opaquelocktoken:${crypto.randomUUID()}`
      locks.set(path, token)
      const body = `<?xml version="1.0" encoding="utf-8"?><D:prop xmlns:D="DAV:"><D:lockdiscovery><D:activelock><D:locktype><D:write/></D:locktype><D:lockscope><D:exclusive/></D:lockscope><D:depth>0</D:depth><D:timeout>Second-3600</D:timeout><D:locktoken><D:href>${token}</D:href></D:locktoken><D:lockroot><D:href>${href(path, false)}</D:href></D:lockroot></D:activelock></D:lockdiscovery></D:prop>`
      return new Response(body, { status: 200, headers: { "content-type": "application/xml; charset=utf-8", "lock-token": `<${token}>` } })
    }
    if (method === "UNLOCK") { locks.delete(path); return new Response(null, { status: 204 }) }
    if (offline && !/^(GET|HEAD|PROPFIND)$/.test(method)) return new Response(null, { status: 503 })
    if (method !== "PUT" && method !== "MKCOL") await fresh()
    const sh = shadow.get(path)

    if (method === "PROPFIND") {
      const depth = req.headers.get("depth") ?? "1"
      if (sh) return multistatus(response(path, false, sh.length, Date.now(), String(sh.length)))
      const e = byPath(path)
      if (e) return multistatus(fileResponse(e))
      if (!isDir(path)) return new Response(null, { status: 404 })
      let body = dirResponse(path)
      if (depth !== "0") {
        const { files, sub } = children(path)
        for (const [n, t] of sub) body += response(`${path}/${n}`, true, 0, t)
        for (const f of files) body += fileResponse(f)
      }
      return multistatus(body)
    }
    if (method === "PROPPATCH") { // Finder sets dates it then reads back; the drive keeps the journal's mtime
      const names = [...(await req.text()).matchAll(/<(?:[\w-]+:)?([\w-]+)[^>]*\/?>/g)].map((m) => m[1]).filter((n) => !/^(propertyupdate|set|remove|prop)$/.test(n))
      const props = [...new Set(names)].map((n) => `<${n} xmlns=""/>`).join("")
      return multistatus(`<D:response><D:href>${href(path, false)}</D:href><D:propstat><D:prop>${props}</D:prop><D:status>HTTP/1.1 403 Forbidden</D:status></D:propstat></D:response>`)
    }
    if (method === "GET" || method === "HEAD") {
      if (sh) return new Response(method === "HEAD" ? null : sh, { headers: { "content-type": "application/octet-stream", "content-length": String(sh.length) } })
      const e = byPath(path)
      if (!e) return new Response(null, { status: isDir(path) ? 405 : 404 })
      const range = req.headers.get("range")?.match(/^bytes=(\d+)-(\d*)$/)
      if (method === "HEAD") return new Response(null, { headers: headers(e, { "content-length": String(e.size) }) })
      const raw = await rawKey(e)
      if (range) {
        const from = Number(range[1]), to = range[2] ? Math.min(Number(range[2]) + 1, e.size) : e.size
        if (from >= e.size) return new Response(null, { status: 416, headers: { "content-range": `bytes */${e.size}` } })
        const plain = await drive.decryptRange(raw, drive.sealedLen(e.size), from, to, (a: number, b: number) => sealedRange(e, a, b))
        return new Response(plain, { status: 206, headers: headers(e, { "content-length": String(plain.length), "content-range": `bytes ${from}-${from + plain.length - 1}/${e.size}` }) })
      }
      return new Response(await decryptStream(await sealedStream(e), raw, e.size), { headers: headers(e, { "content-length": String(e.size) }) })
    }
    if (method === "PUT") {
      if (!path || isDir(path)) return new Response(null, { status: 405 })
      if (SHADOW.test(path)) { shadow.set(path, new Uint8Array(await req.arrayBuffer())); return new Response(null, { status: 201 }) }
      const existed = !!byPath(path)
      await journal(await upload(req.body ?? new Blob([]).stream(), path, Date.now()))
      return new Response(null, { status: existed ? 204 : 201 })
    }
    if (method === "MKCOL") {
      if (!path || byPath(path) || isDir(path)) return new Response(null, { status: 405 })
      if (!isDir(dirname(path) === "/" ? "" : dirname(path))) return new Response(null, { status: 409 })
      dirs.set(path, Date.now())
      return new Response(null, { status: 201 })
    }
    if (method === "DELETE") {
      if (shadow.delete(path)) return new Response(null, { status: 204 })
      const ids = under(path).map(([id]) => id)
      const had = ids.length || dirs.has(path)
      for (const p of [...dirs.keys()]) if (p === path || p.startsWith(path + "/")) dirs.delete(p)
      for (const p of [...shadow.keys()]) if (p.startsWith(path + "/")) shadow.delete(p)
      if (ids.length) await journal({ op: "rm", ids })
      return new Response(null, { status: had ? 204 : 404 })
    }
    if (method === "MOVE" || method === "COPY") {
      const dest = req.headers.get("destination")
      if (!dest) return new Response(null, { status: 400 })
      const to = pathOf(dest)
      const overwrite = req.headers.get("overwrite") !== "F"
      const src = under(path), srcDir = isDir(path) && !byPath(path)
      if (!src.length && !dirs.has(path) && !shadow.has(path)) return new Response(null, { status: 404 })
      const target = under(to).filter(([, e]) => e.path === to).map(([id]) => id), targetDir = isDir(to)
      if ((target.length || targetDir || shadow.has(to)) && !overwrite) return new Response(null, { status: 412 })
      if (shadow.has(path)) { shadow.set(to, shadow.get(path)!); if (method === "MOVE") shadow.delete(path); return new Response(null, { status: 201 }) }
      if (target.length) await journal({ op: "rm", ids: target })
      if (method === "MOVE") {
        if (src.length) await journal({ op: "mv", from: path, to })
        for (const [p, t] of [...dirs]) if (p === path || p.startsWith(path + "/")) { dirs.delete(p); dirs.set(to + p.slice(path.length), t) }
      } else {
        for (const [, e] of src) await journal(drive.linkRec(e, to + e.path.slice(path.length)))
        if (srcDir && !src.length) dirs.set(to, Date.now())
      }
      return new Response(null, { status: target.length || targetDir ? 204 : 201 })
    }
    return new Response(null, { status: 405 })
  }

  const server = Bun.serve({
    port: PORT, hostname: "127.0.0.1", idleTimeout: 255, maxRequestBodySize: Number.MAX_SAFE_INTEGER,
    async fetch(req) {
      try { return await handle(req) }
      catch (e) { console.error(`${req.method} ${new URL(req.url).pathname}: ${e instanceof Error ? e.message : e}`); return new Response(null, { status: e instanceof Error && "status" in e && typeof e.status === "number" ? e.status : 500 }) }
    },
  })
  const origin = `http://127.0.0.1:${server.port}/`
  console.log(`${Object.keys(st.entries).length} files at ${origin}${offline ? " (offline: what is cached here, read-only)" : ""}`)
  if (process.platform === "darwin") { // mount_webdav talks to this very server: spawn, never spawnSync
    // Finder names the sidebar Location after the URL's host. `Past` alone needs `127.0.0.1 Past` in /etc/hosts;
    // `Past.localhost` resolves on its own (macOS answers *.localhost with the loopback).
    const host = await lookup("Past").then(() => "Past", () => "Past.localhost")
    if (host !== "Past") console.log("Finder shows the volume as Past.localhost; for `Past`: echo '127.0.0.1 Past' | sudo tee -a /etc/hosts")
    // /Volumes needs root on recent macOS; the mount point is a detail (Finder reaches the volume through the server),
    // so it lives in the user's temp dir and goes away with the mount when this process made it.
    const at = dir ?? join(tmpdir(), "Past")
    const made = !existsSync(at)
    mkdirSync(at, { recursive: true })
    const gone = () => { if (made) try { rmdirSync(at) } catch {} }
    const m = Bun.spawn(["mount_webdav", "-S", "-v", "Past", `http://${host}:${server.port}/`, at], { stderr: "pipe" })
    if (await m.exited) { console.error(`mount_webdav: ${(await new Response(m.stderr).text()).trim() || m.exitCode}`); gone(); process.exit(1) }
    console.log(`mounted at ${at} — Ctrl-C unmounts`)
    const bye = async () => { await Bun.spawn(["diskutil", "unmount", at]).exited; gone(); process.exit(0) }
    process.on("SIGINT", bye); process.on("SIGTERM", bye)
  } else {
    console.log(process.platform === "win32" ? `Explorer: net use * ${origin}` : `Files: dav://127.0.0.1:${server.port}/`)
  }
}

const [cmd, ...args] = process.argv.slice(2)
switch (cmd) {
  case "login": {
    const [origin, code] = args
    if (!origin || !code) usage()
    drive.origin = origin.replace(/\/$/, "")
    await drive.recover(code) // a bad code or origin fails here, nothing is kept
    const material = new TextEncoder().encode(drive.normalizeCode(code))
    mkdirSync(HOME, { recursive: true })
    writeFileSync(SESSION, JSON.stringify({ origin: drive.origin, code: drive.normalizeCode(code), envelope: await drive.sealMK(material) }))
    chmodSync(SESSION, 0o600)
    console.log(`logged in to ${drive.origin}`)
    break
  }
  case "logout": {
    if (existsSync(SESSION)) {
      const { code, envelope } = JSON.parse(readFileSync(SESSION, "utf8"))
      if (envelope) { // the cache is this drive's: sealed, but gone with the session
        drive.mk = await drive.unwrapMK(envelope, new TextEncoder().encode(code))
        rmSync(join(CACHE, await drive.fingerprint()), { recursive: true, force: true })
      }
      unlinkSync(SESSION)
    }
    console.log("logged out; revoke the code from Devices on the page")
    break
  }
  case "ls": {
    const at = drivePath(args[0] ?? "").replace(/^\/$/, "") // root: ""
    const entries = files(await open())
    const folders = new Set<string>()
    const list: Entry[] = []
    for (const e of entries) {
      if (!e.path.startsWith(at + "/")) continue
      const rest = e.path.slice(at.length + 1)
      const i = rest.indexOf("/")
      if (i < 0) list.push(e); else folders.add(rest.slice(0, i))
    }
    for (const f of [...folders].sort()) console.log(`${"".padStart(10)}  ${f}/`)
    for (const e of list) console.log(`${pretty(e.size).padStart(10)}  ${e.path.slice(at.length + 1)}`)
    break
  }
  // An entry whose object is missing: an upload cut short before the page wrote its bytes and its
  // record in that order (fixed since). Nothing in the app can see it, and a listing of o/ is no
  // help either — a WebDAV store walks it Depth 1, folder by folder, and the multipart `.p/` dirs
  // turn that into thousands of round trips. So ask each object for its first byte instead:
  // signatures minted 512 at a time, 16 probes in flight.
  case "fsck": {
    const st = await open()
    const all = Object.entries(st.entries)
    const ghosts: [string, Entry][] = []
    let done = 0
    for (let at = 0; at < all.length; at += 512) {
      const slice = all.slice(at, at + 512)
      await Promise.all(slice.map(([, e]) => drive.url("GET", `/o/${e.o}`))) // one POST /sign for the slice
      await parallel(slice, 16, async (x) => {
        const r = await fetch(await drive.url("GET", `/o/${x[1].o}`), { headers: { range: "bytes=0-0" } }).catch(() => null)
        if (r?.status === 404) ghosts.push(x)
        if (++done % 250 === 0) process.stderr.write(`\r ${done}/${all.length} objects probed  `)
      })
    }
    process.stderr.write("\r")
    console.log(`${all.length} entries, ${ghosts.length} with no bytes`)
    for (const [, e] of ghosts) console.log(`${pretty(e.size).padStart(10)}  ${e.path}`)
    if (!ghosts.length || !args.includes("--fix")) { if (ghosts.length) console.log("\npast fsck --fix moves them to the trash (restorable for 30 days)"); break }
    await drive.journal({ op: "rm", ids: ghosts.map(([id]) => id) })
    console.log(`\n${ghosts.length} entries moved to the trash`)
    break
  }
  case "get": {
    const [p, dest] = args
    const path = drivePath(p ?? usage())
    const e = files(await open()).find((x) => x.path === path)
    if (!e) { console.error(`no such file: ${path}`); process.exit(1) }
    await save(e, dest ?? basename(path))
    break
  }
  case "put": {
    const [file, to] = args
    if (!file) usage()
    const path = drivePath(to ?? basename(file))
    const st = await open()
    const existed = Object.values(st.entries).some((e) => e.path === path)
    const rec = await upload(Bun.file(file).stream(), path, Math.round(statSync(file).mtimeMs))
    await drive.journal(rec)
    console.log(`${pretty(rec.size).padStart(10)}  ${path}${existed ? " (replaced; the old one is in the trash)" : ""}`)
    break
  }
  case "rm": {
    const path = drivePath(args[0] ?? usage())
    const st = await open()
    const ids = Object.entries(st.entries).filter(([, e]) => e.path === path || e.path.startsWith(path + "/")).map(([id]) => id)
    if (!ids.length) { console.error(`no such file or folder: ${path}`); process.exit(1) }
    await drive.journal({ op: "rm", ids })
    console.log(`${ids.length} ${ids.length === 1 ? "file" : "files"} moved to the trash (restorable for 30 days)`)
    break
  }
  case "mv": {
    const from = drivePath(args[0] ?? usage())
    let to = drivePath(args[1] ?? usage())
    const all = Object.values((await open()).entries)
    if (!all.some((e) => e.path === from || e.path.startsWith(from + "/"))) { console.error(`no such file or folder: ${from}`); process.exit(1) }
    if (all.some((e) => e.path.startsWith(to + "/")) && !all.some((e) => e.path === to)) to = `${to}/${basename(from)}` // mv a dir/ → dir/a
    if (all.some((e) => e.path === to || e.path.startsWith(to + "/"))) { console.error(`already there: ${to}`); process.exit(1) }
    await drive.journal({ op: "mv", from, to })
    console.log(`${from} → ${to}`)
    break
  }
  // A local mirror of the drive. `.past/sync.json` remembers which object each file came from: a file is fetched again
  // only when its object changed (same size, other bytes, still another `o`), a moved object is renamed, and only files
  // this command wrote are ever removed. Strangers and local edits are left alone: a copy, not a two-way sync.
  case "sync": {
    const dir = args[0] ?? usage()
    const st = await open()
    const file = join(dir, ".past", "sync.json")
    const state: { origin: string; files: Record<string, string> } = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { origin: drive.origin, files: {} }
    if (state.origin !== drive.origin) { console.error(`${dir} mirrors ${state.origin}, not ${drive.origin}`); process.exit(1) }
    const flush = () => { mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, JSON.stringify(state)) }
    const want = files(st)
    const named = new Set(want.map((e) => e.path))
    const stale = new Map<string, string>() // o → a local path the drive no longer names
    for (const [path, o] of Object.entries(state.files)) if (!named.has(path)) { delete state.files[path]; stale.set(o, path) }
    const prune = (path: string) => { for (let d = dirname(join(dir, path)); d !== dir; d = dirname(d)) { try { rmdirSync(d) } catch { return } } }
    const todo = want.filter((e) => state.files[e.path] !== e.o || !existsSync(join(dir, e.path)))
    const total = todo.reduce((s, e) => s + e.size, 0)
    let n = 0, bytes = 0, moved = 0
    await parallel(todo, 4, async (e) => {
      const from = stale.get(e.o)
      if (from && existsSync(join(dir, from))) { stale.delete(e.o); mkdirSync(dirname(join(dir, e.path)), { recursive: true }); renameSync(join(dir, from), join(dir, e.path)); prune(from); moved++ }
      else { await save(e, join(dir, e.path)); n++; bytes += e.size; process.stderr.write(`\r${n} files · ${pretty(bytes)} of ${pretty(total)}   `) }
      state.files[e.path] = e.o
      if ((n + moved) % 100 === 0) flush()
    })
    let gone = 0
    for (const path of stale.values()) { rmSync(join(dir, path), { force: true }); prune(path); gone++ }
    flush()
    console.error(`${n ? "\n" : ""}${n} fetched, ${moved} moved, ${gone} removed, ${want.length - n - moved} unchanged: ${dir}`)
    break
  }
  // A local folder into the drive, under a prefix (the folder's name by default): a file is uploaded when the drive has
  // no entry at its path or one of another size or mtime. Nothing is deleted on either side: what SYNC-01 does for a phone.
  case "backup": {
    const dir = args[0] ?? usage()
    const prefix = drivePath(args[1] ?? basename(resolve(dir)))
    const byPath: Record<string, Entry> = Object.fromEntries(Object.values((await open()).entries).map((e) => [e.path, e]))
    const todo: { file: string; path: string; size: number; mtime: number }[] = []
    let same = 0
    for (const rel of new Bun.Glob("**").scanSync({ cwd: dir, onlyFiles: true, dot: true })) {
      const path = `${prefix}/${rel.split(sep).join("/")}`
      if (path.startsWith(`${prefix}/.past/`) || SHADOW.test(path) || path.endsWith(".part")) continue
      const s = statSync(join(dir, rel))
      const e = byPath[path]
      if (e && e.size === s.size && Math.abs(e.mtime - s.mtimeMs) < 1000) { same++; continue }
      todo.push({ file: join(dir, rel), path, size: s.size, mtime: Math.round(s.mtimeMs) })
    }
    const total = todo.reduce((s, t) => s + t.size, 0)
    let n = 0, bytes = 0
    await parallel(todo, 4, async (t) => {
      await drive.journal(await upload(Bun.file(t.file).stream(), t.path, t.mtime))
      n++; bytes += t.size
      process.stderr.write(`\r${n} files · ${pretty(bytes)} of ${pretty(total)}   `)
    })
    console.error(`${n ? "\n" : ""}${n} backed up to ${prefix}, ${same} already there`)
    break
  }
  case "trash": {
    const st = await open()
    const items = Object.entries(st.trash).sort(([, a], [, b]) => b.at - a.at)
    if (!items.length) { console.log("the trash is empty"); break }
    if (args.includes("--empty")) { await drive.purge(st, items.map(([id]) => id)); console.log(`${items.length} ${items.length === 1 ? "file" : "files"} gone for good`); break }
    for (const [, t] of items) console.log(`${pretty(t.size).padStart(10)}  ${t.path}  (${new Date(t.at).toISOString().slice(0, 16).replace("T", " ")})`)
    break
  }
  // Restore = a put with the trashed id and fields, like the page: a live file at that path yields to the trash.
  case "restore": {
    const path = drivePath(args[0] ?? usage())
    const st = await open()
    const hit = Object.entries(st.trash).filter(([, t]) => t.path === path).sort(([, a], [, b]) => b.at - a.at)[0]
    if (!hit) { console.error(`not in the trash: ${path}`); process.exit(1) }
    const [id, { at: _at, ...t }] = hit
    await drive.journal({ op: "put", id, ...t })
    console.log(`${pretty(t.size).padStart(10)}  ${path}`)
    break
  }
  // A link to a file or a folder: the reader needs the URL (its key rides the fragment) and, if set, the password.
  // `devices`: how many distinct devices may open it ("" or 0 = any); the authorizer counts them by ip+ua.
  case "share": {
    const path = drivePath(args[0] ?? usage())
    const devices = Number(args[2] ?? 0)
    if (!Number.isInteger(devices) || devices < 0) usage()
    const st = await open()
    const file = Object.entries(st.entries).find(([, e]) => e.path === path)
    const src = file ? { ids: [file[0]] } : Object.values(st.entries).some((e) => e.path.startsWith(path + "/")) ? { prefix: path } : null
    if (!src) { console.error(`no such file or folder: ${path}`); process.exit(1) }
    const rec = await drive.share(src, { password: args[1] ?? "", uses: devices || null }, st.entries)
    console.log(`${drive.origin}/s/${rec.sid}#${rec.key}`)
    break
  }
  case "shares": {
    const st = await open()
    const list = Object.values(st.shares).filter((s) => s.op === "share")
    if (!list.length) { console.log("no links"); break }
    for (const s of list) console.log(`${s.sid}  ${s.src.prefix ?? `${s.src.ids?.length ?? 0} file${s.src.ids?.length === 1 ? "" : "s"}`}${s.pw ? "  (password)" : ""}${s.uses ? `  (${s.uses} device${s.uses === 1 ? "" : "s"})` : ""}${s.exp ? `  until ${new Date(s.exp).toISOString().slice(0, 10)}` : ""}  ${drive.origin}/s/${s.sid}#${s.key}`)
    break
  }
  case "unshare": {
    const sid = args[0] ?? usage()
    const st = await open()
    if (st.shares[sid]?.op !== "share") { console.error(`no such link: ${sid}`); process.exit(1) }
    await drive.unshare(sid)
    console.log(`${sid} revoked`)
    break
  }
  // past import <zip|url>… [--no-videos]     Takeout archives, local or by link
  // past import [--no-videos]                waits for the bookmarklet's links on 127.0.0.1:18092, then imports them
  // past import --bookmarklet                the bookmarklet, as a javascript: URL to keep as a bookmark
  case "import": {
    if (args.includes("--bookmarklet")) {
      const src = new Bun.Transpiler({ loader: "js", minifyWhitespace: true }).transformSync(readFileSync(new URL("./takeout.js", import.meta.url), "utf8"))
      console.log(`javascript:${encodeURIComponent(src.trim())}`)
      break
    }
    const opts = { videos: !args.includes("--no-videos"), plan: args.includes("--plan") }
    const srcs = args.filter((a) => !a.startsWith("--"))
    await open()
    if (srcs.length) {
      await importTakeout(await Promise.all(srcs.map((s) => /^https?:\/\//.test(s) ? urlZip(s, "") : Bun.file(s))), opts)
      break
    }
    // The bookmarklet posts from https://takeout.google.com to this loopback: CORS plus the private-network preflight.
    const cors = { "access-control-allow-origin": "https://takeout.google.com", "access-control-allow-methods": "POST", "access-control-allow-private-network": "true" }
    const { promise, resolve } = Promise.withResolvers<{ url: string }[]>()
    const server = Bun.serve({
      port: 18092, hostname: "127.0.0.1",
      async fetch(req) {
        if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors })
        if (req.method !== "POST") return new Response(null, { status: 405, headers: cors })
        resolve(await req.json())
        return new Response("ok", { headers: cors })
      },
    })
    console.error("waiting for the bookmarklet on http://127.0.0.1:18092 (past import --bookmarklet prints it): open your export on takeout.google.com and click it")
    const links = await promise
    server.stop()
    console.error(`${links.length} link${links.length === 1 ? "" : "s"} received`)
    const zips = []
    for (const l of links) {
      try { zips.push(await urlZip(l.url, "")) }
      catch (e) { console.error(`${l.url.slice(0, 60)}: ${e instanceof Error ? e.message : e}`) }
    }
    if (zips.length) await importTakeout(zips, opts)
    break
  }
  case "mount": await mount(args[0]); break
  case "serve": await serve(); break
  default: usage()
}
await Promise.all(caching)
