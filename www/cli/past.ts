// past: the drive from a terminal, and the self-host server. `drive.js` under Bun, the page's own code: recover, index + journal, decrypt.
//   past login <origin> <code>   the code from the page: palette › Add a computer. Kept in ~/.config/past, 0600.
//   past ls [path]               folders and files under a path
//   past get <path> [dest]       one file, decrypted here
//   past put <file> [path]       one file, sealed here; a path already taken is replaced (the old one waits in the trash)
//   past rm <path>               a file or a folder, to the trash
//   past mv <from> <to>          a file or a folder; `to` an existing folder = into it
//   past sync <dir>              a local mirror of the drive, decrypted; run again for the changes. What Leaving promises
//   past backup <dir> [prefix]   a local folder into the drive; run again for the new and changed files
//   past import                  the export itself, read from Google by range: nothing lands on disk. Past's own window (any Chromium, any OS) —
//                                sign in, click Download once, it closes itself, the pair is kept sealed. `import chrome [profile]` (brave, edge,
//                                chromium): that browser's own cookies and download history instead. Thumbnails are made here (sips on a Mac,
//                                ffmpeg elsewhere) as the bytes go by, and for whatever the drive holds without one. --url <link> when a history cannot be read; --session <file> for
//                                cookies taken elsewhere ({ url, jar }). Files first, then photos newest year first, then videos (--no-videos: not at all).
//   past import <zip…>           Takeout archives already on this disk into the drive; --plan says, per zip, what the drive still lacks.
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
import { accessSync, chmodSync, closeSync, constants, createReadStream, existsSync, mkdirSync, mkdtempSync, openAsBlob, openSync, readFileSync, readSync, readdirSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync, utimesSync, writeFileSync, writeSync } from "node:fs"
import { lookup } from "node:dns/promises"
import { homedir, hostname, tmpdir } from "node:os"
import { createDecipheriv, createHash, pbkdf2Sync } from "node:crypto"
import { spawn, spawnSync } from "node:child_process"
import { Readable } from "node:stream"
import { setTimeout as sleep } from "node:timers/promises"
import { basename, delimiter, dirname, join, relative, resolve, sep } from "node:path"
import { drive } from "../drive.js"
import { createAuthz, isPage } from "../server/authz.ts"
import { serve as listen } from "../server/http.ts"
import { openStore } from "../server/store.ts"

type Entry = { o: string; path: string; size: number; mtime: number; k?: string }
type Share = { op: string; sid: string; key: string; src: { prefix?: string; ids?: string[] }; pw?: boolean; uses?: number; exp?: number }
type Device = { model?: string; cred?: string; name?: string; seen: number }
type State = { entries: Record<string, Entry>; tomb: Record<string, number>; shares: Record<string, Share>; trash: Record<string, Entry & { at: number }>; devices: Record<string, Device>; maintAt: string; version: string }
const HOME = join(process.env.XDG_CONFIG_HOME ?? join(homedir(), ".config"), "past")
const SESSION = join(HOME, "session.json")
// The page's breaker holds every call after a failed one until `online` or a backoff lapses; a command has no later.
// Here a call fails with its own error, now.
drive.paused = () => false

// Files, the Node way (Bun runs the same): a sink writes chunks as they come and closes on end — synchronous writes,
// nothing piles up in RAM; a stream reads a file; `which` finds a binary on PATH; `run` waits for a command's exit.
function sink(path: string) {
  const fd = openSync(path, "w")
  return { write: (b: Uint8Array) => { writeSync(fd, b) }, end: async () => { closeSync(fd) } }
}
const fileStream = (p: string) => Readable.toWeb(createReadStream(p))
const onPath = (bin: string) => (process.env.PATH ?? "").split(delimiter).map((d) => join(d, bin)).find((p) => { try { accessSync(p, constants.X_OK); return statSync(p).isFile() } catch { return false } })
const run = (cmd: string[]) => {
  const { promise, resolve } = Promise.withResolvers<boolean>()
  spawn(cmd[0]!, cmd.slice(1), { stdio: "ignore" }).on("exit", (code) => resolve(code === 0)).on("error", () => resolve(false))
  return promise
}
const MIME: Record<string, string> = {
  html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", json: "application/json", txt: "text/plain; charset=utf-8", md: "text/markdown; charset=utf-8",
  svg: "image/svg+xml", webp: "image/webp", jpg: "image/jpeg", jpeg: "image/jpeg", png: "image/png", gif: "image/gif", heic: "image/heic", heif: "image/heif",
  mp4: "video/mp4", m4v: "video/x-m4v", mov: "video/quicktime", mp3: "audio/mpeg", m4a: "audio/mp4", pdf: "application/pdf", zip: "application/zip",
}
const mimeOf = (name: string) => MIME[name.split(".").pop()!.toLowerCase()] ?? "application/octet-stream"

function usage(): never {
  console.error("usage: past login <origin> <code> | ls [path] | get <path> [dest] | put <file> [path] | rm <path> | mv <from> <to> | sync <dir> | backup <dir> [prefix] | mount [dir]\n       past import [browser [profile] | zip…] [--no-videos] [--plan] [--url <link>] [--session <file>] | trash [--empty] | restore <path> | share <path> [password] [devices] | shares | unshare <sid> | fsck [--fix] | logout | serve")
  process.exit(2)
}

// Status is not data. Every command's answer goes to stdout to be read by a pipe or a file, and the running
// commentary of a long import goes there too, so a terminal does not paint it red as if it were trouble. Under
// `--plan`, whose answer *is* a report on stdout, the commentary steps aside to stderr and leaves the report alone.
let planMode = false
const say = (line: string) => (planMode ? console.error(line) : console.log(line))

// Drive paths: `/trip/a.txt`; a leading slash is optional on the command line, a trailing one is dropped.
const drivePath = (p: string) => `/${p.replace(/^\/+|\/+$/g, "")}`

async function serve() {
  const PORT = Number(process.env.PORT ?? 8090)
  const store = await openStore()
  // PORT=0: the OS picks, and the default origin names the port it picked — a passkey's origin carries it. The server
  // listens before the authorizer exists; a request that early waits for it.
  const authz = Promise.withResolvers<(req: Request) => Promise<Response>>()
  const server = await listen({ port: PORT, hostname: "0.0.0.0", tls: process.env.TLS_CERT ? { cert: process.env.TLS_CERT, key: process.env.TLS_KEY! } : undefined, fetch: async (req) => (await authz.promise)(req) })
  const ORIGINS = (process.env.ORIGINS ?? `http://localhost:${server.port},https://localhost,https://drive.localhost`).split(",").map((s) => s.trim())
  const WWW = new URL("../", import.meta.url).pathname
  // What a browser may fetch from this server: the app, its modules, and the design surfaces. Everything else under
  // www/ (code, tests, config, anything local and untracked) stays on the disk; the hosted copy has .assetsignore.
  const PUBLIC = /^(index\.html|version\.json|icon\.svg|app\.(js|css)|drive\.js|sw\.js|apps\/(?:[\w-]+\/)?[\w-]+\.js|design\/(deck|board|marketing)\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*)$/
  async function serveWww(pathname: string) {
    // A public file on the disk first (/design/deck/ is its index.html); what is left and reads as a page is the app's.
    let rel = decodeURIComponent((pathname.endsWith("/") ? pathname + "index.html" : pathname).slice(1))
    if (!PUBLIC.test(rel) || !existsSync(`${WWW}${rel}`)) {
      if (!isPage(pathname)) return null
      rel = "index.html"
    }
    return new Response(fileStream(`${WWW}${rel}`), { headers: { "content-type": mimeOf(rel), "content-length": String(statSync(`${WWW}${rel}`).size), "cache-control": "no-cache" } })
  }
  authz.resolve((await createAuthz({ store, origins: ORIGINS, serveWww })).fetch)
  console.log(`authz listening on :${server.port} (rp=${[...new Set(ORIGINS.map((o) => new URL(o).hostname))].join("|")}, store=${store.kind} ${store.label})`)
}

// The device cache, per drive: the state as last seen and the sealed objects a full read went through, every file
// a DRV1 object under the master key, so the disk holds ciphertext like the page's caches. With no authorizer to
// answer, the master key kept at login (sealed under the code, as the server keeps it) opens it: listings and reads
// from what is here, writes refused.
const CACHE = join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "past")
let cacheDir = ""
let offline = false
async function remember(st: State) {
  mkdirSync(cacheDir, { recursive: true })
  const plain = JSON.stringify({ entries: st.entries, tomb: st.tomb, shares: st.shares, trash: st.trash, devices: st.devices, maintAt: st.maintAt, version: st.version })
  writeFileSync(join(cacheDir, "state"), await drive.encrypt(new TextEncoder().encode(plain)), { mode: 0o600 })
}

async function open(): Promise<State> {
  if (!existsSync(SESSION)) { console.error("not logged in: past login <origin> <code>"); process.exit(1) }
  const s = JSON.parse(readFileSync(SESSION, "utf8"))
  if (!s.device) { s.device = drive.randId(); writeFileSync(SESSION, JSON.stringify(s)) }
  const { origin, code, envelope, device } = s
  drive.origin = origin
  drive._deviceCode = code
  drive.deviceId = () => device // this computer's row in `devices`; the page keeps its own in localStorage
  try { await drive.recover(code) }
  catch (e) {
    if (!(e instanceof Error && "status" in e && e.status === 503) || !envelope) throw e
    drive.mk = await drive.unwrapMK(envelope, new TextEncoder().encode(drive.normalizeCode(code)))
    cacheDir = join(CACHE, await drive.fingerprint())
    if (!existsSync(join(cacheDir, "state"))) { console.error(`${origin} does not answer, and nothing is cached here yet`); process.exit(1) }
    offline = true
    console.error(`${origin} does not answer: what this device has, read-only`)
    return JSON.parse(new TextDecoder().decode(await drive.decrypt(new Uint8Array(readFileSync(join(cacheDir, "state"))))))
  }
  cacheDir = join(CACHE, await drive.fingerprint())
  const res = await drive.loadDrive()
  // The same rule as the page: compact when the delta grew, at least once a day. Every device keeps the drive healthy.
  const today = new Date().toISOString().slice(0, 10)
  if (!res.hadIndex || res.delta >= 50 || res.maintAt !== today) {
    await drive.compact({ entries: res.entries, tomb: res.tomb, shares: res.shares, trash: res.trash, devices: res.devices, maintAt: res.maintAt }, res.version).catch((e) => console.error(`compaction: ${e.message} — the drive works, its journal just grows until a pass gets through`))
  }
  // This computer's row, once, again when its hostname changed; the name the owner gave it on the page stays. A drive
  // that refuses the write (the public demo, a read-only code) is still one to list and read: say so, carry on.
  const cur = res.devices[device]
  if (cur?.model !== hostname()) {
    const rec = { op: "meta", d: { [device]: { model: hostname(), ...(cur?.name ? { name: cur.name } : {}) } } }
    try { await drive.journal(rec); drive.apply(res, rec) }
    catch (e) { if (!(e instanceof Error && "status" in e && e.status === 403)) throw e; console.error(`${origin} refuses writes: read-only from here`) }
  }
  await remember(res)
  return res
}

// Sealed bytes of an object: the cache when a whole read landed there, else the store. A whole read is kept on its way
// through (a Range is not); the cached header answers the key with no head read.
const cached = (e: Entry) => { const p = join(cacheDir, "o", e.o); return statSync(p, { throwIfNoEntry: false })?.size === drive.sealedLen(e.size) ? p : null }
// Bytes [a, b) of a cached object, read in place: a header or a Range, never the whole file.
const readAt = (p: string, a: number, b: number) => { const fd = openSync(p, "r"); try { const out = new Uint8Array(b - a); return out.subarray(0, readSync(fd, out, 0, b - a, a)) } finally { closeSync(fd) } }
const caching = new Set<Promise<void>>() // cache writes in flight: a command waits for them before it exits
async function sealedStream(e: Entry): Promise<ReadableStream<Uint8Array>> {
  const c = cached(e)
  if (c) return fileStream(c)
  if (offline) throw Object.assign(new Error(`${e.path}: not on this device`), { status: 503 })
  const r = await fetch(await drive.url("GET", `/o/${e.o}`))
  if (!r.ok || !r.body) throw Object.assign(new Error(`GET o/${e.o}: ${r.status}`), { status: 502 })
  const [out, keep] = r.body.tee()
  const part = join(cacheDir, "o", `${e.o}.${crypto.randomUUID()}.part`)
  const write = (async () => {
    mkdirSync(dirname(part), { recursive: true })
    const w = sink(part)
    try { for await (const chunk of keep) w.write(chunk); await w.end(); renameSync(part, join(cacheDir, "o", e.o)) }
    catch { try { await w.end() } catch {} rmSync(part, { force: true }) }
    caching.delete(write)
  })()
  caching.add(write)
  return out
}
async function sealedRange(e: Entry, a: number, b: number): Promise<Uint8Array> {
  const c = cached(e)
  if (c) return readAt(c, a, b)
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
    p = e.k ? Promise.resolve(new Uint8Array(Buffer.from(e.k, "base64url"))) : c ? drive.unwrapKey(readAt(c, 0, 64)) : drive.headerKey(`/o/${e.o}`)
    keys.set(e.o, p)
    p.catch(() => keys.delete(e.o))
  }
  return p
}


// One file to disk, streamed: a `.part` beside it, renamed once every frame verified. A cut download leaves no half file.
async function save(e: Entry, dest: string) {
  const body = await sealedStream(e)
  mkdirSync(dirname(dest), { recursive: true })
  const part = join(dirname(dest), `.${basename(dest)}.part`)
  const w = sink(part)
  try {
    const reader = drive.decryptStream(body, await rawKey(e), e.size).getReader()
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
      catch (e) { console.error(`\n${e instanceof Error ? e.message : e}: retrying in 3 s`); await sleep(3000); await fn(x) }
    }
  }))
}

// Seal a stream to a temp file, PUT it as a fresh object: the `put` record to journal. Sealing before the upload
// gives the store a Content-Length (a WebDAV box refuses chunked bodies) at the cost of the file's size on disk once.
async function putStream(path: string, body: ReadableStream<Uint8Array>) {
  const tmp = join(tmpdir(), `past-${crypto.randomUUID()}`)
  const w = sink(tmp)
  try {
    const { size, key, h } = await drive.sealStream(body, (b: Uint8Array) => { w.write(b) })
    await w.end()
    const r = await drive.xfer("PUT", path, await openAsBlob(tmp))
    if (!r.ok) throw new Error(`PUT ${path}: ${r.status}`)
    return { size, k: key, h }
  } finally { unlinkSync(tmp) }
}
drive.putStream = putStream // the Takeout engine (apps/import/zip.js) seals through here: a video never sits in RAM
async function upload(body: ReadableStream<Uint8Array>, path: string, mtime: number) {
  const id = drive.randId()
  let src = body, th: Promise<Thumb> = Promise.resolve(null)
  if (MEDIA.test(path)) { const [a, b] = body.tee(); src = a; th = mintThumb(id, path, b) }
  const { size, k, h } = await putStream(`/o/${id}`, src)
  return { op: "put", id, o: id, path, size, h, mtime, k, by: drive.deviceId(), ...(await th) }
}

// ---- thumbnails, made here so no device has to read the originals for them ----
// The tile of a photo (384 px JPEG, t/<id>, sealed like everything) and the 8 px blur the grid paints before it (`ph`, on
// the record): what the page mints from an upload, made at import instead. Stills by sips on a Mac (JPEG, PNG, HEIC,
// RAW — the pixels stay as shot, the EXIF orientation rides the JPEG as browsers read it), by ffmpeg elsewhere (JPEG,
// PNG, WebP; HEIC only where it was built with libheif; it turns the picture itself); a film's frame by ffmpeg
// anywhere. Without either the device makes them later, from the originals.
type Thumb = { ph: string; tk: string } | null
const MEDIA = /\.(jpe?g|png|gif|webp|heic|heif|tiff?|bmp|dng|cr2|nef|mov|mp4|m4v|avi|3gp|mkv|webm)$/i
const SIPS = process.platform === "darwin" && existsSync("/usr/bin/sips")
const FFMPEG = onPath("ffmpeg")
const FF = [FFMPEG!, "-nostdin", "-loglevel", "error", "-y"]
const FIT = "scale=w=384:h=384:force_original_aspect_ratio=decrease"
// Width and height from a JPEG's SOF frame: what the blur is sized from.
function jpegSize(b: Uint8Array) {
  for (let i = 2; i + 9 <= b.length && b[i] === 0xff; i += 2 + ((b[i + 2]! << 8) | b[i + 3]!)) {
    const m = b[i + 1]!
    if (m >= 0xc0 && m <= 0xc2) return { w: (b[i + 7]! << 8) | b[i + 8]!, h: (b[i + 5]! << 8) | b[i + 6]! }
    if (m === 0xda) break
  }
  return { w: 0, h: 0 }
}
// The 8 px blur as app.js phOf packs it — [w, h, rgb…] b64 — from the BMP sips wrote: a format with no orientation tag,
// so sips turned the pixels as the JPEG's tag says, and the header holds the size that came out.
function phOfBmp(bmp: Uint8Array) {
  const off = bmp[10]! | (bmp[11]! << 8), w = bmp[18]! | (bmp[19]! << 8), hs = bmp[22]! | (bmp[23]! << 8) | (bmp[24]! << 16) | (bmp[25]! << 24)
  const h = Math.abs(hs), down = hs < 0, stride = (w * 3 + 3) & ~3
  const out = new Uint8Array(2 + w * h * 3)
  out[0] = w; out[1] = h
  for (let y = 0, o = 2; y < h; y++) for (let x = 0; x < w; x++) {
    const p = off + (down ? y : h - 1 - y) * stride + x * 3
    out[o++] = bmp[p + 2]!; out[o++] = bmp[p + 1]!; out[o++] = bmp[p]!
  }
  return drive.b64enc(out)
}
async function mintThumb(id: string, name: string, body: ReadableStream<Uint8Array>): Promise<Thumb> {
  const video = VIDEO.test(name)
  if (video ? !FFMPEG : !SIPS && !FFMPEG) { await body.cancel(); return null }
  const tmp = join(tmpdir(), `past-${crypto.randomUUID()}`), out = `${tmp}.jpg`, bmp = `${tmp}.bmp`
  try {
    const whole = sink(tmp) // the whole file: a MOV's index sits at its end, and sips reads files
    for await (const chunk of body) whole.write(chunk)
    await whole.end()
    const made = video
      ? await run([...FF, "-ss", "1", "-i", tmp, "-frames:v", "1", "-vf", FIT, "-q:v", "4", out]) && existsSync(out)
        || await run([...FF, "-i", tmp, "-frames:v", "1", "-vf", FIT, "-q:v", "4", out]) // shorter than a second
      : SIPS
        ? await run(["/usr/bin/sips", "-Z", "384", "-s", "format", "jpeg", "-s", "formatOptions", "70", tmp, "--out", out])
        : await run([...FF, "-i", tmp, "-frames:v", "1", "-vf", FIT, "-q:v", "4", out])
    if (!made || !existsSync(out)) return null
    const bytes = new Uint8Array(readFileSync(out))
    const { w, h } = jpegSize(bytes)
    if (!w || !h) return null
    // The blur, an 8 px BMP: sips turns the picture as the JPEG's tag says and its header holds the size that came out;
    // ffmpeg's frame is already turned, bottom-up, 24 bits — phOfBmp reads either.
    const s = 8 / Math.max(w, h), bw = String(Math.max(1, Math.round(w * s))), bh = String(Math.max(1, Math.round(h * s)))
    if (!await run(SIPS ? ["/usr/bin/sips", "-z", bh, bw, "-s", "format", "bmp", out, "--out", bmp] : [...FF, "-i", out, "-vf", `scale=${bw}:${bh}`, "-pix_fmt", "bgr24", bmp])) return null
    const tk = await drive.put(`/t/${id}`, bytes)
    return { ph: phOfBmp(new Uint8Array(readFileSync(bmp))), tk }
  } catch { return null }
  finally { for (const f of [tmp, out, bmp]) rmSync(f, { force: true }) }
}
// Media the drive holds without a tile: what the page's backfill would read from the originals, one phone at a time.
// Read here from the store (never through the mount cache: a library is not what `mount` keeps), photos before films.
async function lackingThumbs(entries: Iterable<Entry & { id: string }>) {
  const have = new Set((await drive.ls("/t")).map((o: { path: string }) => o.path.slice(3)))
  return [...entries].filter((e) => MEDIA.test(e.path) && !have.has(e.o)).sort((a, b) => Number(VIDEO.test(a.path)) - Number(VIDEO.test(b.path)))
}
// `show(line)` carries the progress: the import paints it on its own live line, beside the media's.
async function mintLacking(lacking: (Entry & { id: string })[], show: (line: string) => void) {
  if (!lacking.length) return
  const bytes = lacking.reduce((s, e) => s + e.size, 0)
  say(`→ thumbnails · ${lacking.length} media on the drive without one · ${pretty(bytes)} to read from the store, beside the import`)
  const t0 = Date.now()
  let done = 0, made = 0, gone = 0, read = 0, meta: Record<string, { ph: string; tk: string }> = {}
  const flush = async () => { const m = meta; meta = {}; if (Object.keys(m).length) await drive.journal({ op: "meta", m }) }
  await parallel(lacking, 4, async (e) => {
    const r = await fetch(await drive.url("GET", `/o/${e.o}`))
    if (r.status === 404 || !r.body) { done++; gone++; return } // a ghost: an entry whose bytes are not on the store — `past fsck` names them
    if (!r.ok) throw Object.assign(new Error(`GET o/${e.o}: ${r.status}`), { status: 502 })
    const t = await mintThumb(e.o, e.path, drive.decryptStream(r.body, await rawKey(e), e.size))
    if (t) { meta[e.id] = t; made++ }
    done++; read += e.size
    if (Object.keys(meta).length >= 64) await flush()
    const rate = read / Math.max((Date.now() - t0) / 1000, 1)
    show(`thumbnails ${done}/${lacking.length} · ${pretty(read)} / ${pretty(bytes)} · ${rate > 0 ? clock((bytes - read) / rate) : "…"} left`)
  })
  await flush()
  show("")
  say(`${process.stdout.isTTY ? "\n" : ""}✓ thumbnails done · ${made} made${done - made - gone ? ` · ${done - made - gone} this machine could not make` : ""}${gone ? ` · ${gone} whose bytes are gone from the store (past fsck)` : ""} in ${clock((Date.now() - t0) / 1000)}`)
}
// The uplink, in bytes per second: four 2 MB objects PUT to the store at once and deleted, timed — one stream alone
// measures latency, not the link (2 MB alone said 3.5 MB/s on a line that then carried 37). Whole bodies with their
// length, a WebDAV box refusing chunked ones. Fifteen seconds is the most it waits: cut short, the link is under
// 550 KB/s and every time reads "over". Sixteen lanes on a fast line still beat the probe: the run's own line says the truth.
async function uplink(): Promise<{ rate: number; over: boolean }> {
  const paths = Array.from({ length: 4 }, () => `/o/${drive.randId()}`)
  const ctl = new AbortController(), t = setTimeout(() => ctl.abort(), 15_000)
  const t0 = Date.now()
  try {
    const rs = await Promise.all(paths.map(async (p) => fetch(await drive.url("PUT", p), { method: "PUT", body: crypto.getRandomValues(new Uint8Array(2 << 20)), signal: ctl.signal })))
    for (const r of rs) await r.body?.cancel()
    return { rate: rs.every((r) => r.ok) ? (8 << 20) / ((Date.now() - t0) / 1000) : 0, over: false }
  } catch { return { rate: ctl.signal.aborted ? (8 << 20) / 15 : 0, over: ctl.signal.aborted } }
  finally { clearTimeout(t); for (const p of paths) drive.rm(p).catch(() => {}) }
}
const clock = (s: number) => (s >= 3600 ? `${Math.floor(s / 3600)} h ${Math.round((s % 3600) / 60)} min` : s >= 60 ? `${Math.round(s / 60)} min` : `${Math.round(s)} s`)

// ---- Google Takeout, read in place ----
// Nothing lands on disk: every part is a Range read of takeout-download.usercontent.google.com, so a 12 GB part
// costs 12 GB and a skipped video costs nothing. Two things make that possible, both measured on a 362 GB export:
//   · The Download button (`/settings/takeout/download`) is the only request Google counts against the five per
//     part, and the only one that needs the passkey reauth (`rapt`, minutes). Its redirect names the signed host
//     and the account's opaque `user=` id — which the page never shows — so it is clicked once, by hand, on the
//     smallest part. Every other part is then that same URL with another `i=`, and answers 206 forever, free.
//   · The session is two cookies, `__Secure-1PSID` (a year) and `__Secure-1PSIDTS` (about an hour). Both are
//     HttpOnly, hence read from the browser's own profile; the short one is re-minted here exactly as the browser
//     does it (accounts.google.com/RotateCookies), so an overnight import needs neither the browser nor anybody.
type Jar = Record<string, string>
const UC = "https://takeout-download.usercontent.google.com/download/"

// The browser's cookie store is SQLite, its values sealed the way each OS does it: macOS, AES-128-CBC under the
// Keychain's password (1003 rounds), "peanuts" for a profile kept with --password-store=basic; Linux, the same under the
// keyring's password (`v11`, 1 round) or "peanuts" (`v10`); Windows, AES-256-GCM under a key DPAPI wrapped in Local
// State — and since Chrome 127 an app-bound one (`v20`) no other program may open. Recent Chromium prefixes the
// plaintext with a 32-byte domain hash. The history's redirect chain is where the one click is kept. A keyring is
// asked once: the re-read that follows every hour must not stop for a prompt, or a dialog per hour.
const cookieKeys = new Map<string, Buffer>()
let quiet = false // the minute-by-minute re-read says nothing; the first read reports what it found
// Where each Chromium keeps its profiles, and its binary, per OS. `PAST_BROWSER` names a binary outright.
const OS = process.platform === "darwin" ? "mac" : process.platform === "win32" ? "win" : "linux"
const CHROMIUMS: Record<string, { profiles: Record<string, string>; bin: Record<string, string[]> }> = {
  chrome: { profiles: { mac: "Google/Chrome", linux: "google-chrome", win: "Google/Chrome/User Data" }, bin: { mac: ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"], linux: ["google-chrome", "google-chrome-stable"], win: ["Google/Chrome/Application/chrome.exe"] } },
  brave: { profiles: { mac: "BraveSoftware/Brave-Browser", linux: "BraveSoftware/Brave-Browser", win: "BraveSoftware/Brave-Browser/User Data" }, bin: { mac: ["/Applications/Brave Browser.app/Contents/MacOS/Brave Browser"], linux: ["brave-browser", "brave"], win: ["BraveSoftware/Brave-Browser/Application/brave.exe"] } },
  chromium: { profiles: { mac: "Chromium", linux: "chromium", win: "Chromium/User Data" }, bin: { mac: ["/Applications/Chromium.app/Contents/MacOS/Chromium"], linux: ["chromium", "chromium-browser"], win: ["Chromium/Application/chrome.exe"] } },
  edge: { profiles: { mac: "Microsoft Edge", linux: "microsoft-edge", win: "Microsoft/Edge/User Data" }, bin: { mac: ["/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge"], linux: ["microsoft-edge", "microsoft-edge-stable"], win: ["Microsoft/Edge/Application/msedge.exe"] } },
  arc: { profiles: { mac: "Arc/User Data" }, bin: {} },
}
const profileRoot = (which: string) => {
  const rel = CHROMIUMS[which]?.profiles[OS]
  if (!rel) return null
  return OS === "mac" ? join(homedir(), "Library/Application Support", rel) : OS === "win" ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData/Local"), rel) : join(homedir(), ".config", rel)
}
function browserBinary(which?: string) {
  if (process.env.PAST_BROWSER) return process.env.PAST_BROWSER
  const roots = OS === "win" ? [process.env.ProgramFiles, process.env["ProgramFiles(x86)"], process.env.LOCALAPPDATA].filter((r): r is string => !!r) : []
  for (const [name, c] of Object.entries(CHROMIUMS)) {
    if (which && name !== which) continue
    for (const b of c.bin[OS] ?? []) {
      const found = OS === "mac" ? (existsSync(b) ? b : null) : OS === "linux" ? onPath(b) : roots.map((r) => join(r, b)).find(existsSync)
      if (found) return found
    }
  }
  throw new Error(`no Chromium-based browser found (${Object.keys(CHROMIUMS).filter((n) => CHROMIUMS[n]!.bin[OS]?.length).join(", ")}): name its binary in PAST_BROWSER, or pass the cookies yourself with --session <file>`)
}
// One profile's password, per OS: the Keychain (macOS), the keyring through secret-tool (Linux) — or nothing, and the
// documented constant does. Windows keeps a wrapped key in Local State instead; DPAPI unwraps it for this user.
const SAFE: Record<string, string> = { chrome: "Chrome", brave: "Brave", chromium: "Chromium", edge: "Microsoft Edge", arc: "Arc" }
function profilePassword(which: string, ring: boolean) {
  const service = `${SAFE[which] ?? basename(which).replace("-Browser", "")} Safe Storage` // a browser named by its path: its folder's name
  const at = `${OS}:${service}:${ring}`
  let pw = cookieKeys.get(at)
  if (pw) return pw
  if (!ring) pw = Buffer.from("peanuts")
  else if (OS === "mac") {
    say(`reading ${which}'s cookies: allow "${service}" when macOS asks (it waits for that click)`)
    const asked = spawnSync("security", ["find-generic-password", "-w", "-s", service], { encoding: "utf8" })
    const missing = (asked.stderr ?? "").includes("could not be found") // no item at all: a profile kept with --password-store=basic
    if (!asked.stdout?.trim() && !missing) throw new Error(`the Keychain refused "${service}": its cookies cannot be read without it. Run this again and choose Allow — or Always Allow, to stop being asked — or pass the cookies yourself with --session`)
    pw = Buffer.from(asked.stdout?.trim() || "peanuts")
  } else {
    const asked = spawnSync("secret-tool", ["lookup", "application", which === "edge" ? "microsoft-edge" : which], { encoding: "utf8" })
    if (!asked.stdout?.trim()) throw new Error(`the keyring has no password for ${which} (secret-tool lookup application ${which}): a browser started with --password-store=basic keeps readable cookies, or pass them yourself with --session`)
    pw = Buffer.from(asked.stdout.trim())
  }
  cookieKeys.set(at, pw)
  return pw
}
function windowsKey(dir: string) {
  const at = `win:${dir}`
  let key = cookieKeys.get(at)
  if (key) return key
  const wrapped = Buffer.from(JSON.parse(readFileSync(join(dir, "..", "Local State"), "utf8")).os_crypt.encrypted_key, "base64").subarray(5) // "DPAPI", then the blob
  const out = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", `Add-Type -AssemblyName System.Security; [Convert]::ToBase64String([Security.Cryptography.ProtectedData]::Unprotect([Convert]::FromBase64String('${wrapped.toString("base64")}'), $null, 'CurrentUser'))`], { encoding: "utf8" })
  if (!out.stdout?.trim()) throw new Error(`DPAPI would not unwrap the browser's key: ${(out.stderr ?? "").trim().slice(0, 200)}`)
  cookieKeys.set(at, (key = Buffer.from(out.stdout.trim(), "base64")))
  return key
}
async function fromBrowser(which: string, profile: string, at = "") {
  const root = profileRoot(which)
  const dir = at || (which.startsWith("/") || /^[A-Za-z]:[\\/]/.test(which) ? join(which, profile) : root ? join(root, profile) : "")
  if (!dir || !existsSync(dir)) throw new Error(`no ${which} profile at ${dir || which}. Browsers this machine has: ${Object.keys(CHROMIUMS).filter((n) => { const r = profileRoot(n); return r && existsSync(join(r, profile)) }).join(", ") || "none with a profile named " + profile}`)
  const open = (blob: Buffer, host: string) => {
    const tag = blob.subarray(0, 3).toString()
    let out: Buffer
    if (OS === "win") {
      if (tag !== "v10") return tag === "v20" ? "v20" : null // v20: app-bound, this process may not
      const d = createDecipheriv("aes-256-gcm", windowsKey(dir), blob.subarray(3, 15))
      d.setAuthTag(blob.subarray(-16))
      out = Buffer.concat([d.update(blob.subarray(15, -16)), d.final()])
    } else {
      if (tag !== "v10" && tag !== "v11") return null
      const key = pbkdf2Sync(profilePassword(which, OS === "mac" || tag === "v11"), "saltysalt", OS === "mac" ? 1003 : 1, 16, "sha1")
      const d = createDecipheriv("aes-128-cbc", key, Buffer.alloc(16, " "))
      out = Buffer.concat([d.update(blob.subarray(3)), d.final()])
    }
    const hash = createHash("sha256").update(host).digest() // Chromium ≥ 130 binds the value to its domain
    return (out.subarray(0, 32).equals(hash) ? out.subarray(32) : out).toString()
  }
  // Loaded here, not at the top: Node 24 still flags node:sqlite experimental on import, and only this path reads a database.
  const { DatabaseSync } = await import("node:sqlite")
  // A copy, with the write-ahead log the browser has not folded in yet: the live file is locked and behind.
  const copy = (file: string) => {
    const to = join(tmpdir(), `past-${basename(file)}-${process.pid}`)
    writeFileSync(to, readFileSync(join(dir, file)))
    for (const ext of ["-wal", "-shm"]) if (existsSync(join(dir, file + ext))) writeFileSync(to + ext, readFileSync(join(dir, file + ext)))
    return new DatabaseSync(to)
  }
  const cookies = copy(existsSync(join(dir, "Network/Cookies")) ? "Network/Cookies" : "Cookies"), history = copy("History")
  const jar: Jar = {}
  let bound = false
  const rows = cookies.prepare("select host_key, name, encrypted_value from cookies where host_key like '%google.com'").all() as { host_key: string; name: string; encrypted_value: Uint8Array }[] // the columns the select names
  for (const { host_key, name: k, encrypted_value } of rows) {
    let v: string | null
    try { v = open(Buffer.from(encrypted_value), host_key) } catch { continue }
    if (v === "v20") bound = true
    else if (v != null) jar[k] = v
  }
  // A click on Download is a download, not a visit: the chain of redirects it followed is what names the signed host.
  // A profile whose history this cannot read (a fresh one, a browser that keeps it elsewhere) is fine: --url says it.
  let click: string | undefined
  try { const row = history.prepare(`select url from downloads_url_chains where url like '${UC}%' order by id desc limit 1`).get() as { url: string } | undefined; click = row?.url } catch {}
  // How fresh the short-lived half is — from the rows, not the file's mtime, which lags a live session by however
  // long SQLite leaves the write in its journal. Google rewrites SIDCC on every page load of a signed-in account,
  // so the newest row is when that account was last used. A pair hours old is the one thing that makes the rest of
  // this run fail, so it is said before anything depends on it. (WebKit epoch: microseconds since 1601 — past 2^53, which
  // node:sqlite refuses to hand over as a number: SQLite divides to milliseconds first.)
  const newest = cookies.prepare("select max(last_update_utc) / 1000 m from cookies where host_key like '%google.com'").get() as { m: number | null } | undefined
  const last = newest?.m ?? 0
  cookies.close(); history.close()
  if (!jar["__Secure-1PSID"]) throw new Error(bound ? `${which} keeps its cookies for itself on Windows (app-bound since Chrome 127): run this with no browser named, and Past opens its own window — or pass them yourself with --session` : `no Google session in ${which} (${profile}): sign in to Google there first`)
  const mins = Math.round((Date.now() - (last - 11644473600e3)) / 60_000)
  if (!quiet) { quiet = true; say(`${which} (${profile}) · ${Object.keys(jar).length} google.com cookies, last used ${mins < 60 ? `${mins} min` : `${Math.round(mins / 60)} h`} ago${mins > 60 ? " — too old to work: that window must be reopened, or its cookies never reach the disk" : ""}`) }
  return { jar, url: click }
}

// The simplest thing that can work, and the only one asking nothing of the user but the click Google demands: an
// ordinary Chromium window whose profile belongs to Past. They sign in to Google there and click Download on one part;
// the window is asked over its own DevTools socket for the cookies and the link that click resolved to (the download
// itself is cancelled: nothing lands), then closed — so no browser of theirs is awake to race the rotation, the
// single-owner rule the rest of this rests on, true by construction on every OS. The pair is kept sealed under the
// drive's key beside the profile; `rm -rf` on that folder revokes both. A profile, not a copy of theirs.
const OWN = join(HOME, "browser")
const OWN_SESSION = join(OWN, "session")
async function keepSession(s: { url: string; jar: Jar }) { mkdirSync(OWN, { recursive: true }); writeFileSync(OWN_SESSION, await drive.encrypt(new TextEncoder().encode(JSON.stringify(s))), { mode: 0o600 }) }
async function keptSession(): Promise<{ url: string; jar: Jar } | null> {
  if (!existsSync(OWN_SESSION)) return null
  try { return JSON.parse(new TextDecoder().decode(await drive.decrypt(new Uint8Array(readFileSync(OWN_SESSION))))) } catch { return null }
}
// DevTools over its WebSocket: one connection to the browser itself, flat commands, events to whoever listens.
function devtools(url: string) {
  const ws = new WebSocket(url)
  const opened = Promise.withResolvers<void>()
  ws.onopen = () => opened.resolve()
  ws.onerror = () => opened.reject(new Error("the browser's DevTools socket refused"))
  let seq = 0
  const waits = new Map<number, { ok: (v: unknown) => void; ko: (e: Error) => void }>()
  const listeners = new Map<string, (params: Record<string, unknown>) => void>()
  ws.onmessage = (m) => {
    const d = JSON.parse(String(m.data)) as { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message: string } }
    if (d.id) { const w = waits.get(d.id); waits.delete(d.id); if (w) d.error ? w.ko(new Error(d.error.message)) : w.ok(d.result); return }
    if (d.method) listeners.get(d.method)?.(d.params ?? {})
  }
  return {
    ready: opened.promise,
    send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}) {
      const { promise, resolve, reject } = Promise.withResolvers<T>()
      waits.set(++seq, { ok: resolve as (v: unknown) => void, ko: reject })
      ws.send(JSON.stringify({ id: seq, method, params }))
      return promise
    },
    on: (method: string, fn: (params: Record<string, unknown>) => void) => { listeners.set(method, fn) },
    close: () => ws.close(),
  }
}
async function signIn(known?: string, minutes = 20) {
  const bin = browserBinary()
  mkdirSync(OWN, { recursive: true })
  rmSync(join(OWN, "DevToolsActivePort"), { force: true })
  spawn(bin, [`--user-data-dir=${OWN}`, "--remote-debugging-port=0", "--no-first-run", "--no-default-browser-check", "about:blank"], { stdio: "ignore", detached: true }).unref()
  say(`\na browser window is opening on takeout.google.com — Past's own, signed into nothing yet. In it:`)
  say(`  1. Sign in to Google (the account holding the export).`)
  if (known) say(`  2. That is all: the link was already given, the session was the only thing missing. The window closes itself.\n`)
  else {
    say(`  2. Open your export, click Download on any part, pass the passkey. Nothing is saved: the click is the one`)
    say(`     request Google counts, and the only thing this cannot do for you. The window closes itself after it.\n`)
  }
  const until = Date.now() + minutes * 60_000
  // DevToolsActivePort: the port and the browser's own socket path, written by the browser once it is up.
  let socket = ""
  while (!socket && Date.now() < until) {
    try { const [port, path] = readFileSync(join(OWN, "DevToolsActivePort"), "utf8").trim().split("\n"); if (port && path) socket = `ws://127.0.0.1:${port}${path}` } catch {}
    if (!socket) await sleep(500)
  }
  if (!socket) throw new Error(`the browser never came up (${bin}): name another in PAST_BROWSER, or pass the cookies yourself with --session <file>`)
  const cdp = devtools(socket)
  await cdp.ready
  const downloads = mkdtempSync(join(tmpdir(), "past-download-"))
  let click = known
  cdp.on("Browser.downloadWillBegin", (p) => { click ??= String(p.url); void cdp.send("Browser.cancelDownload", { guid: p.guid }).catch(() => {}) })
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: downloads, eventsEnabled: true })
  // The page only now, with downloads watched: a click can never come before this listens. The blank tab it opened on goes.
  const { targetInfos } = await cdp.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>("Target.getTargets")
  await cdp.send("Target.createTarget", { url: "https://takeout.google.com/manage" })
  for (const t of targetInfos) if (t.type === "page" && t.url === "about:blank") await cdp.send("Target.closeTarget", { targetId: t.targetId }).catch(() => {})
  try {
    for (let n = 0; Date.now() < until; n++) {
      const { cookies } = await cdp.send<{ cookies: { domain: string; name: string; value: string }[] }>("Storage.getCookies")
      const jar: Jar = {}
      for (const c of cookies) if (c.domain.endsWith("google.com")) jar[c.name] = c.value
      if (jar["__Secure-1PSID"] && click) {
        await cdp.send("Browser.close").catch(() => {})
        return { jar, url: click }
      }
      if (n % 20 === 19) say(`  still waiting${known ? "" : " for that Download click"}… ${Math.round((until - Date.now()) / 60_000)} min left`)
      await sleep(3000)
    }
  } finally { cdp.close(); rmSync(downloads, { recursive: true, force: true }) }
  throw new Error(`nothing signed in after ${minutes} min. Run this again when you have a moment${known ? "" : ", or paste the link with --url <link>"}`)
}

// One session for every part: the cookie header, and what to do when the host stops answering (302). Measured, and
// the whole design rests on it: exactly one client may own the rotation of `__Secure-1PSIDTS`. A browser signed into
// the same account re-mints it roughly hourly and the copy held here dies; re-minting it here kills the browser's in
// the same way. So the source is read again first — the browser, whose store this came from, has the new one — and
// `RotateCookies` is asked only when re-reading brings nothing new, which is to say when no browser is awake to do
// it. A session neither can revive is fatal: 20 000 items failing one by one on it is not a result.
class Gone extends Error { constructor(readonly status: number, message: string) { super(message) } }
// `reread` asks the source again (a browser's profile, a file); `keep`, when given, is told of every fresher pair.
function session(jar: Jar, reread: () => Promise<Jar>, keep?: (jar: Jar) => Promise<void>) {
  let flight: Promise<boolean> | null = null
  const cookie = () => Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ")
  const adopt = (fresh: Jar) => { const had = jar["__Secure-1PSIDTS"]; Object.assign(jar, fresh); return jar["__Secure-1PSIDTS"] !== had }
  const mint = async () => {
    const r = await fetch("https://accounts.google.com/RotateCookies", { method: "POST", headers: { cookie: cookie(), "content-type": "application/json", origin: "https://accounts.google.com" }, body: '[000,"-0000000000000000000"]' })
    await r.text()
    let minted = false
    for (const sc of r.headers.getSetCookie()) { const at = sc.indexOf("="); const k = sc.slice(0, at); jar[k] = sc.slice(at + 1).split(";")[0]; minted ||= k === "__Secure-1PSIDTS" }
    return minted
  }
  // An expired `__Secure-1PSIDTS` is not recoverable — Google answers 401 to a re-mint asked with a dead one, and
  // 401 to a re-mint asked with none — so the chain is kept alive rather than repaired. Every quarter of an hour,
  // well inside the hour a pair lasts: read the source first (a browser awake on this account has a newer one, and
  // then there is nothing to do), and re-mint only when it has nothing newer, which is to say when this is the only
  // client left to keep it going. Reading costs nothing and cannot lose the race for ownership; minting can.
  const tick = setInterval(() => { if (!flight) revive().catch(() => {}) }, 900_000)
  tick.unref()
  const revive = () => (flight ??= (async () => {
    // Four minutes of patience: a browser awake on the same account rotates within seconds of ours dying, and
    // Google rate-limits a re-mint asked for twice inside the 600 s it declares — so read, mint, wait, read again.
    // Said out loud, every round: four silent minutes is indistinguishable from a program that has hung.
    say("session: the host refused it — looking for a fresher one (up to 4 min)")
    for (let round = 0; round < 8; round++) {
      if (round) { say(`session: waiting for the browser to rotate it… ${round}/8`); await sleep(30_000) }
      try { if (adopt(await reread())) { say("session: the browser had a newer one, carrying on"); await keep?.(jar); return true } } catch {}
      if (await mint()) { say("session: re-minted here, carrying on"); await keep?.(jar); return true }
    }
    return false
  })().finally(() => { flight = null }))
  // A range Google stops sending is kept open for good: no error, a lane stuck forever (five of them, eight minutes,
  // on an idle link). No byte for a minute — the headers, or any read after — and it is cut as "timed out", which the
  // import tries again like any dropped connection.
  const watched = async (url: string, range: string) => {
    const ctl = new AbortController()
    const stalled = () => new Error(`GET ${basename(new URL(url).pathname)} ${range}: timed out, no byte from Google for a minute`)
    let dog = setTimeout(() => ctl.abort(), 60_000)
    const r = await fetch(url, { headers: { cookie: cookie(), range }, redirect: "manual", signal: ctl.signal }).catch((e) => { throw ctl.signal.aborted ? stalled() : e }).finally(() => clearTimeout(dog))
    if (!r.body) return r
    const reader = r.body.getReader()
    return new Response(new ReadableStream<Uint8Array>({
      async pull(c) {
        dog = setTimeout(() => ctl.abort(), 60_000)
        try { const { done, value } = await reader.read(); if (done) c.close(); else c.enqueue(value) }
        catch (e) { throw ctl.signal.aborted ? stalled() : e }
        finally { clearTimeout(dog) }
      },
      cancel(why) { return reader.cancel(why) },
    }), { status: r.status, headers: r.headers })
  }
  return async function get(url: string, range: string, retry = true): Promise<Response> {
    const r = await watched(url, range)
    if (r.status === 206) return r
    await r.body?.cancel()
    if (r.status !== 302 || !retry) throw new Gone(r.status, `GET ${basename(new URL(url).pathname)} ${range}: ${r.status}`)
    if (!(await revive())) throw Object.assign(new Error(`the Google session in hand is not accepted, and no fresher one appeared.\n  Sign in to Google in that browser, open takeout.google.com so it refreshes its cookies, then run this again.`), { fatal: true })
    return get(url, range, false)
  }
}

// The Download button's own link, as the browser's downloads page gives it (takeout.google.com/settings/takeout/
// download?i=…&j=…&download=true), resolved to the signed host it redirects to. That hop is the one Google counts
// against the five per part and the one the passkey guards, so it is taken at most once per export: the host it
// names is kept beside the session (~/.config/past/takeout.json) and reused by every resume.
const HOSTS = join(HOME, "takeout.json")
async function signedHost(url: string, jar: Jar) {
  const j = new URL(url).searchParams.get("j") ?? ""
  const kept = existsSync(HOSTS) ? JSON.parse(readFileSync(HOSTS, "utf8")) : {}
  if (typeof kept[j] === "string") return kept[j] as string
  const r = await fetch(url, { headers: { cookie: Object.entries(jar).map(([k, v]) => `${k}=${v}`).join("; ") }, redirect: "manual" })
  await r.body?.cancel()
  const to = r.headers.get("location") ?? ""
  if (/accounts\.google\.com/.test(to)) throw new Error("that link needs the passkey again: reload the export page, copy the address bar's rapt=… onto the link, or click Download once more and pass the link the browser landed on")
  if (!to.startsWith(UC)) throw new Error(`that link does not lead to an export: ${r.status} ${to.slice(0, 80)}`)
  mkdirSync(HOME, { recursive: true })
  writeFileSync(HOSTS, JSON.stringify({ ...kept, [j]: to }), { mode: 0o600 })
  say(`that Download click is spent (one of the five for its part); the signed host it named is kept in ${HOSTS} and no resume spends another`)
  return to
}
function forgetHost(j: string | null) {
  if (!j || !existsSync(HOSTS)) return
  const { [j]: _gone, ...rest } = JSON.parse(readFileSync(HOSTS, "utf8"))
  writeFileSync(HOSTS, JSON.stringify(rest), { mode: 0o600 })
}

// The parts of one export, as zips the planner can read: the clicked URL with another `i=`, until one is not a part
// of it. Past the last part the host answers 500, and at `i=` the part count it serves the export's little report
// zip under its own name: the name it sends back, not the status, is what says the part asked for exists.
async function takeoutZips(link: string, jar: Jar, reread: () => Promise<Jar>, keep?: (jar: Jar) => Promise<void>) {
  const part = (u: URL) => /\d{3}\.zip$/.test(u.pathname) && !!u.searchParams.get("j") && !!u.searchParams.get("user")
  const url = part(new URL(link)) ? link : await signedHost(link, jar)
  const u = new URL(url), j = u.searchParams.get("j"), user = u.searchParams.get("user")
  const stem = u.pathname.replace(/\d{3}\.zip$/, "")
  if (!part(u)) throw new Error(`not a Takeout link: ${link}\n  wanted either the Download button's link (takeout.google.com/settings/takeout/download?i=…&j=…) or the one it redirects to (${UC}…zip?j=…&i=…&user=…)`)
  const get = session(jar, reread, keep)
  const zips = []
  say(`export ${j} · finding its parts…`)
  for (let i = 0; ; i++) {
    const name = `${stem}${String(i + 1).padStart(3, "0")}.zip`
    const at = `${u.origin}${name}?j=${j}&i=${i}&user=${user}&authuser=0`
    let head: Response
    // The first part rejected means the kept host is no good (an export that expired, a link Google rotated):
    // forget it, so the next run resolves a fresh one. A dead session is not the host's fault and keeps it.
    try { head = await get(at, "bytes=0-0") } catch (e) { if (!(e instanceof Gone)) throw e; if (i) break; forgetHost(j); throw e }
    await head.body?.cancel()
    if (!head.headers.get("content-disposition")?.includes(`"${basename(name)}"`)) break
    const size = Number(head.headers.get("content-range")!.split("/")[1])
    const slice = (a = 0, b = size) => ({
      size: b - a,
      // Read at its reader's pace: pushed all at once, a 400 MB video read fast from Google and sent up slowly sat in memory.
      stream: () => { let s: ReadableStreamDefaultReader<Uint8Array> | null = null; return new ReadableStream<Uint8Array>({ async pull(c) { s ??= (await get(at, `bytes=${a}-${b - 1}`)).body!.getReader(); const { done, value } = await s.read(); if (done) c.close(); else c.enqueue(value) }, cancel(why) { return s?.cancel(why) } }) },
      arrayBuffer: async () => (await get(at, `bytes=${a}-${b - 1}`)).arrayBuffer(),
    })
    zips.push({ name: basename(name), size, slice })
    say(`  part ${i + 1} · ${pretty(size)}`)
  }
  return zips
}

const VIDEO = /\.(mov|mp4|m4v|avi|3gp|mkv|webm)$/i
const YEAR = /^\/photos\/(\d{4})\//
// What to import first, from a plan that may be 362 GB: whole albums — the photos and videos someone chose to keep
// together, each entry written as its photo lands — then the other photos newest year first, the ones the user would
// look for tonight, then videos, 98 % of the bytes here, then Drive and the other services. Range reads make the
// order free: a video left for later is never fetched. Album entries are told apart by `link`, not by their path: a
// folder name is a guess, that flag is the fact. They are not copies — a second name for a photo — so no bytes.
type Item = { path: string; link?: boolean; src?: string; e?: { name: string; size: number } }
// Takeout zips into the drive: local files, or an export read in place. Albums, the newest photos, videos
// (`--no-videos` leaves them for another run), then files; what the drive has is skipped, so a killed run resumes.
async function importTakeout(zips: { name: string; size: number; slice: (a?: number, b?: number) => unknown }[], { videos, plan: dry }: { videos: boolean; plan: boolean }) {
  const { planTakeout, importTakeout, zipList, mineBundles } = await import("../apps/import/zip.js")
  say(`reading the drive and comparing it with the export… (a minute on a large one)`)
  const plan = await planTakeout(drive, zips)
  const albumed = new Set(plan.items.filter((it: Item) => it.link).map((it: Item) => it.src))
  const first = (it: Item) => (it.link || albumed.has(it.src) ? 0 : VIDEO.test(it.path) ? 2 : YEAR.test(it.path) ? 1 : 3)
  const items: Item[] = plan.items
    .filter((it: Item) => videos || !VIDEO.test(it.path))
    .sort((a: Item, b: Item) => first(a) - first(b) || Number(b.path.match(YEAR)?.[1] ?? 0) - Number(a.path.match(YEAR)?.[1] ?? 0))
  // What the user asked for before a night of it: how many photos, how many videos, how much else, the bytes each
  // costs and the time — from the uplink, measured now with a 2 MB probe to the drive (deleted after), since every
  // byte read from Google is sealed here and sent up: the uplink is the whole cost. A probe that cannot finish in
  // 15 s says the link is slower than 140 KB/s, and the numbers say so.
  const kinds = ["album items", "photos", "videos", "files"]
  const tally = items.reduce((t: number[][], it) => { const k = first(it); t[k]![0]++; t[k]![1] += it.link ? 0 : it.e?.size ?? 0; return t }, kinds.map(() => [0, 0]))
  const skipped = plan.items.length - items.length
  const total = tally.reduce((s, c) => s + c[1]!, 0)
  const up = total ? await uplink() : { rate: 0, over: false }
  const eta = (b: number) => (b && up.rate ? ` · ${up.over ? "over " : "~"}${clock(b / up.rate)}` : "")
  say(`${plan.items.length + plan.present} items in the export · ${plan.present} already on the drive${skipped ? ` · ${skipped} videos left out (--no-videos)` : ""}${up.rate ? ` · uplink ${up.over ? "under " : ""}${pretty(up.rate)}/s` : ""}`)
  for (const [k, c] of tally.entries()) if (c[0]) say(`  to import  ${String(c[0]).padStart(6)} ${kinds[k]!.padEnd(13)} ${(c[1] ? pretty(c[1]!) : "no bytes").padStart(9)}${eta(c[1]!)}`)
  if (total && up.rate) say(`  all in ${up.over ? "over " : "~"}${clock(total / up.rate)} at this uplink · albums first, then photos, so the gallery is whole well before the videos are`)
  if (dry) { // per zip: media, album links and the sidecar bundle the drive lacks (by path and size, not by content). "done" = nothing left in it
    for (const z of zips) {
      const listed = await zipList(z), mine = plan.items.filter((it: { blob: unknown }) => it.blob === z)
      const media = mine.filter((it: { link?: boolean }) => !it.link), links = mine.length - media.length
      const bundle = plan.bundles.some((b: { blob: unknown }) => b.blob === z)
      const files = listed.filter((e: { name: string }) => !e.name.endsWith("/") && !/\.json$/i.test(e.name)).length
      const what = [media.length && `${media.length} of ${files} files (${pretty(media.reduce((s: number, it: { e: { size: number } }) => s + it.e.size, 0))})`, links && `${links} album links`, bundle && "the sidecar bundle"].filter(Boolean)
      console.log(`${(what.length ? `missing ${what.join(", ")}` : "done").padEnd(64)}  ${z.name}`)
    }
    const lacking = await lackingThumbs(plan.byPath.values())
    if (lacking.length) say(`the drive itself lacks ${lacking.length} thumbnails · ${pretty(lacking.reduce((s, e) => s + e.size, 0))} to read from the store to make them here`)
    return
  }
  // Sixteen at a time, not the page's four: every item costs a sign, a PUT and a journal round trip, so a terminal
  // on a real link is latency-bound, not bandwidth-bound (measured: 4 MB/s alone, 14 MB/s four at a time).
  // A run this long says three things and no more: where it is, how fast, when it ends. The phase is named because
  // the order is the point — and its end is announced, since that is where a user decides to leave it running.
  // Piped or redirected there is no cursor to rewrite: one line a minute instead, or the log is unreadable.
  const want = tally.reduce((s, c) => s + c[1]!, 0)
  const live = process.stdout.isTTY
  const t0 = Date.now()
  // The executor reports an upload by its entry name in the zip and an album entry by its drive path, which is the
  // one place `/Albums/` is a fact and not a guess: the same four phases, read back from what each step announces.
  const inAlbum = new Set(items.filter((it) => !it.link && first(it) === 0).map((it) => it.e!.name))
  const phaseOf = (name: string) => (name.startsWith("/Albums/") || inAlbum.has(name) ? 0 : VIDEO.test(name) ? 2 : /Photos from \d{4}\//.test(name) ? 1 : 3)
  // The pool finishes out of order, so a straggler from the phase before must not re-announce it: phases only ever
  // move forward, and each phase's own totals are what the plan already said, not a difference of counters.
  const cost = (b: number) => (b ? pretty(b) : "no bytes") // an album entry is a name, not a copy: the same words as the plan
  let phase = -1, began = t0, said = 0
  say(`\nCtrl-C is safe at any point: the next run skips what is already on the drive`)
  // The bundles run beside the media and take minutes on a 14 000-sidecar part: their count moves with every read on
  // the same live line as the phase, not once per finished bundle — eight bundles would be eight signs of life, which
  // is none. Their end is said once; the media's line then stands alone.
  const allSidecars = plan.bundles.reduce((s: number, b: { jsons: unknown[] }) => s + b.jsons.length, 0)
  if (plan.bundles.length) say(`→ sidecars · ${allSidecars.toLocaleString()} in ${plan.bundles.length} bundles, beside the media · everything Google said about the export, so the zips are never needed again`)
  let bundle = "", progress = "", thumbs = ""
  const paint = () => {
    const line = [progress, bundle, thumbs].filter(Boolean).join(" · ")
    if (live) { const w = (process.stdout.columns || 120) - 1; process.stdout.write(`\r${line.slice(0, w).padEnd(w)}`) } // wider than the terminal it would wrap, and scroll instead of rewrite
    else if (line && Date.now() - said > 60_000) { said = Date.now(); say(line) }
  }
  // Media the drive held without a tile before this run (older runs, failures): read from the store beside the
  // import — downlink against its uplink, so the overlap is nearly free. Listed from the plan's snapshot: what this
  // run uploads gets its tile on the way. The drive's tile list is read before any upload lands.
  const backfill = lackingThumbs([...plan.byPath.values()]).then((l) => mintLacking(l, (line) => { thumbs = line; paint() })).catch((e) => { thumbs = ""; say(`\nthumbnails: ${e.message} — the next run tries again`) })
  const r = await importTakeout(drive, plan, { items, parallel: 16, thumb: mintThumb, onBundle: ({ done, total, read, sidecars, written }: { done: number; total: number; read: number; sidecars: number; written?: boolean }) => {
    // Sidecars read so far over every bundle, against the rate since the start: what is left, and when.
    const sofar = plan.bundles.slice(0, done).reduce((s: number, b: { jsons: unknown[] }) => s + b.jsons.length, 0) + (written ? 0 : read)
    const rate = sofar / Math.max((Date.now() - t0) / 1000, 1)
    bundle = `bundle ${Math.min(done + 1, total)}/${total} · ${read}/${sidecars} sidecars · ${Math.round(rate)}/s · ${rate > 0 ? clock((allSidecars - sofar) / rate) : "…"} left`
    if (written && done === total) { bundle = ""; say(`${live ? "\n" : ""}✓ sidecars done · ${allSidecars.toLocaleString()} in ${total} bundles in ${clock((Date.now() - t0) / 1000)}`); return }
    paint()
  }, onProgress: ({ done, total, bytes, name }: { done: number; total: number; bytes: number; name: string }) => {
    const p = phaseOf(name)
    if (p > phase) {
      if (phase >= 0) say(`\n✓ ${kinds[phase]} done · ${tally[phase]![0]} · ${cost(tally[phase]![1]!)} in ${clock((Date.now() - began) / 1000)}`)
      say(`→ ${kinds[p]} · ${tally[p]![0]} · ${cost(tally[p]![1]!)}`)
      phase = p
      began = Date.now()
    }
    const s = (Date.now() - t0) / 1000
    const rate = bytes / Math.max(s, 1)
    progress = `${kinds[p]} ${done}/${total} · ${pretty(bytes)} / ${pretty(want)} · ${Math.round((bytes / Math.max(want, 1)) * 100)} % · ${pretty(rate)}/s · ${rate > 0 ? clock((want - bytes) / rate) : "…"} left · ${name.split("/").pop()?.slice(0, 32)}`
    paint()
  } })
  if (phase >= 0) say(`\n✓ ${kinds[phase]} done · ${tally[phase]![0]} · ${cost(tally[phase]![1]!)} in ${clock((Date.now() - began) / 1000)}`) // the last phase ends when the run does
  progress = ""
  const leftN = items.length - r.imported - r.restored - r.same - r.linked - r.errors.length
  say(`\n${r.imported} imported · ${pretty(r.bytes)} in ${clock(r.seconds)}${r.restored ? ` · ${r.restored} restored` : ""}${r.same ? ` · ${r.same} same bytes` : ""}${r.linked ? ` · ${r.linked} album links` : ""}${r.bundled ? ` · ${r.bundled} sidecar bundles` : ""}${r.errors.length ? ` · ${r.errors.length} errors` : ""}`)
  for (const e of r.errors.slice(0, 20)) console.error(`  ${e}`)
  if (r.errors.length > 20) console.error(`  … ${r.errors.length - 20} more`)
  if (leftN > 0 || r.errors.length) say(`left to import: ${leftN + r.errors.length} — run the same command again`)
  // What the bundles hold that the records lack: captions, stars, people, origin — written once. Before the tiles:
  // both write `meta` records, and a record written beside another would drop its fields.
  const mine = mineBundles(drive, (await drive.loadDrive()).entries, ({ done, total, photos, fields }: { done: number; total: number; photos: number; fields: number }) => {
    if (done === 1) say(`→ metadata · ${total} sidecar bundles, what Google said about the photos`)
    if (done === total && photos) say(`\n✓ metadata done · ${photos} photos · ${fields} fields`)
  }).catch((e) => say(`\nmetadata: ${e.message} — the next run tries again`))
  await mine
  await backfill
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
        if (delta.length) await remember(st)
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
      : `<D:resourcetype/><D:getcontentlength>${size}</D:getcontentlength><D:getcontenttype>${mimeOf(name).split(";")[0]}</D:getcontenttype><D:getetag>"${etag}"</D:getetag>`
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
    "content-type": mimeOf(e.path).split(";")[0],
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
      return new Response(drive.decryptStream(await sealedStream(e), raw, e.size), { headers: headers(e, { "content-length": String(e.size) }) })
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

  const server = await listen({
    port: PORT, hostname: "127.0.0.1", idleTimeout: 255,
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
    const host = await Promise.race([lookup("Past").then(() => "Past", () => "Past.localhost"), sleep(1500, "Past.localhost")]) // /etc/hosts answers at once; a resolver on a busy line takes seconds to say no
    if (host !== "Past") console.log("Finder shows the volume as Past.localhost; for `Past`: echo '127.0.0.1 Past' | sudo tee -a /etc/hosts")
    // /Volumes needs root on recent macOS; the mount point is a detail (Finder reaches the volume through the server),
    // so it lives in the user's temp dir and goes away with the mount when this process made it.
    const at = dir ?? join(tmpdir(), "Past")
    const made = !existsSync(at)
    mkdirSync(at, { recursive: true })
    const gone = () => { if (made) try { rmdirSync(at) } catch {} }
    const m = spawn("mount_webdav", ["-S", "-v", "Past", `http://${host}:${server.port}/`, at], { stdio: ["ignore", "ignore", "pipe"] })
    let err = ""
    m.stderr.on("data", (d) => { err += d })
    const exited = Promise.withResolvers<number>()
    m.on("exit", (code) => exited.resolve(code ?? 1)).on("error", (e) => { err += e.message; exited.resolve(1) })
    const code = await exited.promise
    if (code) { console.error(`mount_webdav: ${err.trim() || code}`); gone(); process.exit(1) }
    console.log(`mounted at ${at} — Ctrl-C unmounts`)
    const bye = () => { spawnSync("diskutil", ["unmount", at], { stdio: "ignore" }); gone(); process.exit(0) }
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
    writeFileSync(SESSION, JSON.stringify({ origin: drive.origin, code: drive.normalizeCode(code), envelope: await drive.sealMK(material), device: drive.randId() }))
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
    if (!ghosts.length || !args.includes("--fix")) { if (ghosts.length) console.log("\npast fsck --fix drops them: there are no bytes to restore, and an import would otherwise restore the record (its path and size match) and the hole with it"); break }
    // Trashed then purged in one go: a trashed ghost matches an import's path+size and is "restored" for free — a
    // record with no bytes behind it, again. Purge is 404-safe on the bytes and drops the record for good.
    const rec = { op: "rm", ids: ghosts.map(([id]) => id) }
    await drive.journal(rec)
    drive.apply(st, rec)
    await drive.purge({ entries: st.entries, trash: st.trash }, ghosts.map(([id]) => id))
    console.log(`\n${ghosts.length} entries dropped: their bytes were not on the store`)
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
    const rec = await upload(fileStream(file), path, Math.round(statSync(file).mtimeMs))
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
    // A drive path names a place in the mirror: one that resolves above it (a crafted zip's `..`) is skipped, never written, renamed or removed.
    const root = resolve(dir)
    const inside = (path: string) => resolve(root, `.${path}`).startsWith(root + sep)
    const want = files(st).filter((e) => inside(e.path) || (console.error(`skipped ${e.path}: outside ${dir}`), false))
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
    for (const path of stale.values()) { if (!inside(path)) continue; rmSync(join(dir, path), { force: true }); prune(path); gone++ }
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
    for (const rel of readdirSync(dir, { recursive: true, withFileTypes: true }).filter((d) => d.isFile()).map((d) => relative(dir, join(d.parentPath, d.name)))) {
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
      await drive.journal(await upload(fileStream(t.file), t.path, t.mtime))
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
  // past import                                        the export itself, read from Google by range, nothing on disk: Past's own window
  // past import <browser> [profile]                    the same, the session read from that browser's profile
  // past import <zip>… [--no-videos] [--plan]          Takeout archives already on this disk
  //   --url <link>       the signed link, when the browser's own history cannot be read
  //   --session <file>   cookies and link from elsewhere, for a browser this machine cannot read: { url, jar }
  case "import": {
    const opts = { videos: !args.includes("--no-videos"), plan: args.includes("--plan") }
    planMode = opts.plan
    const takes = new Set(["--url", "--session"]) // flags with a value: the value is not a positional
    const srcs = args.filter((a, i) => !a.startsWith("--") && !takes.has(args[i - 1] ?? ""))
    if (srcs.length && srcs.every((s) => /\.zip$/i.test(s))) {
      await open()
      await importTakeout(await Promise.all(srcs.map(async (s) => { const b = await openAsBlob(s); return { name: s, size: b.size, slice: (a?: number, z?: number) => b.slice(a, z) } })), opts)
      break
    }
    // The one click on Download is the only step Google counts and the only one needing the passkey. What it leaves
    // behind — the signed URL and the session cookies — is all the rest needs. The same source is read again whenever
    // the host stops answering: the session may have been rotated since. Three sources, in order of how little they
    // ask: Past's own window (the default: a pair kept sealed from the last time, else a window opened for one), a
    // browser of theirs named on the command line, or a session file for anything else.
    const at = args.indexOf("--session")
    const file = at < 0 ? "" : args[at + 1] ?? usage()
    const profile = srcs[1] ?? "Default"
    const own = !file && !srcs[0]
    const which = srcs[0] ?? Object.keys(CHROMIUMS).find((n) => { const r = profileRoot(n); return r && existsSync(join(r, profile)) }) ?? "chrome"
    const given = args.includes("--url") ? args[args.indexOf("--url") + 1] ?? usage() : undefined
    await open() // the drive first: the own pair is sealed under its key
    const source: () => Promise<{ jar: Jar; url?: string } | null> = file
      // A session file is either what this wrote ({url, jar}) or just the two cookies copied out of DevTools.
      ? async () => { const j = JSON.parse(readFileSync(file, "utf8")); const jar = (j.jar ?? j) as Jar; return { jar, url: given ?? (j.url ? String(j.url) : undefined) } }
      : own
        ? async () => { const kept = await keptSession(); return kept && { jar: kept.jar, url: given ?? kept.url } }
        : async () => { const { jar, url } = await fromBrowser(which, profile); return { jar, url: given ?? url } }
    let jar: Jar | undefined, url: string | undefined
    try { const s = await source(); jar = s?.jar; url = s?.url } catch (e) { if (!own) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1) } }
    // Nothing to go on and nothing was named: open the window and wait for the one click, rather than explain it.
    if (own && (!jar || !url)) {
      try { ({ jar, url } = await signIn(given)) } catch (e) { console.error(e instanceof Error ? e.message : String(e)); process.exit(1) }
      await keepSession({ jar, url })
    }
    if (!jar || !url) {
      console.error([
        file ? `no link: put the export's link in ${file} as {"url":"…"} next to the cookies, or pass --url <link>.\nIt is the one a part's Download leaves behind, once per export:` : `no Takeout download in ${which} (${profile})'s history yet. Three steps, once per export:`,
        `  1. In that browser, open your export on takeout.google.com (Manage exports › the export).`,
        `  2. Click Download on the smallest part, pass the passkey, then cancel the save — the file is not wanted.`,
        `     That click is the only request Google counts against the five per part, and what names the signed host.`,
        `  3. Run this again: every part is then read by range, nothing lands on disk, no download is counted.`,
        `     Or drop both: run this with no browser named and Past opens its own window for that click.`,
      ].join("\n"))
      process.exit(1)
    }
    const link = url
    const zips = await takeoutZips(url, jar, async () => (await source())?.jar ?? {}, own ? (fresh) => keepSession({ jar: fresh, url: link }) : undefined)
    say(`${new URL(url).pathname.split("/").pop()}: ${zips.length} parts, ${pretty(zips.reduce((s, z) => s + z.size, 0))}, read by range — no download counted`)
    say(own
      ? `the session is Past's own (${OWN}, sealed under the drive's key) and is kept alive from here: nothing else to leave open, and \`rm -rf\` on that path revokes it`
      : `the session is read back from ${file || `${which} (${profile})`} every minute: leave that browser signed in and the run needs nothing else`)
    await importTakeout(zips, opts)
    break
  }
  case "mount": await mount(args[0]); break
  case "serve": await serve(); break
  default: usage()
}
await Promise.all(caching)
